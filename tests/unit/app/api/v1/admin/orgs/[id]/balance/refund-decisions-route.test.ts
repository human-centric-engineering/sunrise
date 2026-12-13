/**
 * Unit Tests: POST /api/v1/admin/orgs/[id]/balance/refund-decisions (§144
 * t-1239). Real `withAdminAuth`, `balanceErrorResponse`, `toWire` and the
 * request schema; `decideRefund` and `settleFailedRefund` are mocked (they
 * audit in their own transaction, tested beside reconcile) but `BalanceError`
 * stays real. Pins: platform admin only; refused outside the install org;
 * each body reaches the right action with staff as the actor; bigints as
 * decimal strings; bad bodies; each refusal's answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/plans')>()),
  aiCharging: mockAiCharging,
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

const mockActs = vi.hoisted(() => ({ decideRefund: vi.fn(), settleFailedRefund: vi.fn() }));
vi.mock('@/lib/billing/balance/refund-decisions', () => mockActs);

import { POST } from '@/app/api/v1/admin/orgs/[id]/balance/refund-decisions/route';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { BalanceError } from '@/lib/billing/balance/debit';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';
const USER_ID = createMockAuthSession().user.id;

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return { ...base, session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

function call(body: unknown, id = OTHER) {
  return POST(
    new Request(`http://localhost/api/v1/admin/orgs/${id}/balance/refund-decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id }) }
  );
}

interface Body {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; details?: { reason?: string } };
}
async function json(res: Response) {
  return JSON.parse(await res.text()) as Body;
}

const DECIDED = {
  recordId: 'rev_1',
  removedMicros: 3_000_000n,
  entryIds: ['e1'],
  balanceAfterMicros: 9_007_199_254_740_993n,
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  mockEnv.TENANCY_MODE = 'multi';
  mockResolveApiKey.mockResolvedValue(null);
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockAiCharging.mockReturnValue({ way: 'prepaid_unit' });
  mockPrisma.org.findUnique.mockResolvedValue({ id: OTHER });
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockActs.decideRefund.mockResolvedValue(DECIDED);
});

describe('POST …/balance/refund-decisions', () => {
  it('removes credits through decideRefund, as staff, and answers 201 with decimal strings', async () => {
    const res = await call({
      recordId: 'rev_1',
      decision: 'remove',
      amountMicros: '3000000',
      reach: 'pack',
      reason: ' unused credits ',
    });
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(mockActs.decideRefund).toHaveBeenCalledWith(OTHER, 'rev_1', {
      decision: { action: 'remove', micros: 3_000_000n, reach: 'pack' },
      reason: 'unused credits',
      actor: expect.objectContaining({ kind: 'staff', userId: USER_ID }),
    });
    expect(out.data).toEqual({
      recordId: 'rev_1',
      removedMicros: '3000000',
      entryIds: ['e1'],
      balanceAfterMicros: '9007199254740993',
    });
  });

  it('keeps the balance through decideRefund', async () => {
    await call({ recordId: 'rev_1', decision: 'keep', reason: 'goodwill' });
    expect(mockActs.decideRefund).toHaveBeenCalledWith(OTHER, 'rev_1', {
      decision: { action: 'keep' },
      reason: 'goodwill',
      actor: expect.objectContaining({ kind: 'staff' }),
    });
    expect(mockActs.settleFailedRefund).not.toHaveBeenCalled();
  });

  it('settles a failed refund through settleFailedRefund, giving back zero or more', async () => {
    mockActs.settleFailedRefund.mockResolvedValue({
      recordId: 'rev_1',
      givenBackMicros: 0n,
      lotId: null,
      entryIds: [],
      balanceAfterMicros: 5n,
    });
    const res = await call({
      recordId: 'rev_1',
      decision: 'settle_failure',
      giveBackMicros: '0',
      reason: 'paid another way',
    });
    expect(res.status).toBe(201);
    expect(mockActs.settleFailedRefund).toHaveBeenCalledWith(OTHER, 'rev_1', {
      giveBackMicros: 0n,
      reason: 'paid another way',
      actor: expect.objectContaining({ kind: 'staff', userId: USER_ID }),
    });
    expect((await json(res)).data).toMatchObject({ givenBackMicros: '0', balanceAfterMicros: '5' });
  });

  it('answers 409 already_decided for a record decided meanwhile', async () => {
    mockActs.decideRefund.mockRejectedValue(new BalanceError('ALREADY_DECIDED', 'decided'));
    const res = await call({ recordId: 'rev_1', decision: 'keep', reason: 'r' });
    const out = await json(res);
    expect(res.status).toBe(409);
    expect(out.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'already_decided' } });
  });

  it('answers 404 for a record that is not the org’s', async () => {
    mockActs.decideRefund.mockRejectedValue(new BalanceError('NOT_FOUND', 'missing'));
    const res = await call({ recordId: 'rev_x', decision: 'keep', reason: 'r' });
    expect(res.status).toBe(404);
  });

  it('passes any other failure through as a server error', async () => {
    mockActs.decideRefund.mockRejectedValue(new Error('database down'));
    const res = await call({ recordId: 'rev_1', decision: 'keep', reason: 'r' });
    expect(res.status).toBe(500);
  });

  it.each([
    ['no decision', { recordId: 'rev_1', reason: 'r' }],
    ['an unknown decision', { recordId: 'rev_1', decision: 'refund', reason: 'r' }],
    [
      'a removal of nothing',
      { recordId: 'rev_1', decision: 'remove', amountMicros: '0', reach: 'pack', reason: 'r' },
    ],
    [
      'an unknown reach',
      { recordId: 'rev_1', decision: 'remove', amountMicros: '1', reach: 'all', reason: 'r' },
    ],
    ['a blank reason', { recordId: 'rev_1', decision: 'keep', reason: '  ' }],
    ['no record', { decision: 'keep', reason: 'r' }],
    [
      'a negative give-back',
      { recordId: 'rev_1', decision: 'settle_failure', giveBackMicros: '-1', reason: 'r' },
    ],
    ['an amount on keep', { recordId: 'rev_1', decision: 'keep', reason: 'r', amountMicros: '5' }],
  ])('refuses %s with 400 and calls nothing', async (_name, body) => {
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(mockActs.decideRefund).not.toHaveBeenCalled();
    expect(mockActs.settleFailedRefund).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin', async () => {
    mockGetSession.mockResolvedValue(session('USER'));
    const res = await call({ recordId: 'rev_1', decision: 'keep', reason: 'r' });
    expect(res.status).toBe(403);
    expect(mockActs.decideRefund).not.toHaveBeenCalled();
  });

  it('refuses a platform admin acting from outside the install org', async () => {
    registerForkAdmittingOrgOwners();
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));
    const res = await call({ recordId: 'rev_1', decision: 'keep', reason: 'r' });
    const out = await json(res);
    expect(res.status).toBe(403);
    expect(out.error).toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: SHARED_SETTINGS_REFUSAL_CODE },
    });
    expect(mockActs.decideRefund).not.toHaveBeenCalled();
  });
});
