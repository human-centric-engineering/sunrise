/**
 * Unit Tests: GET /api/v1/orgs/[id]/billing/balance (§144 t-1216)
 *
 * Runs the REAL `withAuth`, the REAL default policy (asked about the
 * resource kind `org.billing`), the REAL `orgBalanceView()`,
 * `balanceErrorResponse()` and `toWire()`. Prisma is mocked at the
 * delegates, and the app's charging choice is faked.
 *
 * Pins who reads it (the org's OWNER and ADMIN acting in it, and a platform
 * admin; not a MEMBER, not another org's owner), and that the answer never
 * carries cost, markup, tier, rule, price book version or `microsPerUsd`
 * (owner ruling, 2026-12-06), even when the rows read hold them.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import type { NextRequest } from 'next/server';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const envOverrides = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, key) =>
        typeof key === 'string' && key in envOverrides
          ? envOverrides[key]
          : (Reflect.get(target, key) as unknown),
    }),
  };
});

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

interface MockDb {
  org: { findUnique: Mock };
  orgMembership: { findUnique: Mock };
  aiApiKey: { findFirst: Mock; update: Mock };
  orgSupportGrant: { findFirst: Mock };
  orgBillingAccount: { findUnique: Mock };
  billingLot: { findMany: Mock; aggregate: Mock };
  billingLedgerEntry: { findMany: Mock };
}
const mockDb = vi.hoisted((): MockDb => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  orgSupportGrant: { findFirst: vi.fn() },
  orgBillingAccount: { findUnique: vi.fn() },
  billingLot: { findMany: vi.fn(), aggregate: vi.fn() },
  billingLedgerEntry: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockDb }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', () => ({ aiCharging: mockAiCharging }));

vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  runAsOrg: (_orgId: string, fn: () => unknown) => fn(),
}));

import { GET } from '@/app/api/v1/orgs/[id]/billing/balance/route';
import type { AiCharging } from '@/lib/billing/ai-charging';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';

function charging(overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 500n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...overrides,
  };
}

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null) {
  const base = createMockAuthSession();
  return { session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

function actingAs(orgRole: string, orgId = ORG): void {
  mockGetSession.mockResolvedValue(session('USER', orgId));
  mockDb.orgMembership.findUnique.mockResolvedValue({ role: orgRole, org: { status: 'ACTIVE' } });
}

function read(orgId = ORG, query = '') {
  const request = new Request(
    `http://localhost/api/v1/orgs/${orgId}/billing/balance${query}`
  ) as unknown as NextRequest;
  return GET(request, { params: Promise.resolve({ id: orgId }) });
}

interface Answer {
  success: boolean;
  data?: {
    way: string;
    unit: unknown;
    currency: string | null;
    balanceMicros: string;
    reserveMicros: string;
    lots: Record<string, unknown>[];
    entries: Record<string, unknown>[];
    nextCursor: string | null;
    mayChange?: boolean;
  };
  error?: { code: string; details?: { reason?: string } };
}
async function json(res: Response) {
  return JSON.parse(await res.text()) as Answer;
}

const FORBIDDEN = [
  'markupBps',
  'tierKey',
  'ruleKey',
  'priceBookVersionId',
  'totalCostUsd',
  'microsPerUsd',
  'costLogId',
];

/** A ledger row as the database could return it: pricing included. */
function entryRow(id: string, kind = 'ACTIVITY') {
  return {
    id,
    kind,
    amountMicros: -30n,
    balanceAfterMicros: 9_007_199_254_740_993n,
    activityKey: 'chat',
    operation: 'chat_turn',
    reason: 'Support chat',
    occurredAt: new Date('2026-12-05T10:00:00.000Z'),
    markupBps: 1500,
    tierKey: 'premium',
    ruleKey: 'cost_plus_markup',
    priceBookVersionId: 'ver1',
    totalCostUsd: 0.01,
    microsPerUsd: 1_000_000n,
    costLogId: 'cost1',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.billingLot.aggregate.mockResolvedValue({ _sum: { remainingMicros: null } });
  __resetAuthorizationPolicyForTests();
  for (const key of Object.keys(envOverrides)) delete envOverrides[key];
  envOverrides.TENANCY_MODE = 'multi';

  mockDb.aiApiKey.findFirst.mockResolvedValue(null);
  mockDb.orgSupportGrant.findFirst.mockResolvedValue(null);
  mockDb.org.findUnique.mockImplementation(async (args: { where: { id: string } }) => ({
    id: args.where.id,
    status: 'ACTIVE',
    name: 'Acme',
  }));
  mockAiCharging.mockReturnValue(charging());
  mockDb.orgBillingAccount.findUnique.mockResolvedValue({
    currency: null,
    balanceMicros: 9_007_199_254_740_993n,
  });
  mockDb.billingLot.findMany.mockResolvedValue([
    {
      id: 'lot1',
      kind: 'GRANT',
      amountMicros: 100n,
      remainingMicros: 40n,
      expiresAt: null,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    },
  ]);
  mockDb.billingLedgerEntry.findMany.mockResolvedValue([entryRow('e1'), entryRow('e2', 'GRANT')]);
});

describe.each([
  ['OWNER', ORG_OWNER_ROLE],
  ['ADMIN', ORG_ADMIN_ROLE],
])('the org’s %s', (_name, role) => {
  it('reads the balance with amounts as decimal strings, the unit, the reserve and the entries', async () => {
    actingAs(role);

    const res = await read();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currency: null,
      balanceMicros: '9007199254740993',
      reserveMicros: '500',
      nextCursor: null,
    });
    expect(body.data?.lots).toEqual([
      {
        id: 'lot1',
        kind: 'GRANT',
        amountMicros: '100',
        remainingMicros: '40',
        expiresAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    expect(body.data?.entries).toEqual([
      {
        id: 'e1',
        kind: 'ACTIVITY',
        amountMicros: '-30',
        balanceAfterMicros: '9007199254740993',
        label: 'chat',
        reason: 'Support chat',
        source: null,
        occurredAt: '2026-12-05T10:00:00.000Z',
      },
      {
        id: 'e2',
        kind: 'GRANT',
        amountMicros: '-30',
        balanceAfterMicros: '9007199254740993',
        label: 'chat',
        // A grant's reason is the org's to read unless the app turns that off (t-1219).
        reason: 'Support chat',
        source: null,
        occurredAt: '2026-12-05T10:00:00.000Z',
      },
    ]);
  });

  it('is answered with no cost, markup, tier, rule, price book or conversion anywhere in the text', async () => {
    actingAs(role);

    const text = await (await read()).text();

    for (const key of FORBIDDEN) expect(text).not.toContain(key);
  });
});

describe('paging', () => {
  it('defaults to 50 entries, newest first, scoped to the org', async () => {
    actingAs(ORG_OWNER_ROLE);

    await read();

    expect(mockDb.billingLedgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: ORG }, take: 51 })
    );
  });

  it('takes limit and cursor from the query and answers nextCursor when there is more', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockDb.billingLedgerEntry.findMany.mockResolvedValue([entryRow('e1'), entryRow('e2')]);

    const body = await json(await read(ORG, '?limit=1&cursor=e0'));

    expect(mockDb.billingLedgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2, cursor: { id: 'e0' }, skip: 1 })
    );
    expect(body.data?.entries.map((e) => e.id)).toEqual(['e1']);
    expect(body.data?.nextCursor).toBe('e1');
  });

  it('refuses a limit of 0 with 400 before reading entries', async () => {
    actingAs(ORG_OWNER_ROLE);

    const res = await read(ORG, '?limit=0');

    expect(res.status).toBe(400);
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });
});

describe('who may read', () => {
  it('lets a platform admin acting in the install org read another org’s balance', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
    mockDb.orgMembership.findUnique.mockResolvedValue({
      role: ORG_OWNER_ROLE,
      org: { status: 'ACTIVE' },
    });

    const res = await read();

    expect(res.status).toBe(200);
  });

  it('refuses a MEMBER before anything is read', async () => {
    actingAs(DEFAULT_ORG_ROLE);

    const res = await read();

    expect([401, 403]).toContain(res.status);
    expect(mockDb.orgBillingAccount.findUnique).not.toHaveBeenCalled();
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });

  it('refuses the OWNER of another org, acting in it', async () => {
    actingAs(ORG_OWNER_ROLE, ELSEWHERE);

    const res = await read();

    expect([401, 403, 404]).toContain(res.status);
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });

  it('refuses a caller with no session', async () => {
    mockGetSession.mockResolvedValue(null);

    const res = await read();

    expect(res.status).toBe(401);
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });
});

describe('refusals', () => {
  it('answers 409 ai_charging_off when the app chose no way to charge', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockAiCharging.mockReturnValue(null);

    const res = await read();
    const body = await json(res);

    expect(res.status).toBe(409);
    expect(body.error?.details).toEqual({ reason: 'ai_charging_off' });
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });

  it('answers 409 not_prepaid under postpaid', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockAiCharging.mockReturnValue(charging({ way: 'postpaid', unit: null }));

    const res = await read();

    expect(res.status).toBe(409);
    expect((await json(res)).error?.details).toEqual({ reason: 'not_prepaid' });
  });

  it('refuses an org that does not exist at the guard, without revealing it, and reads nothing', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockDb.org.findUnique.mockResolvedValue(null);

    const res = await read();

    expect([403, 404]).toContain(res.status);
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });

  it('answers 404 when the org vanishes between the guard and the read', async () => {
    actingAs(ORG_OWNER_ROLE);
    let reads = 0;
    mockDb.org.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      ++reads === 1 ? { id: args.where.id, status: 'ACTIVE', name: 'Acme' } : null
    );

    const res = await read();

    expect(res.status).toBe(404);
    expect((await json(res)).error?.code).toBe('NOT_FOUND');
    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });

  it('lets any other failure through to the error handler', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockDb.billingLot.findMany.mockRejectedValue(new Error('database down'));

    const res = await read();

    expect(res.status).toBe(500);
  });
});

describe('mayChange: whether this viewer may buy packs and set top-up (t-1219)', () => {
  it('is true for the OWNER acting in the org', async () => {
    actingAs(ORG_OWNER_ROLE);

    const body = await json(await read());

    expect(body.data?.mayChange).toBe(true);
  });

  it('is false for an ADMIN of the org, who still reads the balance', async () => {
    actingAs(ORG_ADMIN_ROLE);

    const res = await read();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data?.mayChange).toBe(false);
    expect(body.data?.balanceMicros).toBe('9007199254740993');
  });

  it('is false for a platform admin acting in the install org, who reads another org’s balance', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
    mockDb.orgMembership.findUnique.mockResolvedValue({
      role: ORG_OWNER_ROLE,
      org: { status: 'ACTIVE' },
    });

    const res = await read();

    expect(res.status).toBe(200);
    expect((await json(res)).data?.mayChange).toBe(false);
  });
});

describe('the additions to the answer (t-1219)', () => {
  it('says whether new work is refused, when low starts, and which sections the page shows', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockAiCharging.mockReturnValue(
      charging({
        reserveMicros: 9_007_199_254_740_999n,
        display: {
          showWorth: true,
          showGrantReason: true,
          lowBalanceMicros: 18_000_000_000_000_000n,
          sections: ['balance', 'activity'],
        },
      })
    );

    const data = (await json(await read())).data as Record<string, unknown>;

    // The balance (…993) is under the reserve (…999): refused, and under low.
    expect(data.belowReserve).toBe(true);
    expect(data.lowBalanceMicros).toBe('18000000000000000');
    expect(data.sections).toEqual(['balance', 'activity']);
  });

  it('answers a low level of null as null: never told', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockAiCharging.mockReturnValue(
      charging({
        display: {
          showWorth: true,
          showGrantReason: true,
          lowBalanceMicros: null,
          sections: ['balance', 'packs', 'topUp', 'activity'],
        },
      })
    );

    const data = (await json(await read())).data as Record<string, unknown>;

    expect(data.lowBalanceMicros).toBeNull();
  });

  it('leaves worth out of the text altogether when the app turns it off', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockAiCharging.mockReturnValue(
      charging({
        display: {
          showWorth: false,
          showGrantReason: true,
          lowBalanceMicros: null,
          sections: ['balance', 'packs', 'topUp', 'activity'],
        },
      })
    );

    const text = await (await read()).text();

    expect(text).not.toContain('worth');
  });

  it('shows a grant’s reason, and hides it when the app turns that off', async () => {
    actingAs(ORG_OWNER_ROLE);
    const reasonOf = async () =>
      ((await json(await read())).data?.entries ?? []).find((e) => e.kind === 'GRANT')?.reason;

    expect(await reasonOf()).toBe('Support chat');

    mockAiCharging.mockReturnValue(
      charging({
        display: {
          showWorth: true,
          showGrantReason: false,
          lowBalanceMicros: null,
          sections: ['balance', 'packs', 'topUp', 'activity'],
        },
      })
    );
    expect(await reasonOf()).toBeNull();
  });
});
