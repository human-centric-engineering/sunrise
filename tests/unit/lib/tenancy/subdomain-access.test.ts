/**
 * Tests: lib/tenancy/subdomain-access.ts — the rules on top of the policy for
 * the subdomain routes (§140 t-1136)
 *
 * The routes' own tests run these through the guard. Here each rule is held
 * on its own, including the install-org rule for staff writes, which the
 * default guard already makes unreachable from a customer's org: it stays for
 * a fork whose policy admits staff there, and this is what proves it bites.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenancy = vi.hoisted(() => ({ mayChange: true }));
vi.mock('@/lib/tenancy/shared-settings', () => ({
  mayChangeOrgCommercialSettings: () => tenancy.mayChange,
  SHARED_SETTINGS_REFUSAL_CODE: 'shared_settings_install_org_only',
}));

const db = vi.hoisted(() => ({ org: { findUnique: vi.fn() } }));
vi.mock('@/lib/db/client', () => ({ prisma: db }));

import {
  assertActsForOrgSubdomains,
  assertStaffMayChangeSubdomains,
  resolveSubdomainsResource,
  SUBDOMAINS_RESOURCE_KIND,
} from '@/lib/tenancy/subdomain-access';
import type { AuthenticatedSession } from '@/lib/auth/guards';
import { API_KEY_SESSION_ID_PREFIX } from '@/lib/auth/api-keys';

const ORG = 'cmorg000000000000000other';

function sessionIn(
  orgId: string | null,
  sessionId = 'cmsess0000000000000000one'
): AuthenticatedSession {
  return {
    session: { id: sessionId },
    user: { id: 'cmuser0000000000000000one' },
    principal: { orgId },
  } as unknown as AuthenticatedSession;
}

beforeEach(() => {
  tenancy.mayChange = true;
  db.org.findUnique.mockReset();
});

describe('resolveSubdomainsResource', () => {
  it('names the org the URL names, as its subdomains', async () => {
    db.org.findUnique.mockResolvedValue({ id: ORG });
    await expect(resolveSubdomainsResource({ id: ORG })).resolves.toEqual({
      kind: SUBDOMAINS_RESOURCE_KIND,
      id: ORG,
      orgId: ORG,
    });
  });

  it('names nothing for an org that does not exist', async () => {
    db.org.findUnique.mockResolvedValue(null);
    await expect(resolveSubdomainsResource({ id: ORG })).resolves.toBeNull();
  });
});

describe('assertActsForOrgSubdomains', () => {
  it('admits a browser session acting in the org', () => {
    expect(() => assertActsForOrgSubdomains(sessionIn(ORG), ORG)).not.toThrow();
  });

  it('refuses an API key, even one bound to the org', () => {
    expect(() =>
      assertActsForOrgSubdomains(sessionIn(ORG, `${API_KEY_SESSION_ID_PREFIX}key`), ORG)
    ).toThrow(/browser session/);
  });

  it('refuses a session acting in another org', () => {
    expect(() => assertActsForOrgSubdomains(sessionIn('install'), ORG)).toThrow(
      /Switch to this organisation/
    );
  });
});

describe('assertStaffMayChangeSubdomains', () => {
  it('admits a change from the install org', () => {
    expect(() => assertStaffMayChangeSubdomains(sessionIn('install'))).not.toThrow();
  });

  it('refuses a change from a customer’s org, naming the install-org rule', () => {
    tenancy.mayChange = false;
    let caught: unknown;
    try {
      assertStaffMayChangeSubdomains(sessionIn(ORG));
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      status: 403,
      details: { reason: 'shared_settings_install_org_only' },
    });
  });
});
