/**
 * Unit Tests: GET /api/v1/admin/orgs/[id]/balance (§144 t-1216)
 *
 * Real `withAdminAuth`, `balanceErrorResponse`, `toWire` and the page query
 * schema; `staffBalanceView` is mocked but `BalanceError` stays real.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

const mockResolveApiKey = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  resolveApiKey: mockResolveApiKey,
}));

const mockPrisma = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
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

const mockStaffView = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/staff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/staff')>()),
  staffBalanceView: mockStaffView,
}));

import { GET } from '@/app/api/v1/admin/orgs/[id]/balance/route';
import { BalanceError } from '@/lib/billing/balance/debit';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return { ...base, session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

const get = (id = OTHER, query = '') =>
  GET(
    new Request(
      `http://localhost/api/v1/admin/orgs/${id}/balance${query}`
    ) as unknown as NextRequest,
    {
      params: Promise.resolve({ id }),
    }
  );

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; details?: { reason?: string } };
  };
}

const VIEW = {
  account: {
    currency: 'gbp',
    balanceMicros: 9_007_199_254_740_993n,
    chargedThrough: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  },
  lots: [{ id: 'lot1', amountMicros: 5n, remainingMicros: 4n, moneyValueMinor: 1200n }],
  entries: [{ id: 'e1', amountMicros: -1n, markupBps: 1500 }],
  nextCursor: 'e1',
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  mockEnv.TENANCY_MODE = 'multi';
  mockResolveApiKey.mockResolvedValue(null);
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockAiCharging.mockReturnValue({ way: 'prepaid_money' });
  mockPrisma.org.findUnique.mockResolvedValue({ id: OTHER });
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockStaffView.mockResolvedValue(VIEW);
});

describe('GET /api/v1/admin/orgs/[id]/balance', () => {
  it('answers the view with every bigint a string, the org id, and mayChange true from the install org', async () => {
    const res = await get();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toEqual({
      orgId: OTHER,
      account: {
        currency: 'gbp',
        balanceMicros: '9007199254740993',
        chargedThrough: '2026-12-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      lots: [{ id: 'lot1', amountMicros: '5', remainingMicros: '4', moneyValueMinor: '1200' }],
      entries: [{ id: 'e1', amountMicros: '-1', markupBps: 1500 }],
      nextCursor: 'e1',
      mayChange: true,
    });
  });

  it('defaults the page to 50 entries with no cursor', async () => {
    await get();

    expect(mockStaffView).toHaveBeenCalledWith(OTHER, { limit: 50 });
  });

  it('passes the limit and cursor from the query', async () => {
    await get(OTHER, '?limit=10&cursor=en7');

    expect(mockStaffView).toHaveBeenCalledWith(OTHER, { limit: 10, cursor: 'en7' });
  });

  it('says mayChange false to a platform admin switched into a customer org, but still shows the view', async () => {
    registerForkAdmittingOrgOwners();
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    const res = await get();

    expect(res.status).toBe(200);
    expect((await json(res)).data?.mayChange).toBe(false);
  });

  it.each([
    ['a limit of 0', '?limit=0'],
    ['a limit over 200', '?limit=201'],
    ['a limit that is not a number', '?limit=many'],
    ['an empty cursor', '?cursor='],
  ])('refuses %s with 400 before reading', async (_name, query) => {
    const res = await get(OTHER, query);

    expect(res.status).toBe(400);
    expect(mockStaffView).not.toHaveBeenCalled();
  });

  it('refuses an org id that is not a cuid', async () => {
    expect((await get('nope!')).status).toBe(400);
    expect(mockStaffView).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await get();

    expect([401, 403]).toContain(res.status);
    expect(mockStaffView).not.toHaveBeenCalled();
  });

  it('answers 409 ai_charging_off when the app chose no way to charge', async () => {
    mockAiCharging.mockReturnValue(null);
    mockStaffView.mockRejectedValue(new BalanceError('NOT_PREPAID', 'AI charging is off'));

    const res = await get();

    expect(res.status).toBe(409);
    expect((await json(res)).error?.details).toEqual({ reason: 'ai_charging_off' });
  });

  it('answers the view under postpaid (t-1219) instead of refusing it as not_prepaid', async () => {
    mockAiCharging.mockReturnValue({ way: 'postpaid' });
    mockStaffView.mockResolvedValue({ ...VIEW, way: 'postpaid', lots: [] });

    const res = await get();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ way: 'postpaid', lots: [], orgId: OTHER });
  });

  it.each([
    ['ai_use', ['USAGE', 'ACTIVITY', 'ACTIVITY_REVERSED']],
    ['purchases', ['PURCHASE', 'OFFLINE_PURCHASE', 'ALLOWANCE', 'SHORTFALL_SETTLED']],
    ['grants_adjustments', ['GRANT', 'ADJUSTMENT']],
    ['expiry', ['EXPIRY']],
    ['refunds_disputes', ['REFUND', 'DISPUTE']],
  ])('maps group=%s to the entry kinds it lists', async (group, kinds) => {
    await get(OTHER, `?group=${group}`);

    expect(mockStaffView).toHaveBeenCalledWith(OTHER, { limit: 50, kinds });
  });

  it('combines group with the limit and cursor', async () => {
    await get(OTHER, '?group=expiry&limit=5&cursor=en3');

    expect(mockStaffView).toHaveBeenCalledWith(OTHER, {
      limit: 5,
      cursor: 'en3',
      kinds: ['EXPIRY'],
    });
  });

  it('lists every kind when no group is asked for', async () => {
    await get();

    expect(mockStaffView.mock.calls[0][1]).not.toHaveProperty('kinds');
  });

  it.each([['nonsense'], ['USAGE'], ['']])(
    'refuses group=%s with 400 before reading',
    async (g) => {
      const res = await get(OTHER, `?group=${g}`);

      expect(res.status).toBe(400);
      expect(mockStaffView).not.toHaveBeenCalled();
    }
  );

  it('answers 404 for ORG_NOT_FOUND', async () => {
    mockStaffView.mockRejectedValue(new BalanceError('ORG_NOT_FOUND', 'Organisation not found'));

    const res = await get();

    expect(res.status).toBe(404);
    expect((await json(res)).error?.code).toBe('NOT_FOUND');
  });

  it('lets any other failure through to the error handler', async () => {
    mockStaffView.mockRejectedValue(new Error('database down'));

    expect((await get()).status).toBe(500);
  });
});
