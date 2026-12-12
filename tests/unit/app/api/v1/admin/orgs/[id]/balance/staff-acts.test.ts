/**
 * Unit Tests: POST /api/v1/admin/orgs/[id]/balance/{grants,adjustments,offline-purchases,
 * refund-failures,waiting-charges,waiting-charges/retry} and
 * lib/billing/balance/staff-route.ts (§144 t-1216; the failed-refund
 * resolution, t-1232; writing off waiting AI charges, t-1233; trying them
 * again, t-1237)
 *
 * Real `withAdminAuth`, `staffBalanceRoute`, `balanceErrorResponse`,
 * `toWire` and the request schemas; the three `lib/billing/balance/staff`
 * acts are mocked but `BalanceError` stays real. Pins: platform admin only;
 * refused outside the install org before the body is read; what is audited;
 * bigints as decimal strings; bad bodies; each refusal's answer.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { SHARED_SETTINGS_REFUSAL_CODE } from '@/lib/tenancy/shared-settings';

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

const mockLogAdminAction = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: mockLogAdminAction,
}));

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

const mockActs = vi.hoisted(() => ({
  grantBalance: vi.fn(),
  adjustBalance: vi.fn(),
  recordOfflinePurchase: vi.fn(),
  settleRefundFailure: vi.fn(),
  writeOffWaitingCharges: vi.fn(),
  retryWaitingCharges: vi.fn(),
}));
vi.mock('@/lib/billing/balance/staff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/staff')>()),
  ...mockActs,
}));

import { POST as GRANT } from '@/app/api/v1/admin/orgs/[id]/balance/grants/route';
import { POST as ADJUST } from '@/app/api/v1/admin/orgs/[id]/balance/adjustments/route';
import { POST as OFFLINE } from '@/app/api/v1/admin/orgs/[id]/balance/offline-purchases/route';
import { POST as SETTLE } from '@/app/api/v1/admin/orgs/[id]/balance/refund-failures/route';
import { POST as WRITE_OFF } from '@/app/api/v1/admin/orgs/[id]/balance/waiting-charges/route';
import { POST as RETRY } from '@/app/api/v1/admin/orgs/[id]/balance/waiting-charges/retry/route';
import { BalanceError, type BalanceErrorCode } from '@/lib/billing/balance/debit';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';
const USER_ID = createMockAuthSession().user.id;
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();

type Handler = typeof GRANT;

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return {
    ...base,
    session: { ...base.session, activeOrgId },
    user: { ...base.user, role },
  };
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
function call(handler: Handler, path: string, body: unknown, id = OTHER) {
  return handler(
    new Request(`http://localhost/api/v1/admin/orgs/${id}/balance/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as unknown as NextRequest,
    ctx(id)
  );
}

interface Body {
  success: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message?: string;
    details?: { reason?: string; errors?: { path: string; message: string }[] };
  };
}
async function json(res: Response) {
  return JSON.parse(await res.text()) as Body;
}

const RESULT = {
  lotId: 'lot1',
  entryIds: ['e1', 'e2'],
  balanceAfterMicros: 9_007_199_254_740_993n,
};
const WIRE_RESULT = {
  lotId: 'lot1',
  entryIds: ['e1', 'e2'],
  balanceAfterMicros: '9007199254740993',
};

const GRANT_BODY = { amountMicros: '5000000', reason: 'Goodwill', expiresAt: FUTURE };
const ADJUST_BODY = { amountMicros: '-2000000', reason: 'Correction' };
const OFFLINE_BODY = {
  amountMicros: '9000000',
  moneyValueMinor: '1200',
  currency: 'gbp',
  reference: 'INV-77',
  reason: 'Bank transfer',
  expiresAt: FUTURE,
};

/** Each route: its handler, path, a good body, the act it calls, the audit action. */
const ROUTES = [
  {
    name: 'grants',
    handler: GRANT,
    path: 'grants',
    body: GRANT_BODY,
    act: mockActs.grantBalance,
    action: 'org.balance.grant',
  },
  {
    name: 'adjustments',
    handler: ADJUST,
    path: 'adjustments',
    body: ADJUST_BODY,
    act: mockActs.adjustBalance,
    action: 'org.balance.adjust',
  },
  {
    name: 'offline-purchases',
    handler: OFFLINE,
    path: 'offline-purchases',
    body: OFFLINE_BODY,
    act: mockActs.recordOfflinePurchase,
    action: 'org.balance.offline_purchase',
  },
  {
    name: 'refund-failures',
    handler: SETTLE,
    path: 'refund-failures',
    body: { paymentId: 'pay_1', refundFailureMicros: '4000000', reason: 'Paid by bank transfer' },
    act: mockActs.settleRefundFailure,
    action: 'org.balance.refund_failure_settled',
  },
  {
    name: 'waiting-charges',
    handler: WRITE_OFF,
    path: 'waiting-charges',
    body: { costLogIds: ['cost_1'], reason: 'Provider outage' },
    act: mockActs.writeOffWaitingCharges,
    action: 'org.balance.charges_written_off',
  },
  {
    name: 'waiting-charges/retry',
    handler: RETRY,
    path: 'waiting-charges/retry',
    body: { costLogIds: ['cost_1'] },
    act: mockActs.retryWaitingCharges,
    action: 'org.balance.charges_retried',
  },
];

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
  for (const act of Object.values(mockActs)) act.mockResolvedValue(RESULT);
});

describe.each(ROUTES)('POST …/balance/$name (shared behaviour)', (route) => {
  it('answers 201 with the result, every bigint a decimal string', async () => {
    const res = await call(route.handler, route.path, route.body);
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(out).toEqual({ success: true, data: WIRE_RESULT });
    expect(route.act).toHaveBeenCalledTimes(1);
    expect(route.act.mock.calls[0][0]).toBe(OTHER);
  });

  it('audits against the org, acting in it, with the result in the metadata', async () => {
    await call(route.handler, route.path, route.body);

    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: route.action,
        entityType: 'org',
        entityId: OTHER,
        actingOrgId: OTHER,
        metadata: expect.objectContaining(WIRE_RESULT),
      })
    );
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ orgId: OTHER, lotId: 'lot1', actorUserId: USER_ID })
    );
  });

  it('refuses a platform admin switched into a customer org before reading the body, with no audit row', async () => {
    registerForkAdmittingOrgOwners();
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    const res = await call(route.handler, route.path, 'not json at all');
    const out = await json(res);

    expect(res.status).toBe(403);
    expect(out.error?.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
    expect(route.act).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin and never calls the act', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await call(route.handler, route.path, route.body);

    expect([401, 403]).toContain(res.status);
    expect(route.act).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses an org id that is not a cuid before the body is read', async () => {
    const res = await call(route.handler, route.path, route.body, 'nope!');

    expect(res.status).toBe(400);
    expect(route.act).not.toHaveBeenCalled();
  });

  it('refuses a body that is not JSON with 400 and writes no audit row', async () => {
    const res = await call(route.handler, route.path, '{nope');

    expect(res.status).toBe(400);
    expect(route.act).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('answers 409 ai_charging_off when the app chose no way to charge', async () => {
    mockAiCharging.mockReturnValue(null);
    route.act.mockRejectedValue(new BalanceError('NOT_PREPAID', 'AI charging is off'));

    const res = await call(route.handler, route.path, route.body);
    const out = await json(res);

    expect(res.status).toBe(409);
    expect(out.error?.code).toBe('CONFLICT');
    expect(out.error?.details).toEqual({ reason: 'ai_charging_off' });
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('answers 409 not_prepaid under postpaid', async () => {
    mockAiCharging.mockReturnValue({ way: 'postpaid' });
    route.act.mockRejectedValue(new BalanceError('NOT_PREPAID', 'postpaid'));

    const res = await call(route.handler, route.path, route.body);

    expect(res.status).toBe(409);
    expect((await json(res)).error?.details).toEqual({ reason: 'not_prepaid' });
  });

  it('answers 404 for ORG_NOT_FOUND and writes no audit row', async () => {
    route.act.mockRejectedValue(new BalanceError('ORG_NOT_FOUND', 'Organisation not found'));

    const res = await call(route.handler, route.path, route.body);

    expect(res.status).toBe(404);
    expect((await json(res)).error?.code).toBe('NOT_FOUND');
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each<[BalanceErrorCode, number]>([
    ['INVALID', 400],
    ['NOT_FOUND', 404],
  ])('answers %s with %i', async (code, status) => {
    route.act.mockRejectedValue(new BalanceError(code, 'currency: nope'));

    const res = await call(route.handler, route.path, route.body);

    expect(res.status).toBe(status);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('lets any other failure through to the error handler, unaudited', async () => {
    route.act.mockRejectedValue(new Error('database down'));

    const res = await call(route.handler, route.path, route.body);

    expect(res.status).toBe(500);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('POST …/balance/grants', () => {
  it('passes the parsed bigint amount, trimmed reason and expiry Date to the act', async () => {
    await call(GRANT, 'grants', {
      amountMicros: '5000000',
      reason: ' Goodwill ',
      expiresAt: FUTURE,
    });

    expect(mockActs.grantBalance).toHaveBeenCalledWith(OTHER, {
      amountMicros: 5_000_000n,
      reason: 'Goodwill',
      expiresAt: new Date(FUTURE),
    });
  });

  it('audits the amount as a string and the expiry as ISO text', async () => {
    await call(GRANT, 'grants', GRANT_BODY);

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          amountMicros: '5000000',
          reason: 'Goodwill',
          expiresAt: new Date(FUTURE).toISOString(),
          ...WIRE_RESULT,
        },
      })
    );
  });

  it('audits a null expiry when none is given', async () => {
    await call(GRANT, 'grants', { amountMicros: '1', reason: 'r' });

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ expiresAt: null }) })
    );
  });

  it.each([
    ['a zero amount', { amountMicros: '0', reason: 'r' }],
    ['a fractional amount', { amountMicros: '1.5', reason: 'r' }],
    ['a negative amount', { amountMicros: '-1', reason: 'r' }],
    ['a number, not a string', { amountMicros: 5, reason: 'r' }],
    ['an amount over the maximum', { amountMicros: '1000000000000001', reason: 'r' }],
    ['no reason', { amountMicros: '1' }],
    [
      'an expiry in the past',
      { amountMicros: '1', reason: 'r', expiresAt: '2020-01-01T00:00:00Z' },
    ],
    ['an unknown field', { amountMicros: '1', reason: 'r', extra: true }],
  ])('refuses %s with 400 and calls nothing', async (_name, body) => {
    const res = await call(GRANT, 'grants', body);

    expect(res.status).toBe(400);
    expect((await json(res)).error?.code).toBe('VALIDATION_ERROR');
    expect(mockActs.grantBalance).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('POST …/balance/adjustments', () => {
  it.each([
    ['down', '-2000000', -2_000_000n],
    ['up', '2000000', 2_000_000n],
  ])('passes an adjustment %s as a signed bigint', async (_name, amountMicros, parsed) => {
    await call(ADJUST, 'adjustments', { amountMicros, reason: 'Fix' });

    expect(mockActs.adjustBalance).toHaveBeenCalledWith(OTHER, {
      amountMicros: parsed,
      reason: 'Fix',
    });
  });

  it('audits the signed amount as a string with the reason', async () => {
    await call(ADJUST, 'adjustments', ADJUST_BODY);

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { amountMicros: '-2000000', reason: 'Correction', ...WIRE_RESULT },
      })
    );
  });

  it('answers a down adjustment with no lot as lotId null', async () => {
    mockActs.adjustBalance.mockResolvedValue({
      lotId: null,
      entryIds: ['e9'],
      balanceAfterMicros: 0n,
    });

    const out = await json(await call(ADJUST, 'adjustments', ADJUST_BODY));

    expect(out.data).toEqual({ lotId: null, entryIds: ['e9'], balanceAfterMicros: '0' });
  });

  it('answers a down adjustment past the balance with 400 naming the problem', async () => {
    mockActs.adjustBalance.mockRejectedValue(
      new BalanceError('INVALID', 'An adjustment down may take at most the balance (10 micros)')
    );

    const res = await call(ADJUST, 'adjustments', ADJUST_BODY);
    const out = await json(res);

    expect(res.status).toBe(400);
    expect(out.error?.code).toBe('VALIDATION_ERROR');
    expect(out.error?.details?.errors?.[0].message).toContain('(10 micros)');
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    ['zero', { amountMicros: '0', reason: 'r' }],
    ['a fractional amount', { amountMicros: '1.5', reason: 'r' }],
    ['a number, not a string', { amountMicros: -5, reason: 'r' }],
    ['past the maximum', { amountMicros: '-1000000000000001', reason: 'r' }],
    ['no reason', { amountMicros: '5' }],
  ])('refuses %s with 400 and calls nothing', async (_name, body) => {
    const res = await call(ADJUST, 'adjustments', body);

    expect(res.status).toBe(400);
    expect(mockActs.adjustBalance).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('a pack’s failed refund resolved (t-1232)', () => {
  const CLEARED = { ...RESULT, refundFailure: { paymentId: 'pay_1', micros: 4_000_000n } };

  it('an adjustment naming the payment passes it to the act and audits it with what was cleared', async () => {
    mockActs.adjustBalance.mockResolvedValue(CLEARED);

    const res = await call(ADJUST, 'adjustments', {
      amountMicros: '4000000',
      reason: 'Refund pi_1 failed: credits given back',
      refundFailurePaymentId: 'pay_1',
      refundFailureMicros: '4000000',
    });

    expect(res.status).toBe(201);
    expect(mockActs.adjustBalance).toHaveBeenCalledWith(OTHER, {
      amountMicros: 4_000_000n,
      reason: 'Refund pi_1 failed: credits given back',
      refundFailurePaymentId: 'pay_1',
      refundFailureMicros: 4_000_000n,
    });
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.balance.adjust',
        entityId: OTHER,
        metadata: expect.objectContaining({
          amountMicros: '4000000',
          reason: 'Refund pi_1 failed: credits given back',
          refundFailurePaymentId: 'pay_1',
          refundFailureMicros: '4000000',
          refundFailure: { paymentId: 'pay_1', micros: '4000000' },
        }),
      })
    );
  });

  it('settling another way passes the payment and reason, and audits who, why and what was cleared', async () => {
    mockActs.settleRefundFailure.mockResolvedValue({
      lotId: null,
      entryIds: [],
      balanceAfterMicros: 6_000_000n,
      refundFailure: { paymentId: 'pay_1', micros: 4_000_000n },
    });

    const res = await call(SETTLE, 'refund-failures', {
      paymentId: ' pay_1 ',
      refundFailureMicros: '4000000',
      reason: ' Paid by bank transfer ',
    });
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(mockActs.settleRefundFailure).toHaveBeenCalledWith(OTHER, {
      paymentId: 'pay_1',
      refundFailureMicros: 4_000_000n,
      reason: 'Paid by bank transfer',
    });
    expect(out.data).toEqual({
      lotId: null,
      entryIds: [],
      balanceAfterMicros: '6000000',
      refundFailure: { paymentId: 'pay_1', micros: '4000000' },
    });
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.balance.refund_failure_settled',
        metadata: expect.objectContaining({
          paymentId: 'pay_1',
          reason: 'Paid by bank transfer',
        }),
      })
    );
  });

  it('answers 404 when the payment carries no mark, and audits nothing', async () => {
    mockActs.settleRefundFailure.mockRejectedValue(
      new BalanceError('NOT_FOUND', 'That payment has no failed refund to resolve')
    );

    const res = await call(SETTLE, 'refund-failures', {
      paymentId: 'pay_1',
      refundFailureMicros: '1',
      reason: 'r',
    });

    expect(res.status).toBe(404);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    ['no reason', { paymentId: 'pay_1', refundFailureMicros: '1' }],
    ['a blank reason', { paymentId: 'pay_1', refundFailureMicros: '1', reason: '   ' }],
    ['no payment', { refundFailureMicros: '1', reason: 'r' }],
    ['no mark', { paymentId: 'pay_1', reason: 'r' }],
    [
      'an unknown field',
      { paymentId: 'pay_1', refundFailureMicros: '1', reason: 'r', amountMicros: '5' },
    ],
  ])('refuses settling with %s, with 400, and calls nothing', async (_name, body) => {
    const res = await call(SETTLE, 'refund-failures', body);

    expect(res.status).toBe(400);
    expect(mockActs.settleRefundFailure).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin, calling nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await call(SETTLE, 'refund-failures', {
      paymentId: 'pay_1',
      refundFailureMicros: '1',
      reason: 'r',
    });

    expect(res.status).toBe(403);
    expect(mockActs.settleRefundFailure).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('POST …/balance/offline-purchases', () => {
  it('passes the parsed amounts, currency, reference, reason and expiry to the act', async () => {
    await call(OFFLINE, 'offline-purchases', { ...OFFLINE_BODY, reference: ' INV-77 ' });

    expect(mockActs.recordOfflinePurchase).toHaveBeenCalledWith(OTHER, {
      amountMicros: 9_000_000n,
      moneyValueMinor: 1_200n,
      currency: 'gbp',
      reference: 'INV-77',
      reason: 'Bank transfer',
      expiresAt: new Date(FUTURE),
    });
  });

  it('audits what was paid, with nulls for the reason and expiry when not given', async () => {
    const { reason: _reason, expiresAt: _expiresAt, ...bare } = OFFLINE_BODY;

    await call(OFFLINE, 'offline-purchases', bare);

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'org.balance.offline_purchase',
        metadata: {
          amountMicros: '9000000',
          moneyValueMinor: '1200',
          currency: 'gbp',
          reference: 'INV-77',
          reason: null,
          expiresAt: null,
          ...WIRE_RESULT,
        },
      })
    );
  });

  it('audits the expiry as ISO text when given', async () => {
    await call(OFFLINE, 'offline-purchases', OFFLINE_BODY);

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          expiresAt: new Date(FUTURE).toISOString(),
          reason: 'Bank transfer',
        }),
      })
    );
  });

  it('answers a currency the app does not bill in with 400 and the field named', async () => {
    mockActs.recordOfflinePurchase.mockRejectedValue(
      new BalanceError('INVALID', 'currency: the app does not bill in "jpy"')
    );

    const res = await call(OFFLINE, 'offline-purchases', { ...OFFLINE_BODY, currency: 'jpy' });
    const out = await json(res);

    expect(res.status).toBe(400);
    expect(out.error?.details?.errors).toEqual([
      { path: 'currency', message: 'the app does not bill in "jpy"' },
    ]);
  });

  it.each([
    ['a zero amount', { amountMicros: '0' }],
    ['a fractional amount', { amountMicros: '1.5' }],
    ['a negative money value', { moneyValueMinor: '-1' }],
    ['an upper-case currency', { currency: 'GBP' }],
    ['a made-up currency', { currency: 'zzz' }],
    ['no reference', { reference: undefined }],
    ['a blank reference', { reference: '  ' }],
  ])('refuses %s with 400 and calls nothing', async (_name, patch) => {
    const res = await call(OFFLINE, 'offline-purchases', { ...OFFLINE_BODY, ...patch });

    expect(res.status).toBe(400);
    expect(mockActs.recordOfflinePurchase).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('writing off waiting AI charges (t-1233)', () => {
  it('passes the cost rows and reason, and audits who, why and what was written off', async () => {
    mockActs.writeOffWaitingCharges.mockResolvedValue({
      lotId: null,
      entryIds: ['e1', 'e2'],
      balanceAfterMicros: 6_000_000n,
      writtenOff: ['cost_1', 'cost_2'],
    });

    const res = await call(WRITE_OFF, 'waiting-charges', {
      costLogIds: [' cost_1 ', 'cost_2'],
      reason: ' Provider outage ',
    });
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(mockActs.writeOffWaitingCharges).toHaveBeenCalledWith(OTHER, {
      costLogIds: ['cost_1', 'cost_2'],
      reason: 'Provider outage',
    });
    expect(out.data).toEqual({
      lotId: null,
      entryIds: ['e1', 'e2'],
      balanceAfterMicros: '6000000',
      writtenOff: ['cost_1', 'cost_2'],
    });
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.balance.charges_written_off',
        entityId: OTHER,
        metadata: expect.objectContaining({
          costLogIds: ['cost_1', 'cost_2'],
          reason: 'Provider outage',
          writtenOff: ['cost_1', 'cost_2'],
        }),
      })
    );
  });

  it('answers 400 naming the field when a charge is no longer waiting, and audits nothing', async () => {
    mockActs.writeOffWaitingCharges.mockRejectedValue(
      new BalanceError('INVALID', 'costLogIds: a charge is no longer waiting; reload it')
    );

    const res = await call(WRITE_OFF, 'waiting-charges', { costLogIds: ['c'], reason: 'r' });
    const out = await json(res);

    expect(res.status).toBe(400);
    expect(out.error?.details?.errors?.[0]?.path).toBe('costLogIds');
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    ['no reason', { costLogIds: ['c'] }],
    ['a blank reason', { costLogIds: ['c'], reason: '  ' }],
    ['no charges', { costLogIds: [], reason: 'r' }],
    ['more than 100', { costLogIds: Array.from({ length: 101 }, (_, i) => `c${i}`), reason: 'r' }],
    ['an unknown field', { costLogIds: ['c'], reason: 'r', amountMicros: '5' }],
  ])('refuses writing off with %s, with 400, and calls nothing', async (_name, body) => {
    const res = await call(WRITE_OFF, 'waiting-charges', body);

    expect(res.status).toBe(400);
    expect(mockActs.writeOffWaitingCharges).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin, calling nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await call(WRITE_OFF, 'waiting-charges', { costLogIds: ['c'], reason: 'r' });

    expect(res.status).toBe(403);
    expect(mockActs.writeOffWaitingCharges).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a platform admin acting from a customer org, calling nothing', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    const res = await call(WRITE_OFF, 'waiting-charges', { costLogIds: ['c'], reason: 'r' });

    expect(res.status).toBe(403);
    expect(mockActs.writeOffWaitingCharges).not.toHaveBeenCalled();
  });
});

describe('trying waiting AI charges again (t-1237)', () => {
  it('passes the cost rows, answers what happened to each, and audits who and the outcomes', async () => {
    mockActs.retryWaitingCharges.mockResolvedValue({
      lotId: null,
      entryIds: ['e1'],
      balanceAfterMicros: -3_900_000n,
      retried: [
        { costLogId: 'cost_1', outcome: 'charged', amountMicros: 3_900_000n },
        { costLogId: 'cost_2', outcome: 'failed', code: 'P2034' },
      ],
    });

    const res = await call(RETRY, 'waiting-charges/retry', { costLogIds: [' cost_1 ', 'cost_2'] });
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(mockActs.retryWaitingCharges).toHaveBeenCalledWith(OTHER, {
      costLogIds: ['cost_1', 'cost_2'],
    });
    expect(out.data).toEqual({
      lotId: null,
      entryIds: ['e1'],
      balanceAfterMicros: '-3900000',
      retried: [
        { costLogId: 'cost_1', outcome: 'charged', amountMicros: '3900000' },
        { costLogId: 'cost_2', outcome: 'failed', code: 'P2034' },
      ],
    });
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.balance.charges_retried',
        entityType: 'org',
        entityId: OTHER,
        actingOrgId: OTHER,
        metadata: expect.objectContaining({
          costLogIds: ['cost_1', 'cost_2'],
          retried: [
            { costLogId: 'cost_1', outcome: 'charged', amountMicros: '3900000' },
            { costLogId: 'cost_2', outcome: 'failed', code: 'P2034' },
          ],
        }),
      })
    );
  });

  it('answers 400 naming the field when a charge stopped waiting or its cost row is gone, and audits nothing', async () => {
    mockActs.retryWaitingCharges.mockRejectedValue(
      new BalanceError('INVALID', "costLogIds: a charge's cost row is gone (cost_row_missing)")
    );

    const res = await call(RETRY, 'waiting-charges/retry', { costLogIds: ['c'] });
    const out = await json(res);

    expect(res.status).toBe(400);
    expect(out.error?.details?.errors?.[0]?.path).toBe('costLogIds');
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    ['no charges', { costLogIds: [] }],
    ['more than 100', { costLogIds: Array.from({ length: 101 }, (_, i) => `c${i}`) }],
    ['an unknown field', { costLogIds: ['c'], reason: 'r' }],
  ])('refuses trying with %s, with 400, and calls nothing', async (_name, body) => {
    const res = await call(RETRY, 'waiting-charges/retry', body);

    expect(res.status).toBe(400);
    expect(mockActs.retryWaitingCharges).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin, calling nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await call(RETRY, 'waiting-charges/retry', { costLogIds: ['c'] });

    expect(res.status).toBe(403);
    expect(mockActs.retryWaitingCharges).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a platform admin acting from a customer org, calling nothing', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    const res = await call(RETRY, 'waiting-charges/retry', { costLogIds: ['c'] });

    expect(res.status).toBe(403);
    expect(mockActs.retryWaitingCharges).not.toHaveBeenCalled();
  });
});
