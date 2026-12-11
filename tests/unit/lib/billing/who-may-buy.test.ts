/**
 * Unit Tests: who may commit an org to paying (t-1225)
 *
 * `assertMayChangeBilling()` checks four floors, then asks who may buy: the
 * app's answer from `setWhoMayBuy()`, or the org's OWNER when it gave none.
 *
 * - With nothing registered, only the OWNER passes (Sunrise's rule as before).
 * - An answer that admits an ADMIN admits the ADMIN.
 * - Under an answer that admits EVERYONE, each floor still refuses on its
 *   own: an API key, a support session, a viewer acting in another org, and
 *   the install org. So no answer can lift them.
 * - An answer that throws, returns a promise or anything but a boolean,
 *   refuses, and says so in the log.
 * - The answer is registered from `initAppBilling()` through the REAL billing
 *   init gate, read lazily, and rolled back with the rest of the init when it
 *   throws (`platform.seam-design`).
 *
 * @see lib/billing/buyers.ts
 * @see lib/billing/org-access.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

const tenant = vi.hoisted(() => ({ entry: null as { source: string } | null }));
vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  getTenantContext: () => tenant.entry,
}));

import { ConflictError, ForbiddenError } from '@/lib/api/errors';
import { initAppBilling } from '@/lib/app/billing';
import { API_KEY_SESSION_ID_PREFIX } from '@/lib/auth/api-keys';
import type { AuthenticatedSession } from '@/lib/auth/guards';
import {
  billingBuyerSlot,
  buyersToTell,
  mayBuyForOrg,
  ownerMayBuy,
  setWhoMayBuy,
  type BillingBuyer,
  type WhoMayBuy,
} from '@/lib/billing/buyers';
import { assertMayChangeBilling } from '@/lib/billing/org-access';
import { __resetBillingPlansForTests, billingPlansFailed, registerPlan } from '@/lib/billing/plans';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';
const USER_ID = 'cmjbv4i3x00003wsloputgwul';

const admitsAdmins: WhoMayBuy = (buyer) => ownerMayBuy(buyer) || buyer.orgRole === ORG_ADMIN_ROLE;

/** A session acting in `orgId` with `orgRole` there; `apiKey` makes it a key's. */
function sessionAs(
  orgRole: string | null,
  orgId: string = ORG,
  apiKey = false
): AuthenticatedSession {
  const session = {
    session: {
      id: apiKey ? `${API_KEY_SESSION_ID_PREFIX}one` : 'session_123',
      userId: USER_ID,
      expiresAt: new Date(Date.now() + 60_000),
      token: 't',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    user: {
      id: USER_ID,
      email: 'u@example.com',
      name: 'U',
      emailVerified: true,
      image: null,
      role: 'USER',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    principal: {
      userId: USER_ID,
      role: 'USER',
      credential: apiKey ? ('api-key' as const) : ('session' as const),
      orgId,
      orgRole,
    },
  };
  // A fixture, not external data: the guard's extra getters are not read here.
  return session as unknown as AuthenticatedSession;
}

/** What `assertMayChangeBilling` threw, or `null` for an admission. */
function refusal(session: AuthenticatedSession, orgId = ORG): unknown {
  try {
    assertMayChangeBilling(session, orgId);
    return null;
  } catch (error) {
    return error;
  }
}

function appRegisters(body: () => void) {
  vi.mocked(initAppBilling).mockImplementation(body);
}

beforeEach(() => {
  vi.clearAllMocks();
  tenant.entry = null;
  __resetBillingPlansForTests();
});

afterEach(() => {
  __resetBillingPlansForTests();
});

describe('with nothing registered', () => {
  it('admits the OWNER and refuses an ADMIN, a MEMBER and a viewer with no role', () => {
    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeNull();
    for (const role of [ORG_ADMIN_ROLE, DEFAULT_ORG_ROLE, null]) {
      const error = refusal(sessionAs(role));
      expect(error).toBeInstanceOf(ForbiddenError);
      expect((error as Error).message).toBe(
        'Only an owner of this organisation can change its billing'
      );
    }
    // The read ran the app's init, which set nothing.
    expect(initAppBilling).toHaveBeenCalledTimes(1);
    expect(billingBuyerSlot().answer).toBeNull();
  });
});

describe('an app answer registered from initAppBilling()', () => {
  it('admits an ADMIN, keeps the OWNER, and still refuses a MEMBER', () => {
    appRegisters(() => setWhoMayBuy(admitsAdmins));

    expect(refusal(sessionAs(ORG_ADMIN_ROLE))).toBeNull();
    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeNull();
    const member = refusal(sessionAs(DEFAULT_ORG_ROLE));
    expect(member).toBeInstanceOf(ForbiddenError);
    // The app's rule is not Sunrise's, so the refusal does not name the OWNER.
    expect((member as Error).message).toBe("You may not change this organisation's billing");
  });

  it('is asked with the viewer, frozen, and only after the floors', () => {
    const asked: BillingBuyer[] = [];
    appRegisters(() =>
      setWhoMayBuy((buyer) => {
        asked.push(buyer);
        return true;
      })
    );

    expect(refusal(sessionAs(DEFAULT_ORG_ROLE))).toBeNull();
    expect(asked).toEqual([{ userId: USER_ID, orgId: ORG, orgRole: DEFAULT_ORG_ROLE }]);
    expect(Object.isFrozen(asked[0])).toBe(true);

    // A floor refuses before the answer is asked.
    refusal(sessionAs(DEFAULT_ORG_ROLE, ORG, true));
    expect(asked).toHaveLength(1);
  });

  it('a later call replaces an earlier one', () => {
    appRegisters(() => {
      setWhoMayBuy(() => true);
      setWhoMayBuy(admitsAdmins);
    });
    expect(refusal(sessionAs(DEFAULT_ORG_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(refusal(sessionAs(ORG_ADMIN_ROLE))).toBeNull();
  });

  it('is rolled back with the rest of the init when the init throws: the OWNER again', () => {
    appRegisters(() => {
      setWhoMayBuy(() => true);
      registerPlan({ key: 'free', label: 'Free', switches: { nothing_registers_this: true } });
    });

    expect(refusal(sessionAs(DEFAULT_ORG_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(refusal(sessionAs(ORG_ADMIN_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeNull();
    expect(billingPlansFailed()).toBe(true);
    expect(billingBuyerSlot().answer).toBeNull();
  });
});

describe('the four floors hold under an answer that admits everyone', () => {
  beforeEach(() => {
    appRegisters(() => setWhoMayBuy(() => true));
  });

  // The assert alone: at a route, the policy's `org.billing` read refuses a
  // MEMBER first unless the app's policy admits them too.
  it('admits a MEMBER acting in the org in a browser session (the answer is live)', () => {
    expect(refusal(sessionAs(DEFAULT_ORG_ROLE))).toBeNull();
  });

  it('refuses an API key, even its owner’s', () => {
    const error = refusal(sessionAs(ORG_OWNER_ROLE, ORG, true));
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as Error).message).toMatch(/browser session/);
  });

  it('refuses a support session', () => {
    tenant.entry = { source: 'support' };
    const error = refusal(sessionAs(ORG_ADMIN_ROLE));
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as Error).message).toMatch(/Support staff/);
  });

  it('refuses a viewer acting in another org', () => {
    const error = refusal(sessionAs(ORG_OWNER_ROLE, ELSEWHERE));
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as Error).message).toMatch(/Switch to this organisation/);
  });

  it('refuses the install org, even its OWNER acting in it', () => {
    const error = refusal(sessionAs(ORG_OWNER_ROLE, INSTALL_ORG_ID), INSTALL_ORG_ID);
    expect(error).toBeInstanceOf(ConflictError);
  });
});

describe('the answer fails closed', () => {
  it('an answer that throws refuses, and the log says why', () => {
    appRegisters(() =>
      setWhoMayBuy(() => {
        throw new Error('finance roles table unreachable');
      })
    );

    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(mockLog.error).toHaveBeenCalledWith(
      'billing: the app’s answer to who may buy threw; refused',
      expect.objectContaining({
        orgId: ORG,
        userId: USER_ID,
        error: expect.stringContaining('finance roles table unreachable'),
      })
    );
  });

  it('an async answer refuses, even one that would say yes', async () => {
    const asyncAnswer = async () => true;
    appRegisters(() => setWhoMayBuy(asyncAnswer as unknown as WhoMayBuy));

    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(mockLog.error).toHaveBeenCalledWith(
      'billing: the app’s answer to who may buy did not return true or false; refused',
      expect.objectContaining({ returned: 'a promise (the answer must be synchronous)' })
    );
    // A rejecting one is settled quietly rather than left unhandled.
    setWhoMayBuy((() => Promise.reject(new Error('late'))) as unknown as WhoMayBuy);
    expect(mayBuyForOrg({ userId: USER_ID, orgId: ORG, orgRole: ORG_OWNER_ROLE })).toBe(false);
    await Promise.resolve();

    // A value whose `then` cannot even be read is refused, not thrown.
    const hostile = {
      get then(): never {
        throw new Error('no then');
      },
    };
    setWhoMayBuy((() => hostile) as unknown as WhoMayBuy);
    expect(mayBuyForOrg({ userId: USER_ID, orgId: ORG, orgRole: ORG_OWNER_ROLE })).toBe(false);

    // A thenable that is not a native Promise is a promise too.
    const rejectingThenable = {
      then: (_ok: unknown, fail: (e: Error) => void) => fail(new Error('late')),
    };
    setWhoMayBuy((() => rejectingThenable) as unknown as WhoMayBuy);
    expect(mayBuyForOrg({ userId: USER_ID, orgId: ORG, orgRole: ORG_OWNER_ROLE })).toBe(false);
    expect(mockLog.error).toHaveBeenLastCalledWith(
      'billing: the app’s answer to who may buy did not return true or false; refused',
      expect.objectContaining({ returned: 'a promise (the answer must be synchronous)' })
    );
    await Promise.resolve();
  });

  it.each([
    ['a truthy string', 'yes'],
    ['one', 1],
    ['undefined', undefined],
  ])('an answer that returns %s refuses', (_name, value) => {
    appRegisters(() => setWhoMayBuy((() => value) as unknown as WhoMayBuy));
    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(mockLog.error).toHaveBeenCalledWith(
      'billing: the app’s answer to who may buy did not return true or false; refused',
      expect.objectContaining({ returned: typeof value })
    );
  });
});

describe('setWhoMayBuy', () => {
  it.each([null, undefined, 'OWNER', true, {}])('refuses %s', (bad) => {
    expect(() => setWhoMayBuy(bad as WhoMayBuy)).toThrow(
      'setWhoMayBuy() needs a function: (buyer) => boolean'
    );
  });

  it('a refused value rolls the init back: an answer set before it is undone', () => {
    appRegisters(() => {
      setWhoMayBuy(() => true);
      setWhoMayBuy('everyone' as unknown as WhoMayBuy);
    });

    expect(refusal(sessionAs(ORG_ADMIN_ROLE))).toBeInstanceOf(ForbiddenError);
    expect(refusal(sessionAs(ORG_OWNER_ROLE))).toBeNull();
    expect(billingPlansFailed()).toBe(true);
    expect(billingBuyerSlot().answer).toBeNull();
  });
});

// ─── t-1234: who is told of top-ups ──────────────────────────────────────────

describe('buyersToTell (t-1234)', () => {
  const OWNER = { userId: 'owner_1', orgRole: ORG_OWNER_ROLE };
  const ADMIN = { userId: 'admin_1', orgRole: ORG_ADMIN_ROLE };
  const MEMBER = { userId: 'member_1', orgRole: DEFAULT_ORG_ROLE };
  const ALL = [MEMBER, OWNER, ADMIN];

  beforeEach(() => {
    // Nothing registered unless the test says so: an earlier test's init is not carried over.
    vi.mocked(initAppBilling).mockImplementation(() => {});
  });

  it('with nothing registered, is the OWNERs alone, and asks nothing', () => {
    expect(buyersToTell(ORG, ALL)).toEqual(['owner_1']);
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('under an answer that admits ADMINs, adds them, in the order given', () => {
    appRegisters(() => setWhoMayBuy(admitsAdmins));
    expect(buyersToTell(ORG, ALL)).toEqual(['owner_1', 'admin_1']);
  });

  it('asks the answer with who they are, the org and their role, and no session', () => {
    const asked: BillingBuyer[] = [];
    appRegisters(() =>
      setWhoMayBuy((buyer) => {
        asked.push(buyer);
        return false;
      })
    );
    buyersToTell(ORG, ALL);
    expect(asked).toEqual([
      { userId: 'member_1', orgId: ORG, orgRole: DEFAULT_ORG_ROLE },
      { userId: 'admin_1', orgId: ORG, orgRole: ORG_ADMIN_ROLE },
    ]);
    expect(Object.isFrozen(asked[0])).toBe(true);
  });

  it('keeps the OWNERs under an answer narrower than OWNER', () => {
    appRegisters(() => setWhoMayBuy(() => false));
    expect(buyersToTell(ORG, ALL)).toEqual(['owner_1']);
  });

  it('leaves out a member whose answer throws, keeps the OWNERs, and logs once', () => {
    appRegisters(() =>
      setWhoMayBuy(() => {
        throw new Error('the app’s rule broke');
      })
    );
    const second = { userId: 'admin_2', orgRole: ORG_ADMIN_ROLE };
    expect(buyersToTell(ORG, [...ALL, second])).toEqual(['owner_1']);
    expect(mockLog.error).toHaveBeenCalledTimes(1);
    expect(mockLog.error).toHaveBeenCalledWith(
      'billing: the app’s answer to who may buy failed for members; they are not told, the owners are',
      {
        orgId: ORG,
        members: 3,
        userIds: ['member_1', 'admin_1', 'admin_2'],
        problem: 'threw: the app’s rule broke',
      }
    );
  });

  it.each<[string, unknown, string]>([
    ['a promise', Promise.resolve(true), 'returned a promise (the answer must be synchronous)'],
    ['a string', 'yes', 'returned string'],
    ['undefined', undefined, 'returned undefined'],
  ])(
    'leaves out a member whose answer returns %s, keeping the OWNERs',
    (_label, given, problem) => {
      // Deliberately unchecked: an answer written in JavaScript can return anything.
      appRegisters(() => setWhoMayBuy((() => given) as unknown as WhoMayBuy));
      expect(buyersToTell(ORG, ALL)).toEqual(['owner_1']);
      expect(mockLog.error).toHaveBeenCalledTimes(1);
      expect(mockLog.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ members: 2, problem })
      );
    }
  );

  it('after a billing init that failed, is the OWNERs alone', () => {
    appRegisters(() => {
      setWhoMayBuy(() => true);
      throw new Error('the app’s init broke after setting an answer');
    });
    expect(buyersToTell(ORG, ALL)).toEqual(['owner_1']);
    expect(billingPlansFailed()).toBe(true);
  });
});
