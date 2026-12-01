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
import {
  resolveCredentialOrg,
  verifiedMembership,
  type OrgEntry,
  type OrgRefusal,
} from '@/lib/tenancy/entry';
import { adminRouteAdmits } from '@/lib/auth/route-admission';
import { canUseMcpKey, type AuthorizationPrincipal } from '@/lib/auth/authorization';
import { presentedRole } from '@/lib/auth/support-principal';
import { initialMembershipFor } from '@/lib/tenancy/membership';
import { API } from '@/lib/api/endpoints';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { isMultiTenant, runAsCredentialLookup, runAsOrg } from '@/lib/tenancy/context';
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
  // the key is only as good as their standing in its org, read per request
  // (#1358, t-1132). See {@link mcpKeyUserStanding}.
  if (!key.createdBy) {
    logger.warn('MCP auth: key has no creator', { keyPrefix: key.keyPrefix });
    return null;
  }
  const standing = await mcpKeyUserStanding(key.createdBy, entry.orgId);
  if (standing !== 'ok') {
    logger.warn(STANDING_REFUSAL_LOG[standing.refused], {
      keyPrefix: key.keyPrefix,
      refused: standing.refused,
    });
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

/** Why {@link mcpKeyUserStanding} refused: membership's own reasons, or theirs. */
export type McpKeyStandingRefusal = OrgRefusal['refused'] | 'no-user' | 'cannot-mint';

const STANDING_REFUSAL_LOG: Record<McpKeyStandingRefusal, string> = {
  'no-user': 'MCP auth: key has no creator',
  'not-a-member': 'MCP auth: key creator cannot enter its org',
  'org-suspended': 'MCP auth: key creator cannot enter its org',
  'no-org': 'MCP auth: key creator cannot enter its org',
  'bound-admin-key': 'MCP auth: key creator cannot enter its org',
  'admin-key-owner-not-admin': 'MCP auth: key creator cannot enter its org',
  // Not "lost their standing": a policy that throws also answers no here, and
  // the authorization module logs that failure at error on its own line. Also
  // the refusal when the app's own `canUseMcpKey` answers no (#1403); the
  // message stays as it was so existing log alerts keep matching.
  'cannot-mint': 'MCP auth: the mint route does not admit the key creator',
};

/**
 * Could `userId` use an MCP key in `orgId`, the org the key acts for? The rule
 * a key is held to on every request, since every call runs as its creator:
 * they exist, they are a member of the org (#1358), and they would still be
 * admitted to mint a key there (t-1132, as #746 rules for an `admin` key's
 * owner).
 *
 * The last is the registered policy's `canUseMcpKey` when it answers one
 * (#1403): an app that lets people make keys on its own route says there who
 * may keep using them. Otherwise it is asked of the policy the mint route asks
 * ({@link MCP_KEY_MINT_ROUTE}, via `adminRouteAdmits`), as that route would ask
 * it for the person's own session. So a demotion (org ADMIN to MEMBER, a
 * platform ADMIN to USER at `single`) or a fork policy that narrows minting
 * stops the key, and restoring the standing restores it. The install org at
 * `single` has no membership row: there the role is the platform role,
 * projected as the guard projects a session's (`enterSessionOrg` passes the
 * role alone).
 *
 * Also asked by key rotation, of the creator and of the admin rotating, so a
 * rotation never hands out a key that would be refused.
 */
export async function mcpKeyUserStanding(
  userId: string,
  orgId: string
): Promise<'ok' | { refused: McpKeyStandingRefusal }> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user) return { refused: 'no-user' };

  let entry: OrgEntry;
  if (orgId === INSTALL_ORG_ID && !isMultiTenant()) {
    entry = { orgId, role: initialMembershipFor({ role: user.role }).role, source: 'mcp-key' };
  } else {
    const membership = await verifiedMembership(userId, orgId, prisma);
    if ('refused' in membership) return { refused: membership.refused };
    entry = { orgId, role: membership.role, source: 'mcp-key' };
  }

  const principal: AuthorizationPrincipal = {
    userId,
    role: presentedRole(user.role, entry),
    credential: 'session',
    orgId: entry.orgId,
    orgRole: entry.role,
  };
  // The app's own rule first (#1403), asked inside the key's org as the mint
  // route's question is; with none, the mint route's admission.
  const appAnswer = await runAsOrg(
    entry.orgId,
    () => canUseMcpKey(principal, { org: entry.orgId }),
    { source: entry.source, role: entry.role }
  );
  const couldUse = appAnswer ?? (await adminRouteAdmits(principal, entry, MCP_KEY_MINT_ROUTE));
  return couldUse ? 'ok' : { refused: 'cannot-mint' };
}

/**
 * Check whether an auth context has a specific scope.
 */
export function hasScope(auth: McpAuthContext, scope: string): boolean {
  return auth.scopes.includes(scope);
}
