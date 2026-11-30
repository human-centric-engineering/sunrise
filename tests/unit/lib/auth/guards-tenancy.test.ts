/**
 * Tests: the guards enter an org for every request they admit (§106)
 *
 * `guards-authorization.test.ts` pins WHAT the policy is told; this file pins
 * where the org came from and what the handler runs inside:
 *
 * - each of the three sources enters the right org — the session's
 *   `activeOrgId`, the API key's org, the proxy-written resolver header —
 *   and the header wins for that request only;
 * - a non-member and a suspended org are refused with one 403 that names
 *   nothing, and the handler never runs;
 * - the API-key read rule's three arms (admin ⇒ no org; no org ⇒ install at
 *   single; bound ⇒ that org, verified);
 * - the handler runs INSIDE the tenant context, with the same org and role
 *   the policy was given, and nothing leaks after the response.
 *
 * `lib/tenancy/entry.ts` is real — its own test covers its arms; here it is
 * driven through the guards with the membership read mocked at Prisma.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

const mockEnv = vi.hoisted(
  (): { TENANCY_MODE: string; ORG_SUBDOMAINS_PARENT?: string; BETTER_AUTH_URL?: string } => ({
    TENANCY_MODE: 'single',
  })
);
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockFindUnique = vi.hoisted(() => vi.fn());
const mockSubdomainFindUnique = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/client', () => ({
  prisma: {
    orgMembership: { findUnique: mockFindUnique },
    orgSubdomain: { findUnique: mockSubdomainFindUnique },
    org: { findMany: vi.fn() },
  },
}));
vi.mock('@/lib/app/subdomains', () => ({ appReservedSubdomains: [], initAppSubdomains: () => {} }));

vi.mock('next/headers', () => ({ headers: vi.fn() }));
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/auth/api-keys', () => ({
  resolveApiKey: vi.fn().mockResolvedValue(null),
  hasScope: (scopes: string[], required: string) =>
    scopes.includes(required) || scopes.includes('admin'),
  listValidApiKeyScopes: vi.fn(() => ['chat', 'admin']),
}));
vi.mock('@/lib/logging', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/lib/logging';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth/config';
import { resolveApiKey } from '@/lib/auth/api-keys';
import { withAuth, withAdminAuth } from '@/lib/auth/guards';
import { closeCoreOrgTierSection } from '@/lib/auth/admin-tier';
import { __resetAppOrgTierAdminPagesForTests } from '@/lib/auth/org-tier-admin-pages';
import {
  DEFAULT_AUTHORIZATION_POLICY,
  registerAuthorizationPolicy,
  __resetAuthorizationPolicyForTests,
  type AuthorizationPrincipal,
} from '@/lib/auth/authorization';
import { getTenantContext, type TenantContext } from '@/lib/tenancy/context';
import { TENANT_HEADER_NAME } from '@/lib/tenancy/resolver';
import { __resetHostRoutingForTests } from '@/lib/tenancy/host-routing';
import {
  SHARED_SETTINGS_REFUSAL,
  SHARED_SETTINGS_REFUSAL_CODE,
} from '@/lib/tenancy/shared-settings';

const OTHER = 'cmorg000000000000000other';
const NOT_ABOUT_OWNERSHIP = {
  ownership: { decidedBy: 'nothing', because: 'Fixture: about the guard, not the rows.' },
} as const;

function session(role: 'USER' | 'ADMIN' = 'USER', activeOrgId: string | null = null) {
  return {
    session: {
      id: 'session_1',
      userId: 'user_1',
      token: 'tok',
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      activeOrgId,
    },
    user: {
      id: 'user_1',
      name: 'Test User',
      email: 'test@example.com',
      emailVerified: true,
      image: null,
      role,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  };
}

/** A key fixture. An admin-scoped key is owned by a platform admin unless told otherwise (#746). */
function apiKey(
  scopes: string[],
  orgId: string | null,
  ownerRole: 'USER' | 'ADMIN' = scopes.includes('admin') ? 'ADMIN' : 'USER'
) {
  return {
    session: session(ownerRole),
    scopes,
    rateLimitRpm: null,
    orgId,
    ownerAccountType: 'HUMAN',
  };
}

function memberOf(role: string, status: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') {
  mockFindUnique.mockResolvedValue({ role, org: { status } });
}

const request = () => new NextRequest('http://localhost:3000/api/v1/test');
const ok = () => Response.json({ success: true });

/** A handler that reports the context it ran inside and the principal it got. */
function probe() {
  const seen: { context: TenantContext | null; principal: AuthorizationPrincipal }[] = [];
  const handler = withAuth((_req, s) => {
    seen.push({ context: getTenantContext(), principal: s.principal });
    return ok();
  }, NOT_ABOUT_OWNERSHIP);
  return { handler, seen };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TENANCY_MODE = 'single';
  mockFindUnique.mockResolvedValue(null);
  vi.mocked(headers).mockResolvedValue(new Headers());
  vi.mocked(resolveApiKey).mockResolvedValue(null);
});

afterEach(() => __resetAuthorizationPolicyForTests());

describe('the session source', () => {
  it('enters the install org for a null activeOrgId at single, with no membership read', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', null));
    const { handler, seen } = probe();

    const res = await handler(request());

    expect(res.status).toBe(200);
    expect(seen[0].context).toEqual({
      orgId: INSTALL_ORG_ID,
      source: 'session',
      role: DEFAULT_ORG_ROLE,
    });
    expect(seen[0].principal).toMatchObject({ orgId: INSTALL_ORG_ID, orgRole: DEFAULT_ORG_ROLE });
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('enters the org the session names, verified, with the membership’s role', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_ADMIN_ROLE);
    const { handler, seen } = probe();

    await handler(request());

    expect(seen[0].context).toEqual({ orgId: OTHER, source: 'session', role: ORG_ADMIN_ROLE });
    expect(seen[0].principal).toMatchObject({ orgId: OTHER, orgRole: ORG_ADMIN_ROLE });
  });

  it('refuses a non-member with a 403 that names nothing, and never runs the handler', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    const { handler, seen } = probe();

    const res = await handler(request());
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body.error.message).toBe('Access denied');
    expect(body.error.message).not.toMatch(/member|org/i);
    expect(seen).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      'tenancy: refused to enter an org for a request',
      expect.objectContaining({ guard: 'withAuth', refused: 'not-a-member' })
    );
  });

  it('refuses a suspended org with the same message — no enumeration', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', OTHER));
    memberOf(ORG_OWNER_ROLE, 'SUSPENDED');

    const res = await withAdminAuth(() => ok())(request());
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body.error.message).toBe('Access denied');
    expect(logger.warn).toHaveBeenCalledWith(
      'tenancy: refused to enter an org for a request',
      expect.objectContaining({ guard: 'withAdminAuth', refused: 'org-suspended' })
    );
  });

  it('at multi a session with no org is refused, even a platform admin', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', null));

    const res = await withAdminAuth(() => ok())(request());

    expect(res.status).toBe(403);
  });
});

describe('the resolver header', () => {
  it('wins over the session’s org for this request, verified against membership', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', INSTALL_ORG_ID));
    vi.mocked(headers).mockResolvedValue(new Headers({ [TENANT_HEADER_NAME]: OTHER }));
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    await handler(request());

    expect(seen[0].context).toEqual({ orgId: OTHER, source: 'resolver', role: DEFAULT_ORG_ROLE });
    expect(mockFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId_userId: { orgId: OTHER, userId: 'user_1' } } })
    );
  });

  it('is refused when the caller is not a member of the org it names — it picks, it never grants', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
    vi.mocked(headers).mockResolvedValue(new Headers({ [TENANT_HEADER_NAME]: OTHER }));

    const res = await withAdminAuth(() => ok())(request());

    expect(res.status).toBe(403);
  });
});

describe('the API-key source', () => {
  it('an admin-scoped key enters no org: the handler runs outside any context', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], null));
    const { handler, seen } = probe();

    await handler(request());

    expect(seen[0].context).toBeNull();
    expect(seen[0].principal).not.toHaveProperty('orgId');
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('withAuth refuses an org-bound admin key too — the same row the withAdminAuth floor refuses (t-673)', async () => {
    // Without this the row would be 403 on every admin route and admitted on
    // every other, running with NO org scope at all.
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], OTHER));
    const { handler, seen } = probe();

    const res = await handler(request());

    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      'tenancy: refused to enter an org for a request',
      expect.objectContaining({ guard: 'withAuth', refused: 'bound-admin-key' })
    );
  });

  it('a key with no org enters the install org at single, as its owner would', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], null));
    const { handler, seen } = probe();

    await handler(request());

    expect(seen[0].context).toEqual({
      orgId: INSTALL_ORG_ID,
      source: 'api-key',
      role: DEFAULT_ORG_ROLE,
    });
  });

  it('a key bound to an org enters it, verified against the owner’s membership', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], OTHER));
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    await handler(request());

    expect(seen[0].context).toMatchObject({ orgId: OTHER, source: 'api-key' });
  });

  it('a key whose owner has left the org is refused', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], OTHER));
    const { handler, seen } = probe();

    const res = await handler(request());

    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('withAdminAuth enters no org for an admin key, by the same rule', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], null));
    let context: TenantContext | null | undefined;

    const res = await withAdminAuth(() => {
      context = getTenantContext();
      return ok();
    })(request());

    expect(res.status).toBe(200);
    expect(context).toBeNull();
  });

  it('withAdminAuth refuses an org-bound key whatever its scopes — the floor the seam promised (t-673)', async () => {
    // Mint forbids `admin` + org and the backfill leaves admin keys unbound,
    // so no honest row has both; a row that does is refused here, before the
    // policy is asked, rather than admitted to every org's admin surface.
    const seen: (TenantContext | null)[] = [];
    const handler = withAdminAuth(() => {
      seen.push(getTenantContext());
      return ok();
    });

    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], OTHER));
    expect((await handler(request())).status).toBe(403);
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], INSTALL_ORG_ID));
    expect((await handler(request())).status).toBe(403);
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], OTHER));
    expect((await handler(request())).status).toBe(403);

    expect(seen).toEqual([]);
    // And the control: the same key with no org is the platform credential.
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], null));
    expect((await handler(request())).status).toBe(200);
    expect(seen).toEqual([null]);
  });
});

describe('a route that declares it does not enter an org', () => {
  const LEAVES_ORG = {
    ...NOT_ABOUT_OWNERSHIP,
    tenancy: { entersOrg: false, because: 'Fixture: the way out of a refused org.' },
  } as const;

  it('is reachable from a suspended active org — the switch must not be behind the refusal', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE, 'SUSPENDED');
    let context: TenantContext | null | undefined;
    let principal: AuthorizationPrincipal | undefined;

    const res = await withAuth((_req, s) => {
      context = getTenantContext();
      principal = s.principal;
      return ok();
    }, LEAVES_ORG)(request());

    expect(res.status).toBe(200);
    // No membership read either: the route did not ask which org.
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(context).toBeNull();
    expect(principal).not.toHaveProperty('orgId');
  });

  it('is reachable from an org the caller was removed from', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    mockFindUnique.mockResolvedValue(null);

    const res = await withAuth(() => ok(), LEAVES_ORG)(request());

    expect(res.status).toBe(200);
  });

  it('control: the same session on an ordinary route is refused', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE, 'SUSPENDED');

    const res = await withAuth(() => ok(), NOT_ABOUT_OWNERSHIP)(request());

    expect(res.status).toBe(403);
  });
});

describe('the scope', () => {
  it('covers the resource resolver and the policy, not only the handler', async () => {
    // §107's data layer will read the context inside the resolver's own query;
    // a resolver outside the scope would throw "No tenant context" at multi.
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_ADMIN_ROLE);
    const seen: string[] = [];
    __resetAuthorizationPolicyForTests();
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canRead: (viewer, target, scope) => {
        seen.push(`policy:${getTenantContext()?.orgId}`);
        return DEFAULT_AUTHORIZATION_POLICY.canRead(viewer, target, scope);
      },
    });

    await withAuth(
      () => {
        seen.push(`handler:${getTenantContext()?.orgId}`);
        return ok();
      },
      {
        ownership: { decidedBy: 'resource', because: 'Fixture.' },
        resource: () => {
          seen.push(`resolver:${getTenantContext()?.orgId}`);
          return { kind: 'thing', id: 't1', ownerId: 'user_1' };
        },
      }
    )(request());

    // The guard asks the policy more than once per request (the ownerless-read
    // capability question, per kind); every ask, the resolver and the handler
    // must all be inside the same scope.
    expect(seen[0]).toBe(`resolver:${OTHER}`);
    expect(seen.at(-1)).toBe(`handler:${OTHER}`);
    expect(seen.filter((entry) => entry.startsWith('policy:'))).not.toHaveLength(0);
    expect(new Set(seen.map((entry) => entry.split(':')[1]))).toEqual(new Set([OTHER]));
  });

  it('does not leak past the response', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', null));
    const { handler } = probe();

    await handler(request());

    expect(getTenantContext()).toBeNull();
  });

  it('is still entered when the handler throws, so the org sees its own 500 (§108 t-714)', async () => {
    // handleAPIError logs from the guard's outer catch. Logged outside the
    // scope, that line carries no org — and once the admin Logs page is
    // scoped to the reading org, the org whose request failed is the one org
    // that cannot see its own error.
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_ADMIN_ROLE);

    const loggedIn: (string | null)[] = [];
    vi.mocked(logger.error).mockImplementation(() => {
      loggedIn.push(getTenantContext()?.orgId ?? null);
    });

    const handler = withAuth(() => {
      throw new Error('handler blew up');
    }, NOT_ABOUT_OWNERSHIP);

    const response = await handler(request());

    expect(response.status).toBe(500);
    expect(loggedIn).toEqual([OTHER]);
    // And nothing leaks past the response.
    expect(getTenantContext()).toBeNull();
  });

  it('does the same in withAdminAuth — the guard serving the Logs page itself', async () => {
    // Both guards or neither: this seam's own docblock records that a rule
    // applied to one and not the other has already shipped three times. And
    // withAdminAuth is what serves /api/v1/admin/logs, so its 500s are the
    // ones an org admin is likeliest to go looking for.
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', OTHER));
    memberOf(ORG_ADMIN_ROLE);

    const loggedIn: (string | null)[] = [];
    vi.mocked(logger.error).mockImplementation(() => {
      loggedIn.push(getTenantContext()?.orgId ?? null);
    });

    // An org-tier route: outside the install org a platform admin who is a
    // member is presented as their org role (t-1032), so a platform-tier
    // route would refuse them before the handler ran.
    const handler = withAdminAuth(
      () => {
        throw new Error('admin handler blew up');
      },
      { ...NOT_ABOUT_OWNERSHIP, tier: 'org' }
    );

    const response = await handler(request());

    expect(response.status).toBe(500);
    expect(loggedIn).toEqual([OTHER]);
  });

  it('logs outside any org when the failure came before one was chosen', async () => {
    // A throw from the session read itself: there is no org to enter, and the
    // catch must not invent one.
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockRejectedValue(new Error('auth is down'));

    const loggedIn: (string | null)[] = [];
    vi.mocked(logger.error).mockImplementation(() => {
      loggedIn.push(getTenantContext()?.orgId ?? null);
    });

    const handler = withAuth(() => ok(), NOT_ABOUT_OWNERSHIP);
    const response = await handler(request());

    expect(response.status).toBe(500);
    expect(loggedIn).toEqual([null]);
  });

  it('is entered before the handler and the policy alike: the policy sees the same org', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_ADMIN_ROLE);
    const askedWith: unknown[] = [];
    __resetAuthorizationPolicyForTests();
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canRead: (viewer, target, scope) => {
        askedWith.push({ orgId: viewer.orgId, orgRole: viewer.orgRole, scope });
        return DEFAULT_AUTHORIZATION_POLICY.canRead(viewer, target, scope);
      },
    });
    const { handler, seen } = probe();

    await handler(request());

    expect(askedWith[0]).toEqual({ orgId: OTHER, orgRole: ORG_ADMIN_ROLE, scope: { org: OTHER } });
    expect(seen[0].context?.orgId).toBe(OTHER);
  });
});

describe('a route that writes shared settings (§107 t-751)', () => {
  const SHARED = { writesSharedSettings: true } as const;

  /** A write handler that records each time it actually runs. */
  function sharedWrite() {
    const ran: (string | null | undefined)[] = [];
    const handler = withAdminAuth(() => {
      ran.push(getTenantContext()?.orgId);
      return ok();
    }, SHARED);
    return { handler, ran };
  }

  it('at multi refuses a platform admin acting in a customer org before the handler, as their org role (t-1032)', async () => {
    // A platform admin who is a member there is presented as that role
    // alone, so a platform-tier route refuses them in the policy, with the
    // ordinary refusal — not the shared-settings one, which would tell them
    // what only switching to the install org could change.
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', OTHER));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = sharedWrite();

    const res = await handler(request());
    const body = (await res.json()) as { error: { code: string; message: string } };

    expect(res.status).toBe(403);
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).not.toBe(SHARED_SETTINGS_REFUSAL);
    expect(ran).toEqual([]);
  });

  it('at multi refuses a shared-settings write outside the install org, naming the install org, to a caller the route admits', async () => {
    // Who reaches this now is whoever a route's tier admits in a customer
    // org — here an org-tier route, and an org OWNER.
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE);
    const ran: (string | null | undefined)[] = [];
    const handler = withAdminAuth(
      () => {
        ran.push(getTenantContext()?.orgId);
        return ok();
      },
      { ...SHARED, tier: 'org' }
    );

    const res = await handler(request());
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string; details?: Record<string, unknown> };
    };

    expect(res.status).toBe(403);
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toBe(SHARED_SETTINGS_REFUSAL);
    expect(body.error.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
    expect(ran).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      'tenancy: refused a shared-settings write outside the install org',
      expect.objectContaining({ userId: 'user_1', orgId: OTHER })
    );
  });

  it('control: the same caller reaches a route that does not declare it — reads stay open', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE);

    const res = await withAdminAuth(() => ok(), { ...NOT_ABOUT_OWNERSHIP, tier: 'org' })(request());

    expect(res.status).toBe(200);
  });

  it('at multi allows the install org', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = sharedWrite();

    expect((await handler(request())).status).toBe(200);
    expect(ran).toEqual([INSTALL_ORG_ID]);
  });

  it('at multi allows an unbound admin API key, which enters no org', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], null));
    const { handler, ran } = sharedWrite();

    expect((await handler(request())).status).toBe(200);
    expect(ran).toEqual([undefined]);
  });

  it('changes nothing at single, whatever org the session names', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', OTHER));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = sharedWrite();

    expect((await handler(request())).status).toBe(200);
    expect(ran).toEqual([OTHER]);
  });

  it('answers a caller who may not administer with the ordinary refusal, not the install-org one', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_ADMIN_ROLE);
    const { handler, ran } = sharedWrite();

    const res = await handler(request());
    const body = (await res.json()) as { error: { message: string } };

    expect(res.status).toBe(403);
    expect(body.error.message).toBe('Admin access required');
    expect(ran).toEqual([]);
  });
});

describe('a route that declares the org tier (§111 t-810)', () => {
  // An org admin's rows are narrowed to their own, so a route that admits
  // them owes an ownership decision: undeclared, the guard reports it (and
  // refuses under test). Every route t-811 opens declares one; so do these.
  const ORG_TIER = { tier: 'org', ...NOT_ABOUT_OWNERSHIP } as const;

  /** An admin handler that records the org it ran in, each time it runs. */
  function orgTierRoute(options: Parameters<typeof withAdminAuth>[1] = ORG_TIER) {
    const ran: (string | null | undefined)[] = [];
    const handler = withAdminAuth(() => {
      ran.push(getTenantContext()?.orgId);
      return ok();
    }, options);
    return { handler, ran };
  }

  it.each([ORG_OWNER_ROLE, ORG_ADMIN_ROLE])(
    'at multi admits a %s of the entered org, and runs the handler in that org',
    async (role) => {
      mockEnv.TENANCY_MODE = 'multi';
      vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
      memberOf(role);
      const { handler, ran } = orgTierRoute();

      expect((await handler(request())).status).toBe(200);
      expect(ran).toEqual([OTHER]);
    }
  );

  it('control: the same org OWNER is refused a route that does not declare it', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = orgTierRoute(NOT_ABOUT_OWNERSHIP);

    expect((await handler(request())).status).toBe(403);
    expect(ran).toEqual([]);
  });

  it('refuses a MEMBER, and an org admin who is not a member of the org they name', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(DEFAULT_ORG_ROLE);
    const member = orgTierRoute();
    expect((await member.handler(request())).status).toBe(403);
    expect(member.ran).toEqual([]);

    mockFindUnique.mockResolvedValue(null);
    const stranger = orgTierRoute();
    expect((await stranger.handler(request())).status).toBe(403);
    expect(stranger.ran).toEqual([]);
  });

  it('refuses an org-bound API key whose owner is the org’s OWNER — at the key floor', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], OTHER));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = orgTierRoute();

    const res = await handler(request());
    const body = (await res.json()) as { error: { message: string } };

    expect(res.status).toBe(403);
    expect(body.error.message).toBe('Admin scope required');
    expect(ran).toEqual([]);
  });

  it('admits nobody new at single: an OWNER of a non-install org is refused', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = orgTierRoute();

    expect((await handler(request())).status).toBe(403);
    expect(ran).toEqual([]);
  });

  it('still admits a platform admin, at single and at multi', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', null));
    expect((await orgTierRoute().handler(request())).status).toBe(200);

    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
    memberOf(ORG_OWNER_ROLE);
    expect((await orgTierRoute().handler(request())).status).toBe(200);
  });

  it('widens admission only: a shared-settings write on an org-tier route is still refused outside the install org', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    memberOf(ORG_OWNER_ROLE);
    const { handler, ran } = orgTierRoute({ ...ORG_TIER, writesSharedSettings: true });

    const res = await handler(request());
    const body = (await res.json()) as { error: { message: string } };

    expect(res.status).toBe(403);
    expect(body.error.message).toBe(SHARED_SETTINGS_REFUSAL);
    expect(ran).toEqual([]);
  });

  // A fork that keeps core's orchestration platform-only (t-929): the route's
  // declaration stands, and this install treats it as undeclared.
  describe('with orchestration closed to org admins (t-929)', () => {
    const AGENTS = 'http://localhost:3000/api/v1/admin/orchestration/agents';
    const LEADS = 'http://localhost:3000/api/v1/admin/leads';

    beforeEach(() => {
      mockEnv.TENANCY_MODE = 'multi';
      closeCoreOrgTierSection('orchestration');
    });
    afterEach(() => {
      __resetAppOrgTierAdminPagesForTests();
    });

    it('refuses an org OWNER a declared route in the closed section', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
      memberOf(ORG_OWNER_ROLE);
      const { handler, ran } = orgTierRoute();

      expect((await handler(new NextRequest(AGENTS))).status).toBe(403);
      expect(ran).toEqual([]);
    });

    it('control: the same OWNER is admitted when nothing is closed', async () => {
      __resetAppOrgTierAdminPagesForTests();
      vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
      memberOf(ORG_OWNER_ROLE);
      const { handler, ran } = orgTierRoute();

      expect((await handler(new NextRequest(AGENTS))).status).toBe(200);
      expect(ran).toEqual([OTHER]);
    });

    it('still admits an org OWNER to a declared route outside it — the fork’s own', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
      memberOf(ORG_OWNER_ROLE);
      const { handler, ran } = orgTierRoute();

      expect((await handler(new NextRequest(LEADS))).status).toBe(200);
      expect(ran).toEqual([OTHER]);
    });

    it('leaves a platform admin’s console as it was', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
      memberOf(ORG_OWNER_ROLE);

      expect((await orgTierRoute().handler(new NextRequest(AGENTS))).status).toBe(200);
    });
  });
});

describe('on an org host (§140 t-1138)', () => {
  const HOST_ORG = 'cmorg00000000000000000acme';
  const onAcme = () =>
    new NextRequest('https://acme.example.com/api/v1/test', {
      headers: { host: 'acme.example.com' },
    });

  beforeEach(() => {
    __resetHostRoutingForTests();
    mockEnv.TENANCY_MODE = 'multi';
    mockEnv.ORG_SUBDOMAINS_PARENT = 'example.com';
    mockEnv.BETTER_AUTH_URL = 'https://app.example.com';
    mockSubdomainFindUnique.mockResolvedValue({
      status: 'LIVE',
      org: { id: HOST_ORG, status: 'ACTIVE' },
    });
  });

  afterEach(() => {
    delete mockEnv.ORG_SUBDOMAINS_PARENT;
    delete mockEnv.BETTER_AUTH_URL;
  });

  it('enters the host’s org, over the session’s choice and a forged header, verified', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    vi.mocked(headers).mockResolvedValue(
      new Headers({ host: 'acme.example.com', [TENANT_HEADER_NAME]: OTHER })
    );
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    await handler(onAcme());

    expect(seen[0].context).toEqual({
      orgId: HOST_ORG,
      source: 'resolver',
      role: DEFAULT_ORG_ROLE,
    });
    expect(mockFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId_userId: { orgId: HOST_ORG, userId: 'user_1' } } })
    );
  });

  it('refuses a signed-in non-member of the host’s org: the host picks, it never grants', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    vi.mocked(headers).mockResolvedValue(new Headers({ host: 'acme.example.com' }));
    const { handler, seen } = probe();

    const res = await handler(onAcme());

    expect(res.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('refuses an API key bound to another org with a 403', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], OTHER));
    vi.mocked(headers).mockResolvedValue(new Headers({ host: 'acme.example.com' }));
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    const res = await handler(onAcme());

    expect(res.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('serves an API key of the host’s own org', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], HOST_ORG));
    vi.mocked(headers).mockResolvedValue(new Headers({ host: 'acme.example.com' }));
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    const res = await handler(onAcme());

    expect(res.status).toBe(200);
    expect(seen[0].context?.orgId).toBe(HOST_ORG);
  });

  it('refuses a platform admin key: no org host serves one', async () => {
    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], null));
    vi.mocked(headers).mockResolvedValue(new Headers({ host: 'acme.example.com' }));

    const res = await withAdminAuth(() => ok())(onAcme());

    expect(res.status).toBe(403);
  });

  it('checks a key against the handed request, needing no request scope', async () => {
    // A handler called directly (the smoke harness) has no Next request scope,
    // so `headers()` throws; a key's host check must not depend on it.
    const outsideScope = new Error('`headers` was called outside a request scope');
    vi.mocked(headers).mockRejectedValue(outsideScope);

    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['chat'], OTHER));
    memberOf(DEFAULT_ORG_ROLE);
    expect((await probe().handler(onAcme())).status).toBe(403);

    vi.mocked(resolveApiKey).mockResolvedValue(apiKey(['admin'], null));
    const offHost = new NextRequest('https://app.example.com/api/v1/admin/x', {
      headers: { host: 'app.example.com' },
    });
    expect((await withAdminAuth(() => ok())(offHost)).status).toBe(200);
  });

  it('is a 404 for a name no org holds, never the session’s org', async () => {
    mockSubdomainFindUnique.mockResolvedValue(null);
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    vi.mocked(headers).mockResolvedValue(
      new Headers({ host: 'gone.example.com', [TENANT_HEADER_NAME]: OTHER })
    );
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    const res = await handler(onAcme());

    expect(res.status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('is a 503 when the lookup fails, never the session’s org', async () => {
    mockSubdomainFindUnique.mockRejectedValue(new Error('connection refused'));
    vi.mocked(auth.api.getSession).mockResolvedValue(session('USER', OTHER));
    vi.mocked(headers).mockResolvedValue(new Headers({ host: 'acme.example.com' }));
    memberOf(DEFAULT_ORG_ROLE);
    const { handler, seen } = probe();

    const res = await handler(onAcme());

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(seen).toHaveLength(0);
  });
});
