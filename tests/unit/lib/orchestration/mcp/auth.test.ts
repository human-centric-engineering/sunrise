import { describe, it, expect, vi, beforeEach } from 'vitest';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { getTenantContext } from '@/lib/tenancy/context';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'single' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    mcpApiKey: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    orgMembership: {
      findUnique: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import {
  generateApiKey,
  hashApiKey,
  authenticateMcpRequest,
  hasScope,
  MCP_KEY_MINT_ROUTE,
} from '@/lib/orchestration/mcp/auth';
import type { McpAuthContext } from '@/types/mcp';

const CLIENT_IP = '127.0.0.1';

// The key's creator, as the per-request mint check reads them (t-1132): a
// platform admin unless a test says otherwise, so a key's other rules are
// tested on a creator who could mint it.
beforeEach(() => {
  vi.mocked(prisma.user.findUnique).mockResolvedValue({
    role: 'ADMIN',
    accountType: null,
  } as never);
});
const USER_AGENT = 'test-agent/1.0';

function makeMcpApiKey(
  overrides: Partial<{
    id: string;
    name: string;
    keyHash: string;
    keyPrefix: string;
    scopes: string[];
    scopedAgentId: string | null;
    scope: unknown;
    createdBy: string | null;
    isActive: boolean;
    expiresAt: Date | null;
    orgId: string | null;
    org: { status: string } | null;
  }> = {}
) {
  return {
    orgId: null,
    org: null,
    id: 'key-id-1',
    name: 'Test Key',
    keyHash: 'hash',
    keyPrefix: 'smcp_abc',
    scopes: ['tools:list', 'tools:execute'],
    scopedAgentId: null,
    scope: null,
    createdBy: 'user-id-1',
    isActive: true,
    expiresAt: null,
    ...overrides,
  };
}

describe('generateApiKey', () => {
  it('returns plaintext, hash, and prefix', () => {
    const result = generateApiKey();
    expect(result).toHaveProperty('plaintext');
    expect(result).toHaveProperty('hash');
    expect(result).toHaveProperty('prefix');
  });

  it('plaintext starts with smcp_ prefix', () => {
    const { plaintext } = generateApiKey();
    expect(plaintext.startsWith('smcp_')).toBe(true);
  });

  it('prefix is the first 12 characters of plaintext', () => {
    const { plaintext, prefix } = generateApiKey();
    expect(prefix).toBe(plaintext.slice(0, 12));
  });

  it('prefix starts with smcp_', () => {
    const { prefix } = generateApiKey();
    expect(prefix.startsWith('smcp_')).toBe(true);
  });

  it('hash is a 64-character hex string (SHA-256)', () => {
    const { hash } = generateApiKey();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hash matches SHA-256 of the plaintext', () => {
    const { plaintext, hash } = generateApiKey();
    expect(hashApiKey(plaintext)).toBe(hash);
  });

  it('generates unique keys on each call', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.plaintext).not.toBe(b.plaintext);
    expect(a.hash).not.toBe(b.hash);
  });

  it('plaintext uses only base62 characters after the prefix', () => {
    const { plaintext } = generateApiKey();
    const encoded = plaintext.slice('smcp_'.length);
    expect(encoded).toMatch(/^[0-9A-Za-z]+$/);
  });

  it('encodes a 32-character base62 body (rejection sampling preserves length)', () => {
    const { plaintext } = generateApiKey();
    expect(plaintext.slice('smcp_'.length)).toHaveLength(32);
  });
});

describe('hashApiKey', () => {
  it('returns a 64-character hex string', () => {
    expect(hashApiKey('smcp_test')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same input', () => {
    const input = 'smcp_deterministic';
    expect(hashApiKey(input)).toBe(hashApiKey(input));
  });

  it('produces different hashes for different inputs', () => {
    expect(hashApiKey('smcp_aaa')).not.toBe(hashApiKey('smcp_bbb'));
  });
});

describe('authenticateMcpRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.TENANCY_MODE = 'single';
  });

  it('returns null when bearer token is empty', async () => {
    const result = await authenticateMcpRequest('', CLIENT_IP, USER_AGENT);
    expect(result).toBeNull();
  });

  it('returns null when token does not start with smcp_', async () => {
    const result = await authenticateMcpRequest('sk_live_abc123', CLIENT_IP, USER_AGENT);
    expect(result).toBeNull();
  });

  it('returns null when key is not found in DB', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(null);
    const result = await authenticateMcpRequest('smcp_unknownkey', CLIENT_IP, USER_AGENT);
    expect(result).toBeNull();
  });

  it('returns null when key is inactive', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ isActive: false }) as never
    );
    const result = await authenticateMcpRequest('smcp_validtoken', CLIENT_IP, USER_AGENT);
    expect(result).toBeNull();
  });

  it('returns null when key is expired', async () => {
    const past = new Date(Date.now() - 1000);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ expiresAt: past }) as never
    );
    const result = await authenticateMcpRequest('smcp_validtoken', CLIENT_IP, USER_AGENT);
    expect(result).toBeNull();
  });

  it('returns auth context for a valid, active, non-expired key', async () => {
    const future = new Date(Date.now() + 86_400_000);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ expiresAt: future }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);

    const result = await authenticateMcpRequest('smcp_validtoken', CLIENT_IP, USER_AGENT);
    expect(result).not.toBeNull();
    expect(result?.apiKeyId).toBe('key-id-1');
    expect(result?.apiKeyName).toBe('Test Key');
    expect(result?.scopes).toEqual(['tools:list', 'tools:execute']);
    expect(result?.clientIp).toBe(CLIENT_IP);
    expect(result?.userAgent).toBe(USER_AGENT);
  });

  it('returns auth context for a key with no expiry', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ expiresAt: null }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);

    const result = await authenticateMcpRequest('smcp_noexpiry', CLIENT_IP, USER_AGENT);
    expect(result).not.toBeNull();
    expect(result?.createdBy).toBe('user-id-1');
  });

  it('fires lastUsedAt update as fire-and-forget', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeMcpApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);

    await authenticateMcpRequest('smcp_validtoken', CLIENT_IP, USER_AGENT);

    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'key-id-1' },
        data: expect.objectContaining({ lastUsedAt: expect.any(Date) }),
      })
    );
  });

  it('still returns auth context even if lastUsedAt update fails', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeMcpApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockRejectedValue(new Error('DB write failed'));

    const result = await authenticateMcpRequest('smcp_validtoken', CLIENT_IP, USER_AGENT);
    expect(result).not.toBeNull();
  });

  it('looks up key by SHA-256 hash of the bearer token', async () => {
    const token = 'smcp_testtoken123';
    const expectedHash = hashApiKey(token);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(null);

    await authenticateMcpRequest(token, CLIENT_IP, USER_AGENT);

    expect(prisma.mcpApiKey.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { keyHash: expectedHash } })
    );
  });

  it('surfaces a valid persisted key scope on the auth context', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ scope: { projectId: 'proj-42' } }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);

    const result = await authenticateMcpRequest('smcp_scoped', CLIENT_IP, USER_AGENT);
    expect(result?.scope).toEqual({ projectId: 'proj-42' });
  });

  it('omits scope from the context when the key carries none (null)', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ scope: null }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);

    const result = await authenticateMcpRequest('smcp_unscoped', CLIENT_IP, USER_AGENT);
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('scope');
  });

  it('drops a malformed persisted scope (non-string values) and authenticates unscoped', async () => {
    const { logger } = await import('@/lib/logging');
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ scope: { projectId: 42 } }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);

    const result = await authenticateMcpRequest('smcp_badscope', CLIENT_IP, USER_AGENT);
    // Auth still succeeds — a bad row must not lock the caller out.
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('scope');
    expect(logger.warn).toHaveBeenCalledWith(
      'MCP auth: dropped malformed key scope',
      expect.objectContaining({ keyPrefix: 'smcp_abc' })
    );
  });
});

describe('authenticateMcpRequest — the org the key acts for (§106, t-673)', () => {
  const OTHER = 'cmorg000000000000000other';

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.TENANCY_MODE = 'single';
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue({
      role: 'ADMIN',
      org: { status: 'ACTIVE' },
    } as never);
  });

  it('reads the org’s status with the key — one key read, then only the creator’s membership', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ orgId: OTHER, org: { status: 'ACTIVE' } }) as never
    );
    const result = await authenticateMcpRequest('smcp_bound', CLIENT_IP, USER_AGENT);
    expect(result?.orgId).toBe(OTHER);
    expect(prisma.mcpApiKey.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.orgMembership.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.mcpApiKey.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ include: { org: { select: { status: true } } } })
    );
  });

  it('a key minted before the column was written is the install org at single', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeMcpApiKey() as never);
    const result = await authenticateMcpRequest('smcp_interim', CLIENT_IP, USER_AGENT);
    expect(result?.orgId).toBe(INSTALL_ORG_ID);
  });

  it('… and is refused at multi', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeMcpApiKey() as never);
    expect(await authenticateMcpRequest('smcp_interim', CLIENT_IP, USER_AGENT)).toBeNull();
    // Refused before the key counts as used.
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
  });

  it('reads the key row, and touches lastUsedAt, under the credential-lookup scope — at multi with no context entered (t-709)', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    const seen: Array<{ op: string; ctx: ReturnType<typeof getTenantContext> }> = [];
    vi.mocked(prisma.mcpApiKey.findUnique).mockImplementation((async () => {
      seen.push({ op: 'findUnique', ctx: getTenantContext() });
      return makeMcpApiKey({ orgId: OTHER, org: { status: 'ACTIVE' } });
    }) as never);
    vi.mocked(prisma.mcpApiKey.update).mockImplementation((async () => {
      seen.push({ op: 'update', ctx: getTenantContext() });
      return {};
    }) as never);

    expect(getTenantContext()).toBeNull();
    const result = await authenticateMcpRequest('smcp_scoped', CLIENT_IP, USER_AGENT);
    await new Promise((r) => setTimeout(r, 0));

    expect(result?.orgId).toBe(OTHER);
    expect(seen.map((s) => s.op)).toEqual(['findUnique', 'update']);
    for (const { ctx } of seen) expect(ctx).toEqual({ orgId: null, source: 'system' });
    // The resolver hands back the org; it does not enter it — the transport does.
    expect(getTenantContext()).toBeNull();
  });

  it('a suspended org’s key is refused, and not marked used', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ orgId: OTHER, org: { status: 'SUSPENDED' } }) as never
    );
    expect(await authenticateMcpRequest('smcp_suspended', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
  });
});

describe('authenticateMcpRequest — the key acts only while its creator is a member (#1358)', () => {
  const OTHER = 'cmorg000000000000000other';
  const boundKey = (overrides: Parameters<typeof makeMcpApiKey>[0] = {}) =>
    makeMcpApiKey({ orgId: OTHER, org: { status: 'ACTIVE' }, ...overrides });

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);
  });

  it('admits a key whose creator is a member of its org, reading that membership', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue({
      role: 'ADMIN',
      org: { status: 'ACTIVE' },
    } as never);

    const result = await authenticateMcpRequest('smcp_member', CLIENT_IP, USER_AGENT);

    expect(result).toMatchObject({ orgId: OTHER, createdBy: 'user-id-1' });
    expect(prisma.orgMembership.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_userId: { orgId: OTHER, userId: 'user-id-1' } },
      })
    );
  });

  it('refuses a key whose creator has been removed from its org, and does not mark it used', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue(null);

    expect(await authenticateMcpRequest('smcp_left', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('MCP auth: key creator cannot enter its org', {
      keyPrefix: 'smcp_abc',
      refused: 'not-a-member',
    });
  });

  it('admits the same key again once its creator is re-added — read per request', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    vi.mocked(prisma.orgMembership.findUnique)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ role: 'ADMIN', org: { status: 'ACTIVE' } } as never);

    expect(await authenticateMcpRequest('smcp_back', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(await authenticateMcpRequest('smcp_back', CLIENT_IP, USER_AGENT)).toMatchObject({
      orgId: OTHER,
    });
  });

  it('refuses a key whose creator was erased (createdBy SetNull), without a membership read', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      boundKey({ createdBy: null }) as never
    );

    expect(await authenticateMcpRequest('smcp_erased', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.orgMembership.findUnique).not.toHaveBeenCalled();
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
  });

  it('refuses an erased creator’s key at single too — there is nobody to act as', async () => {
    mockEnv.TENANCY_MODE = 'single';
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ createdBy: null }) as never
    );

    expect(await authenticateMcpRequest('smcp_erased', CLIENT_IP, USER_AGENT)).toBeNull();
  });

  it('does not read a membership for the install org at single, as on the sk_ path', async () => {
    mockEnv.TENANCY_MODE = 'single';
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ orgId: INSTALL_ORG_ID, org: { status: 'ACTIVE' } }) as never
    );

    const result = await authenticateMcpRequest('smcp_install', CLIENT_IP, USER_AGENT);

    expect(result?.orgId).toBe(INSTALL_ORG_ID);
    expect(prisma.orgMembership.findUnique).not.toHaveBeenCalled();
  });

  it('verifies the creator’s membership of the install org at multi', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ orgId: INSTALL_ORG_ID, org: { status: 'ACTIVE' } }) as never
    );
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue(null);

    expect(await authenticateMcpRequest('smcp_install', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.orgMembership.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_userId: { orgId: INSTALL_ORG_ID, userId: 'user-id-1' } },
      })
    );
  });
});

describe('authenticateMcpRequest — the key acts only while its creator could mint it (t-1132)', () => {
  const OTHER = 'cmorg000000000000000other';
  const boundKey = () => makeMcpApiKey({ orgId: OTHER, org: { status: 'ACTIVE' } });
  const memberAs = (role: string) =>
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue({
      role,
      org: { status: 'ACTIVE' },
    } as never);
  const creatorIs = (role: string) =>
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ role, accountType: null } as never);

  beforeEach(async () => {
    vi.clearAllMocks();
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);
    creatorIs('USER');
    const { __resetAuthorizationPolicyForTests } = await import('@/lib/auth/authorization');
    __resetAuthorizationPolicyForTests();
  });

  it('admits a key whose creator is still an org ADMIN — the real policy, as the mint route asks it', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    memberAs('ADMIN');

    expect(await authenticateMcpRequest('smcp_admin', CLIENT_IP, USER_AGENT)).toMatchObject({
      orgId: OTHER,
    });
  });

  it('refuses it once the creator is demoted to MEMBER, without marking it used', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    memberAs('MEMBER');

    expect(await authenticateMcpRequest('smcp_demoted', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'MCP auth: the mint route does not admit the key creator',
      { keyPrefix: 'smcp_abc', refused: 'cannot-mint' }
    );
  });

  it('admits it again once the creator is promoted back — read per request', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    memberAs('MEMBER');
    expect(await authenticateMcpRequest('smcp_back', CLIENT_IP, USER_AGENT)).toBeNull();

    memberAs('OWNER');
    expect(await authenticateMcpRequest('smcp_back', CLIENT_IP, USER_AGENT)).not.toBeNull();
  });

  it('does not let a platform admin’s own role carry a key in a customer org they are only a MEMBER of', async () => {
    creatorIs('ADMIN');
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    memberAs('MEMBER');

    // Inside a customer org the guards present the default user role, so the
    // mint route would refuse them there too.
    expect(await authenticateMcpRequest('smcp_staff', CLIENT_IP, USER_AGENT)).toBeNull();
  });

  it('at single, admits a platform ADMIN’s install-org key and refuses it once they are a USER', async () => {
    mockEnv.TENANCY_MODE = 'single';
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ orgId: INSTALL_ORG_ID, org: { status: 'ACTIVE' } }) as never
    );

    creatorIs('ADMIN');
    expect(await authenticateMcpRequest('smcp_install', CLIENT_IP, USER_AGENT)).toMatchObject({
      orgId: INSTALL_ORG_ID,
    });

    creatorIs('USER');
    expect(await authenticateMcpRequest('smcp_install', CLIENT_IP, USER_AGENT)).toBeNull();
    // The install org at single still reads no membership row.
    expect(prisma.orgMembership.findUnique).not.toHaveBeenCalled();
  });

  it('projects a SERVICE platform admin at single as the guard projects their session (role alone)', async () => {
    mockEnv.TENANCY_MODE = 'single';
    const { registerAuthorizationPolicy, DEFAULT_AUTHORIZATION_POLICY } =
      await import('@/lib/auth/authorization');
    const orgRoles: unknown[] = [];
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: (viewer) => {
        orgRoles.push(viewer.orgRole);
        return Promise.resolve(true);
      },
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: 'ADMIN',
      accountType: 'SERVICE',
    } as never);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeMcpApiKey({ orgId: INSTALL_ORG_ID, org: { status: 'ACTIVE' } }) as never
    );

    await authenticateMcpRequest('smcp_service', CLIENT_IP, USER_AGENT);

    // enterSessionOrg passes { id, role }, so a platform ADMIN is OWNER there.
    expect(orgRoles).toEqual(['OWNER']);
  });

  it('refuses a key whose creator’s user row is gone', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null);

    expect(await authenticateMcpRequest('smcp_gone', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.orgMembership.findUnique).not.toHaveBeenCalled();
  });

  it('asks the registered policy the mint route’s question, inside the key’s org — so a fork that narrows minting narrows the key', async () => {
    const { registerAuthorizationPolicy, DEFAULT_AUTHORIZATION_POLICY } =
      await import('@/lib/auth/authorization');
    const asked: unknown[] = [];
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: (viewer, resource, scope) => {
        asked.push({ viewer, resource, scope, ctx: getTenantContext()?.orgId });
        return Promise.resolve(false);
      },
    });
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    memberAs('ADMIN');

    expect(await authenticateMcpRequest('smcp_fork', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(asked).toEqual([
      {
        viewer: {
          userId: 'user-id-1',
          role: 'USER',
          credential: 'session',
          orgId: OTHER,
          orgRole: 'ADMIN',
        },
        resource: null,
        scope: { org: OTHER, tier: MCP_KEY_MINT_ROUTE.tier },
        ctx: OTHER,
      },
    ]);
  });
});

describe('authenticateMcpRequest — an app’s own rule for who keeps a key (#1403)', () => {
  const OTHER = 'cmorg000000000000000other';
  const boundKey = () => makeMcpApiKey({ orgId: OTHER, org: { status: 'ACTIVE' } });
  const memberAs = (role: string) =>
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue({
      role,
      org: { status: 'ACTIVE' },
    } as never);

  // A finished product's stance (#1309): only platform staff administer, so
  // core's admin mint route refuses every customer. Counts how often it is asked.
  let adminAsked: number;
  async function staffOnlyPolicy(
    canUseMcpKey?: (
      viewer: import('@/lib/auth/authorization').AuthorizationPrincipal,
      scope: import('@/lib/auth/authorization').AuthorizationScope
    ) => Promise<boolean>
  ) {
    const { registerAuthorizationPolicy, DEFAULT_AUTHORIZATION_POLICY } =
      await import('@/lib/auth/authorization');
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: () => {
        adminAsked += 1;
        return Promise.resolve(false);
      },
      ...(canUseMcpKey ? { canUseMcpKey } : {}),
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockEnv.TENANCY_MODE = 'multi';
    adminAsked = 0;
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue({} as never);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(boundKey() as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: 'USER',
      accountType: null,
    } as never);
    const { __resetAuthorizationPolicyForTests } = await import('@/lib/auth/authorization');
    __resetAuthorizationPolicyForTests();
  });

  it('with no rule answered, a policy that narrows the mint route still stops an org OWNER’s key', async () => {
    await staffOnlyPolicy();
    memberAs('OWNER');

    expect(await authenticateMcpRequest('smcp_owner', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(adminAsked).toBe(1);
  });

  it('a rule that says yes keeps the key working though the mint route refuses, without asking it', async () => {
    await staffOnlyPolicy((viewer) => Promise.resolve(viewer.orgRole === 'OWNER'));
    memberAs('OWNER');

    expect(await authenticateMcpRequest('smcp_owner', CLIENT_IP, USER_AGENT)).toMatchObject({
      orgId: OTHER,
    });
    expect(adminAsked).toBe(0);
    expect(prisma.mcpApiKey.update).toHaveBeenCalled();
  });

  it('a rule that says no refuses the key as cannot-mint, without marking it used', async () => {
    await staffOnlyPolicy((viewer) => Promise.resolve(viewer.orgRole === 'OWNER'));
    memberAs('MEMBER');

    expect(await authenticateMcpRequest('smcp_member', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'MCP auth: the mint route does not admit the key creator',
      { keyPrefix: 'smcp_abc', refused: 'cannot-mint' }
    );
  });

  it('a rule that says no is final — the mint route cannot widen it back', async () => {
    const { registerAuthorizationPolicy, DEFAULT_AUTHORIZATION_POLICY } =
      await import('@/lib/auth/authorization');
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canUseMcpKey: () => Promise.resolve(false),
    });
    // The default mint route admits an org ADMIN.
    memberAs('ADMIN');

    expect(await authenticateMcpRequest('smcp_admin', CLIENT_IP, USER_AGENT)).toBeNull();
  });

  it('is asked with the creator’s session principal, inside the key’s org, as an mcp-key entry', async () => {
    const asked: unknown[] = [];
    await staffOnlyPolicy((viewer, scope) => {
      const ctx = getTenantContext();
      asked.push({ viewer, scope, orgId: ctx?.orgId, source: ctx?.source });
      return Promise.resolve(true);
    });
    memberAs('ADMIN');

    await authenticateMcpRequest('smcp_shape', CLIENT_IP, USER_AGENT);

    expect(asked).toEqual([
      {
        viewer: {
          userId: 'user-id-1',
          role: 'USER',
          credential: 'session',
          orgId: OTHER,
          orgRole: 'ADMIN',
        },
        scope: { org: OTHER },
        orgId: OTHER,
        source: 'mcp-key',
      },
    ]);
  });

  it('is not asked for someone who is no longer a member — membership cannot be widened by the rule', async () => {
    const rule = vi.fn(() => Promise.resolve(true));
    await staffOnlyPolicy(rule);
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue(null);

    expect(await authenticateMcpRequest('smcp_left', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(rule).not.toHaveBeenCalled();
  });

  it('a rule that throws refuses the key and logs the failure', async () => {
    await staffOnlyPolicy(() => Promise.reject(new Error('lookup failed')));
    memberAs('OWNER');

    expect(await authenticateMcpRequest('smcp_throw', CLIENT_IP, USER_AGENT)).toBeNull();
    expect(adminAsked).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      'authorization: canUseMcpKey threw — falling back to safe mode for this call',
      expect.objectContaining({ face: 'canUseMcpKey', error: 'lookup failed' })
    );
  });
});

describe('MCP_KEY_MINT_ROUTE', () => {
  it('is the mint route as the admin-tier roster lists it, so the per-request check asks its real admission', async () => {
    const { ORG_TIER_ADMIN_ROUTES } = await import('@/lib/auth/admin-tier');
    const { tierDeclarations } = await import('@/scripts/ci/admin-tier-roster');
    const { readFileSync } = await import('node:fs');
    const path = `app${MCP_KEY_MINT_ROUTE.pathname}/route.ts`;

    // What the route's POST declares, read from its source as the roster reads
    // it: the tier and any `requires`, so a switch added there and not here
    // fails this test rather than silently going unasked per request.
    const declared = tierDeclarations({ path, source: readFileSync(path, 'utf8') }).find(
      (d) => d.at === `${path}#POST`
    );
    expect(declared).toBeDefined();
    expect(declared?.tier).toBe(MCP_KEY_MINT_ROUTE.tier);
    expect(declared?.requires).toBe(MCP_KEY_MINT_ROUTE.requires);
    expect(ORG_TIER_ADMIN_ROUTES).toContain(`${path}#POST`);
  });
});

describe('hasScope', () => {
  const auth: McpAuthContext = {
    apiKeyId: 'key-1',
    apiKeyName: 'Test',
    scopes: ['tools:list', 'tools:execute'],
    createdBy: 'user-1',
    clientIp: '127.0.0.1',
    userAgent: 'test',
    scopedAgentId: null,
    orgId: INSTALL_ORG_ID,
  };

  it('returns true when the scope is present', () => {
    expect(hasScope(auth, 'tools:list')).toBe(true);
  });

  it('returns true for a second scope', () => {
    expect(hasScope(auth, 'tools:execute')).toBe(true);
  });

  it('returns false when the scope is absent', () => {
    expect(hasScope(auth, 'resources:read')).toBe(false);
  });

  it('returns false when scopes array is empty', () => {
    const noScopes: McpAuthContext = { ...auth, scopes: [] };
    expect(hasScope(noScopes, 'tools:list')).toBe(false);
  });

  it('is case-sensitive', () => {
    expect(hasScope(auth, 'Tools:List')).toBe(false);
  });
});
