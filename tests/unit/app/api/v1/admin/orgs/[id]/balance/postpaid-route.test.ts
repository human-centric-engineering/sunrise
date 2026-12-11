/**
 * Unit Tests: GET /api/v1/admin/orgs/[id]/balance over the REAL staff read
 * (§144 t-1219)
 *
 * Real `withAdminAuth`, `staffBalanceView`, `balanceErrorResponse`, `toWire`
 * and the group query; Prisma delegates, the charging choice and the price
 * list are mocked. Pins what the route-level test (which mocks the view)
 * cannot: under postpaid the account and entries are answered with no lots,
 * `group=` reaches the database as a kind filter, and a cost row's dollars
 * come through to staff.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  resolveApiKey: vi.fn(async () => null),
}));

const mockPrisma = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  orgBillingAccount: { findUnique: vi.fn() },
  billingLot: { findMany: vi.fn() },
  billingLedgerEntry: { findMany: vi.fn() },
  aiCostLog: { findMany: vi.fn() },
  failedAiCharge: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/plans')>()),
  aiCharging: mockAiCharging,
}));

vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  runAsOrg: (_orgId: string, fn: () => unknown) => fn(),
}));

const mockResolveOrgPricing = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  resolveOrgPricing: mockResolveOrgPricing,
}));
vi.mock('@/lib/billing/balance/packs', () => ({ orgCurrency: vi.fn(async () => 'gbp') }));

import { GET } from '@/app/api/v1/admin/orgs/[id]/balance/route';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';

const OTHER = 'cmorg000000000000000other';

function charging(way: 'postpaid' | 'prepaid_money') {
  return {
    way,
    unit: null,
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 500n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
  };
}

const get = (query = '') =>
  GET(
    new Request(
      `http://localhost/api/v1/admin/orgs/${OTHER}/balance${query}`
    ) as unknown as NextRequest,
    { params: Promise.resolve({ id: OTHER }) }
  );

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: Record<string, unknown> & { entries: Record<string, unknown>[] };
    error?: { code: string; details?: { reason?: string } };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  mockEnv.TENANCY_MODE = 'multi';
  const base = createMockAuthSession();
  mockGetSession.mockResolvedValue({
    ...base,
    session: { ...base.session, activeOrgId: INSTALL_ORG_ID },
    user: { ...base.user, role: 'ADMIN' },
  });
  mockPrisma.org.findUnique.mockResolvedValue({ id: OTHER });
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
    currency: 'gbp',
    balanceMicros: 0n,
    chargedThrough: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  mockPrisma.billingLot.findMany.mockResolvedValue([]);
  mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([]);
  mockPrisma.aiCostLog.findMany.mockResolvedValue([]);
  mockResolveOrgPricing.mockResolvedValue(null);
  mockAiCharging.mockReturnValue(charging('postpaid'));
});

describe('under postpaid', () => {
  it('answers the account and the entries, with no lots, instead of 409 not_prepaid', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
      { id: 'u1', kind: 'USAGE', amountMicros: -30n, costLogId: 'c1', markupBps: 1500 },
    ]);
    mockPrisma.aiCostLog.findMany.mockResolvedValue([{ id: 'c1', totalCostUsd: 0.0123456 }]);

    const res = await get();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ orgId: OTHER, way: 'postpaid', unit: null, lots: [] });
    expect(body.data?.account).toMatchObject({ currency: 'gbp', balanceMicros: '0' });
    // Staff see what each call cost, to six places, and how it was priced.
    expect(body.data?.entries).toEqual([
      {
        id: 'u1',
        kind: 'USAGE',
        amountMicros: '-30',
        costLogId: 'c1',
        markupBps: 1500,
        costUsd: '0.012346',
      },
    ]);
    expect(mockPrisma.billingLot.findMany).not.toHaveBeenCalled();
  });
});

describe('group=', () => {
  it('reaches the database as the kinds of that group, on top of the org', async () => {
    mockAiCharging.mockReturnValue(charging('prepaid_money'));

    await get('?group=refunds_disputes');

    expect(mockPrisma.billingLedgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: OTHER, kind: { in: ['REFUND', 'DISPUTE'] } } })
    );
  });

  it('lists every kind with no group', async () => {
    mockAiCharging.mockReturnValue(charging('prepaid_money'));

    await get();

    expect(mockPrisma.billingLedgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: OTHER } })
    );
  });

  it('refuses an unknown group with 400 and reads no entries', async () => {
    const res = await get('?group=everything');

    expect(res.status).toBe(400);
    expect(mockPrisma.billingLedgerEntry.findMany).not.toHaveBeenCalled();
  });
});

describe('with AI charging off', () => {
  it('still answers 409 ai_charging_off', async () => {
    mockAiCharging.mockReturnValue(null);

    const res = await get();

    expect(res.status).toBe(409);
    expect((await json(res)).error?.details).toEqual({ reason: 'ai_charging_off' });
  });
});
