/**
 * Unit Tests: GET /api/v1/orgs/[id]/billing/ai-use (§144 t-1219)
 *
 * Runs the REAL `withAuth`, the REAL default policy (resource kind
 * `org.billing`), the REAL `orgPeriodChargesView()`, the real query schema
 * and `toWire()`. Prisma, the app's charging choice, the subscription read
 * and the period's sum are mocked. Pins who reads it, the answer on the wire
 * (every amount a decimal string), the limit, the refusals, and that no
 * cost, markup, tier or conversion is in it even when the rows hold them.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import type { NextRequest } from 'next/server';

import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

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
  $queryRaw: Mock;
}
const mockDb = vi.hoisted((): MockDb => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  orgSupportGrant: { findFirst: vi.fn() },
  $queryRaw: vi.fn(),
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

const mockLoadSubscription = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/subscriptions', () => ({ loadOrgSubscription: mockLoadSubscription }));

const mockChargeWithin = vi.hoisted(() => vi.fn());
const mockPostpaidCurrency = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/postpaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/postpaid')>()),
  aiChargeMicrosWithin: mockChargeWithin,
  postpaidCurrency: mockPostpaidCurrency,
}));

vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  runAsOrg: (_orgId: string, fn: () => unknown) => fn(),
}));

import { Prisma } from '@prisma/client';

import { GET } from '@/app/api/v1/orgs/[id]/billing/ai-use/route';
import type { AiCharging } from '@/lib/billing/ai-charging';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';

function charging(overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'postpaid',
    unit: null,
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...overrides,
  };
}

function actingAs(orgRole: string, orgId = ORG): void {
  const base = createMockAuthSession();
  mockGetSession.mockResolvedValue({
    session: { ...base.session, activeOrgId: orgId },
    user: { ...base.user, role: 'USER' },
  });
  mockDb.orgMembership.findUnique.mockResolvedValue({ role: orgRole, org: { status: 'ACTIVE' } });
}

function read(query = '', orgId = ORG) {
  const request = new Request(
    `http://localhost/api/v1/orgs/${orgId}/billing/ai-use${query}`
  ) as unknown as NextRequest;
  return GET(request, { params: Promise.resolve({ id: orgId }) });
}

interface Answer {
  success: boolean;
  data?: {
    way: string;
    currency: string;
    period: { from: string; to: string; fromSubscription: boolean };
    chargedMicros: string;
    chargedMinor: string;
    charges: Record<string, unknown>[];
    more: boolean;
  };
  error?: { code: string; details?: { reason?: string } };
}
/** The rows query as Prisma flattens it. */
function flattened(call: number) {
  const [strings, ...values] = mockDb.$queryRaw.mock.calls[call] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  return Prisma.sql(strings, ...values);
}
const sqlOf = (call: number) => flattened(call).sql;
const takeOf = (call: number) => flattened(call).values.at(-1);

async function json(res: Response) {
  return JSON.parse(await res.text()) as Answer;
}

/** A USAGE row as the raw query returns it (the amount a decimal string), with pricing columns it never selects. */
function usage(id: string, amountMicros: bigint) {
  return {
    id,
    kind: 'USAGE',
    amountMicros: amountMicros.toString(),
    activityKey: 'chat',
    operation: 'chat_turn',
    occurredAt: new Date('2026-12-05T10:00:00.000Z'),
    markupBps: 4321,
    tierKey: 'premium-tier',
    ruleKey: 'cost_plus_markup',
    costLogId: 'cost-row-9',
    totalCostUsd: 0.0123456,
    microsPerUsd: 777_777n,
    priceBookVersionId: 'ver-secret',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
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
  mockLoadSubscription.mockResolvedValue({
    planKey: 'pro',
    periodStart: new Date('2099-01-01T00:00:00.000Z'),
    periodEnd: new Date('2099-02-01T00:00:00.000Z'),
  });
  mockPostpaidCurrency.mockResolvedValue('gbp');
  mockChargeWithin.mockResolvedValue(18_734_480n);
  mockDb.$queryRaw.mockResolvedValue([usage('u2', -30n), usage('u1', -9_007_199_254_740_993n)]);
  actingAs(ORG_OWNER_ROLE);
});

describe.each([
  ['OWNER', ORG_OWNER_ROLE],
  ['ADMIN', ORG_ADMIN_ROLE],
])('the org’s %s', (_name, role) => {
  it('reads the period’s charges with every amount a decimal string, newest first, with the running total', async () => {
    actingAs(role);

    const res = await read();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toEqual({
      way: 'postpaid',
      currency: 'gbp',
      period: {
        from: '2099-01-01T00:00:00.000Z',
        to: '2099-02-01T00:00:00.000Z',
        fromSubscription: true,
      },
      chargedMicros: '18734480',
      chargedMinor: '1873',
      charges: [
        {
          id: 'u2',
          label: 'chat',
          chargeMicros: '30',
          periodSoFarMicros: '18734480',
          occurredAt: '2026-12-05T10:00:00.000Z',
        },
        {
          id: 'u1',
          label: 'chat',
          chargeMicros: '9007199254740993',
          periodSoFarMicros: '18734450',
          occurredAt: '2026-12-05T10:00:00.000Z',
        },
      ],
      more: false,
    });
  });

  it('carries no cost, markup, tier, rule, price book or conversion anywhere in the text', async () => {
    actingAs(role);

    const text = await (await read()).text();

    for (const needle of [
      'markupBps',
      'tierKey',
      'ruleKey',
      'costLogId',
      'totalCostUsd',
      'microsPerUsd',
      'priceBookVersionId',
      '4321',
      '777777',
      'premium-tier',
      'cost-row-9',
      'ver-secret',
    ]) {
      expect(text).not.toContain(needle);
    }
  });
});

describe('the limit', () => {
  it('defaults to 20 charges, asking for one more to know whether there are more', async () => {
    await read();

    expect(takeOf(0)).toBe(21);
    expect(sqlOf(0)).toContain('billing_usage_report');
  });

  it('takes the limit from the query, up to 100', async () => {
    await read('?limit=100');
    await read('?limit=1');

    const takes = [takeOf(0), takeOf(1)];
    expect(takes).toEqual([101, 2]);
  });

  it('answers more: true and keeps the page to the limit when there are more charges', async () => {
    const body = await json(await read('?limit=1'));

    expect(body.data?.charges.map((c) => c.id)).toEqual(['u2']);
    expect(body.data?.more).toBe(true);
  });

  it.each([['0'], ['101'], ['-1'], ['many'], ['1.5']])(
    'refuses limit=%s with 400 before reading',
    async (limit) => {
      const res = await read(`?limit=${limit}`);

      expect(res.status).toBe(400);
      expect(mockDb.$queryRaw).not.toHaveBeenCalled();
    }
  );
});

describe('who may read', () => {
  it('refuses a MEMBER before anything is read', async () => {
    actingAs(DEFAULT_ORG_ROLE);

    const res = await read();

    expect([401, 403]).toContain(res.status);
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });

  it('refuses the OWNER of another org, acting in it', async () => {
    actingAs(ORG_OWNER_ROLE, ELSEWHERE);

    const res = await read();

    expect([401, 403, 404]).toContain(res.status);
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });

  it('refuses a caller with no session', async () => {
    mockGetSession.mockResolvedValue(null);

    const res = await read();

    expect(res.status).toBe(401);
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('refusals', () => {
  it('answers 404 when the org vanishes between the guard and the read, reading nothing', async () => {
    let reads = 0;
    mockDb.org.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      ++reads === 1 ? { id: args.where.id, status: 'ACTIVE', name: 'Acme' } : null
    );

    const res = await read();

    expect(res.status).toBe(404);
    expect((await json(res)).error?.code).toBe('NOT_FOUND');
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });

  it('answers 409 ai_charging_off when the app chose no way to charge', async () => {
    mockAiCharging.mockReturnValue(null);

    const res = await read();

    expect(res.status).toBe(409);
    expect((await json(res)).error?.details).toEqual({ reason: 'ai_charging_off' });
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(['prepaid_unit', 'prepaid_money'] as const)(
    'answers 409 not_postpaid under %s',
    async (way) => {
      mockAiCharging.mockReturnValue(charging({ way }));

      const res = await read();

      expect(res.status).toBe(409);
      expect((await json(res)).error?.details).toEqual({ reason: 'not_postpaid' });
    }
  );
});
