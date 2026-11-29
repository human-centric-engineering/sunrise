/**
 * Tests: lib/auth/route-admission.ts — the question `withAdminAuth` asks,
 * askable away from a request (t-1132).
 *
 * The policy is the real registry with a recording policy registered, so the
 * test sees exactly what reached `canAdminister`: the principal as given, no
 * resource, the route's scope, and the tenant context it was asked inside.
 */
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';

import {
  __resetAuthorizationPolicyForTests,
  DEFAULT_AUTHORIZATION_POLICY,
  registerAuthorizationPolicy,
  type AuthorizationPrincipal,
} from '@/lib/auth/authorization';
import { adminRouteAdmits, tierScope } from '@/lib/auth/route-admission';
import { env } from '@/lib/env';
import { getTenantContext } from '@/lib/tenancy/context';
import type { OrgEntry } from '@/lib/tenancy/entry';

const ORG = 'cmorg000000000000000other';
const ENTRY: OrgEntry = { orgId: ORG, role: 'ADMIN', source: 'mcp-key' };
const PRINCIPAL: AuthorizationPrincipal = {
  userId: 'user-1',
  role: 'USER',
  credential: 'session',
  orgId: ORG,
  orgRole: 'ADMIN',
};

afterEach(() => __resetAuthorizationPolicyForTests());

describe('adminRouteAdmits', () => {
  it('asks canAdminister with no resource and the route’s scope, inside the entered org', async () => {
    const asked: unknown[] = [];
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: (viewer, resource, scope) => {
        asked.push({ viewer, resource, scope, ctx: getTenantContext() });
        return Promise.resolve(true);
      },
    });

    await expect(
      adminRouteAdmits(PRINCIPAL, ENTRY, { tier: 'org', pathname: '/api/v1/admin/x' })
    ).resolves.toBe(true);

    expect(asked).toEqual([
      {
        viewer: PRINCIPAL,
        resource: null,
        scope: { org: ORG, tier: 'org' },
        ctx: expect.objectContaining({ orgId: ORG, source: 'mcp-key' }),
      },
    ]);
    // The org is entered for the question only.
    expect(getTenantContext()).toBeNull();
  });

  it('answers what the policy answers', async () => {
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: () => Promise.resolve(false),
    });

    await expect(
      adminRouteAdmits(PRINCIPAL, ENTRY, { tier: 'org', pathname: '/api/v1/admin/x' })
    ).resolves.toBe(false);
  });

  it('with the default policy at multi: an org ADMIN is admitted to an org-tier route, a MEMBER is not', async () => {
    const previous = env.TENANCY_MODE;
    env.TENANCY_MODE = 'multi';
    onTestFinished(() => {
      env.TENANCY_MODE = previous;
    });
    const route = { tier: 'org' as const, pathname: '/api/v1/admin/x' };
    await expect(adminRouteAdmits(PRINCIPAL, ENTRY, route)).resolves.toBe(true);
    await expect(
      adminRouteAdmits({ ...PRINCIPAL, orgRole: 'MEMBER' }, { ...ENTRY, role: 'MEMBER' }, route)
    ).resolves.toBe(false);
  });
});

describe('tierScope', () => {
  it('passes nothing for an undeclared route: it is the platform’s', () => {
    expect(tierScope(undefined, 'some_switch', '/api/v1/admin/x')).toEqual({});
  });

  it('passes the declared tier, and the switch beside it', () => {
    expect(tierScope('org', undefined, '/api/v1/admin/x')).toEqual({ tier: 'org' });
    expect(tierScope('org', 'some_switch', '/api/v1/admin/x')).toEqual({
      tier: 'org',
      requires: 'some_switch',
    });
  });
});
