/**
 * MCP API Key Authentication
 *
 * Generates, hashes, and verifies bearer tokens for MCP clients.
 * Only the SHA-256 hash is stored — plaintext is returned once at creation.
 *
 * Platform-agnostic: no Next.js imports.
 */

import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { mcpKeyScopeSchema } from '@/lib/validations/mcp';
import { resolveCredentialOrg, verifiedMembership, type OrgEntry } from '@/lib/tenancy/entry';
import { adminRouteAdmits } from '@/lib/auth/route-admission';
import { presentedRole } from '@/lib/auth/support-principal';
import { initialMembershipFor } from '@/lib/tenancy/membership';
import { API } from '@/lib/api/endpoints';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { isMultiTenant, runAsCredentialLookup } from '@/lib/tenancy/context';
import type { McpAuthContext } from '@/types/mcp';

/**
 * The route that mints an MCP key, as `withAdminAuth` admits it: its path, and
 * the `tier` its POST declares. {@link authenticateMcpRequest} asks that
 * route's admission of the key's creator on every request (t-1132). The route
 * writes its tier as a literal (the admin-tier roster requires one), and a test
 * holds this constant to the roster's entry for it, so the two cannot drift.
 */
export const MCP_KEY_MINT_ROUTE: {
  readonly tier: 'org';
  /** The route's `requires` switch, when it declares one. It declares none. */
  readonly requires?: string;
  readonly pathname: string;
} = {
  tier: 'org',
  pathname: API.ADMIN.ORCHESTRATION.MCP_KEYS,
};

/** Prefix every MCP API key carries; the rate-limit credential lookup reads it too. */
export const MCP_API_KEY_PREFIX = 'smcp_';
const KEY_BYTE_LENGTH = 32;

/** Base62 alphabet for compact key encoding */
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * Generate `length` base62 characters using rejection sampling.
 *
 * A naive `byte % 62` is biased: 256 is not a multiple of 62, so byte values
 * 0–7 would map to the first 8 characters slightly more often. Rejecting
 * bytes ≥ 248 (= 4 × 62) keeps the remaining range an exact multiple of 62,
 * so the modulo is uniform.
 */
function randomBase62(length: number): string {
  let result = '';
  while (result.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= 248) continue;
      result += BASE62[byte % 62];
      if (result.length === length) break;
    }
  }
  return result;
}

/** SHA-256 hash a plaintext key */
export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

/**
 * Generate a new MCP API key.
 *
 * Returns the plaintext key (to show once to the user) and the hash (to store).
 * Keys are prefixed with `smcp_` for easy identification in logs and configs.
 */
export function generateApiKey(): { plaintext: string; hash: string; prefix: string } {
  const encoded = randomBase62(KEY_BYTE_LENGTH);
  const plaintext = `${MCP_API_KEY_PREFIX}${encoded}`;
  const hash = hashApiKey(plaintext);
  const prefix = plaintext.slice(0, 12);
  return { plaintext, hash, prefix };
}

/**
 * Verify a bearer token against the database.
 *
 * Returns the auth context if valid, or null if the key is missing,
 * inactive, or expired — or if it cannot enter an org (§106, t-673): its
 * org is suspended, or it carries none at `multi` — or if its creator is no
 * longer a member of that org, or was erased (#1358), or could no longer mint
 * it there (t-1132). The org's status is read
 * with the key, and the context's `orgId` is the read rule's answer, so the
 * transport runs each request inside `runAsOrg(auth.orgId, …)`. Updates
 * `lastUsedAt` fire-and-forget.
 */
export async function authenticateMcpRequest(
  bearerToken: string,
  clientIp: string,
  userAgent: string
): Promise<McpAuthContext | null> {
  if (!bearerToken || !bearerToken.startsWith(MCP_API_KEY_PREFIX)) {
    return null;
  }

  const keyHash = hashApiKey(bearerToken);
  // The key row is tenant-owned and is what tells us the org: the one lookup
  // runs under the credential-lookup scope (§107 t-709), and the transport
  // enters the org it answers.
  const key = await runAsCredentialLookup('mcp-key', () =>
    prisma.mcpApiKey.findUnique({
      where: { keyHash },
      include: { org: { select: { status: true } } },
    })
  );

  if (!key) {
    return null;
  }

  if (!key.isActive) {
    logger.warn('MCP auth: inactive key used', { keyPrefix: key.keyPrefix });
    return null;
  }

  if (key.expiresAt && key.expiresAt < new Date()) {
    logger.warn('MCP auth: expired key used', { keyPrefix: key.keyPrefix });
    return null;
  }

  const entry = resolveCredentialOrg(
    { orgId: key.orgId, orgStatus: key.org?.status ?? null },
    'mcp-key'
  );
  if ('refused' in entry) {
    logger.warn('MCP auth: key cannot enter its org', {
      keyPrefix: key.keyPrefix,
      refused: entry.refused,
    });
    return null;
  }

  // Every MCP call runs as the key's creator (`userId: auth.createdBy`), so
  // the key is only as good as their standing in its org: read per request,
  // as `enterApiKeyOrg` does for an `sk_` key, so removing them stops the key
  // and re-adding them restores it (#1358). An erased creator (`SetNull`)
  // leaves nobody to act as. The install org at `single` has no membership
  // row: there the role is the platform role, as on the `sk_` path.
  if (!key.createdBy) {
    logger.warn('MCP auth: key has no creator', { keyPrefix: key.keyPrefix });
    return null;
  }
  const creator = await prisma.user.findUnique({
    where: { id: key.createdBy },
    select: { role: true },
  });
  if (!creator) {
    logger.warn('MCP auth: key has no creator', { keyPrefix: key.keyPrefix });
    return null;
  }
  let creatorEntry: OrgEntry;
  if (entry.orgId === INSTALL_ORG_ID && !isMultiTenant()) {
    // Every user is in the install org at `single`, at their platform role,
    // projected as the guard projects a session's (`enterSessionOrg` passes
    // the role alone), so the two ask the same question.
    creatorEntry = {
      orgId: entry.orgId,
      role: initialMembershipFor({ role: creator.role }).role,
      source: 'mcp-key',
    };
  } else {
    const membership = await verifiedMembership(key.createdBy, entry.orgId, prisma);
    if ('refused' in membership) {
      logger.warn('MCP auth: key creator cannot enter its org', {
        keyPrefix: key.keyPrefix,
        refused: membership.refused,
      });
      return null;
    }
    creatorEntry = { orgId: entry.orgId, role: membership.role, source: 'mcp-key' };
  }

  // A member is not enough: the key holds what minting it took, so it works
  // only while its creator could still mint it (t-1132, as #746 rules for an
  // `admin` key's owner). Asked of the policy the mint route asks, as that
  // route would ask it for the creator's own session, so a demotion (org ADMIN
  // to MEMBER, a platform ADMIN to USER at `single`) or a fork policy that
  // narrows the route stops the key, and restoring the standing restores it.
  // Rotating the key re-attributes it to the admin who rotated it.
  const couldMint = await adminRouteAdmits(
    {
      userId: key.createdBy,
      role: presentedRole(creator.role, creatorEntry),
      credential: 'session',
      orgId: creatorEntry.orgId,
      orgRole: creatorEntry.role,
    },
    creatorEntry,
    MCP_KEY_MINT_ROUTE
  );
  if (!couldMint) {
    logger.warn('MCP auth: key creator can no longer mint it', { keyPrefix: key.keyPrefix });
    return null;
  }

  // Fire-and-forget lastUsedAt update — under the lookup scope, since the
  // transport has not entered the org yet and a platform key has none.
  void runAsCredentialLookup('mcp-key-touch', () =>
    prisma.mcpApiKey.update({
      where: { id: key.id },
      data: { lastUsedAt: new Date() },
    })
  ).catch((err) => {
    logger.error('MCP auth: failed to update lastUsedAt', {
      keyId: key.id,
      error: err instanceof Error ? err.message : String(err),
    });
  });

  // Re-validate the persisted scope carrier before trusting it — the JSON
  // column is never used raw. A malformed value is dropped (key treated as
  // unscoped) rather than failing auth, so a bad row can't lock a caller out.
  let scope: Record<string, string> | undefined;
  if (key.scope !== null && key.scope !== undefined) {
    const parsedScope = mcpKeyScopeSchema.safeParse(key.scope);
    if (parsedScope.success) {
      scope = parsedScope.data;
    } else {
      logger.warn('MCP auth: dropped malformed key scope', { keyPrefix: key.keyPrefix });
    }
  }

  return {
    apiKeyId: key.id,
    apiKeyName: key.name,
    scopes: key.scopes,
    createdBy: key.createdBy,
    clientIp,
    userAgent,
    scopedAgentId: key.scopedAgentId,
    orgId: entry.orgId,
    ...(scope ? { scope } : {}),
  };
}

/**
 * Check whether an auth context has a specific scope.
 */
export function hasScope(auth: McpAuthContext, scope: string): boolean {
  return auth.scopes.includes(scope);
}
