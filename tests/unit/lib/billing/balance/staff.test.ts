/**
 * Unit Tests: lib/billing/balance/staff.ts (§144 t-1216)
 *
 * Prisma, the account lock, the app's charging choice and the tenant scope are
 * mocked; `BalanceError`, `entryLabel` and the view mapping are real. Pins:
 * what each staff act asks the ledger to write, what each refuses, and that
 * the org-facing read never carries pricing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { defaultDisplay, type AiCharging, type AiChargingDisplay } from '@/lib/billing/ai-charging';

const mockPrisma = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgBillingAccount: { findUnique: vi.fn() },
  billingLot: { findMany: vi.fn(), aggregate: vi.fn() },
  billingLedgerEntry: { findMany: vi.fn() },
  aiCostLog: { findMany: vi.fn() },
  failedAiCharge: { findMany: vi.fn(), count: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const mockResolveOrgPricing = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({ resolveOrgPricing: mockResolveOrgPricing }));

const mockOrgCurrency = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/packs', () => ({ orgCurrency: mockOrgCurrency }));

const mockLedger = vi.hoisted(() => ({
  credit: vi.fn(),
  draw: vi.fn(),
  balanceMicros: 0n,
  account: { currency: null as string | null },
  tx: {
    orgBillingAccount: { update: vi.fn() },
    billingPayment: { findFirst: vi.fn(), update: vi.fn() },
  },
}));
const mockWithAccountLock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger', () => ({
  withAccountLock: mockWithAccountLock,
  AccountOrgMissingError: class AccountOrgMissingError extends Error {},
}));

const mockPrepaidCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/gate', () => ({
  prepaidCharging: mockPrepaidCharging,
  // The real rule (gate.ts): spendable at or below zero, or under the reserve, is refused.
  isBelowReserve: (balance: bigint, reserve: bigint) => balance <= 0n || balance < reserve,
  // The real rule: the app's `exempt()` answering exactly `true` (a throw charges the org).
  isExemptOrg: (choice: { exempt: (ctx: { orgId: string }) => boolean }, orgId: string) =>
    choice.exempt({ orgId }) === true,
}));

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', () => ({ aiCharging: mockAiCharging }));

vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_id: string, fn: () => unknown) => fn(),
}));

import {
  adjustBalance,
  entryLabel,
  grantBalance,
  orgBalanceView,
  orgSeesReason,
  recordOfflinePurchase,
  settleRefundFailure,
  staffBalanceView,
} from '@/lib/billing/balance/staff';
import { BalanceError, MAX_BALANCE_MICROS } from '@/lib/billing/balance/debit';

const ORG = 'cmorg000000000000000other';

function charging(overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_money',
    unit: null,
    currencies: ['gbp', 'usd'],
    rule: 'cost_plus_markup',
    reserveMicros: 500n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...overrides,
  };
}

/** A charging choice whose display settings are `display` over Sunrise's defaults. */
function chargingWith(
  display: Partial<AiChargingDisplay>,
  overrides: Partial<AiCharging> = {}
): AiCharging {
  const base = charging(overrides);
  return { ...base, display: { ...defaultDisplay(base.reserveMicros), ...display } };
}

const WRITTEN = [
  { id: 'e1', kind: 'GRANT', amountMicros: 5n, balanceAfterMicros: 5n, lotId: 'lot1', part: 0 },
  {
    id: 'e2',
    kind: 'SHORTFALL_SETTLED',
    amountMicros: 0n,
    balanceAfterMicros: 5n,
    lotId: 'lot1',
    part: 1,
  },
];

async function refusal(promise: Promise<unknown>): Promise<BalanceError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(BalanceError);
  return error as BalanceError;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrepaidCharging.mockReturnValue(charging());
  mockAiCharging.mockReturnValue(charging());
  mockPrisma.org.findUnique.mockResolvedValue({ id: ORG });
  mockPrisma.billingLot.aggregate.mockResolvedValue({ _sum: { remainingMicros: null } });
  mockPrisma.aiCostLog.findMany.mockResolvedValue([]);
  mockPrisma.failedAiCharge.findMany.mockResolvedValue([]);
  mockPrisma.failedAiCharge.count.mockResolvedValue(0);
  mockOrgCurrency.mockResolvedValue('gbp');
  mockResolveOrgPricing.mockResolvedValue(null);
  mockLedger.balanceMicros = 1_000n;
  mockLedger.account = { currency: 'gbp' };
  mockLedger.credit.mockResolvedValue({ lotId: 'lot1', entries: WRITTEN });
  mockLedger.draw.mockResolvedValue(WRITTEN);
  mockWithAccountLock.mockImplementation((_orgId: string, fn: (l: typeof mockLedger) => unknown) =>
    fn(mockLedger)
  );
});

describe('refusals shared by every staff act', () => {
  const acts: [string, () => Promise<unknown>][] = [
    ['grantBalance', () => grantBalance(ORG, { amountMicros: 1n, reason: 'r' })],
    ['adjustBalance', () => adjustBalance(ORG, { amountMicros: 1n, reason: 'r' })],
    [
      'recordOfflinePurchase',
      () =>
        recordOfflinePurchase(ORG, {
          amountMicros: 1n,
          moneyValueMinor: 1n,
          currency: 'gbp',
          reference: 'INV-1',
        }),
    ],
    ['staffBalanceView', () => staffBalanceView(ORG, { limit: 10 })],
    ['orgBalanceView', () => orgBalanceView(ORG, { limit: 10 })],
  ];
  // The staff read answers under postpaid since t-1219 (there is just no balance to change).
  const refusedUnderPostpaid = acts.filter(([name]) => name !== 'staffBalanceView');

  describe.each(refusedUnderPostpaid)('%s under postpaid', (_name, act) => {
    it('refuses NOT_PREPAID naming postpaid when the app bills after the period', async () => {
      mockPrepaidCharging.mockReturnValue(null);
      mockAiCharging.mockReturnValue(charging({ way: 'postpaid' }));

      const error = await refusal(act());

      expect(error.code).toBe('NOT_PREPAID');
      expect(error.message).toMatch(/postpaid/);
      expect(error.message).not.toMatch(/AI charging is off/);
    });
  });

  describe.each(acts)('%s', (_name, act) => {
    it('refuses NOT_PREPAID naming "AI charging is off" when the app chose no way, and takes no lock', async () => {
      mockPrepaidCharging.mockReturnValue(null);
      mockAiCharging.mockReturnValue(null);

      const error = await refusal(act());

      expect(error.code).toBe('NOT_PREPAID');
      expect(error.message).toMatch(/AI charging is off/);
      expect(mockWithAccountLock).not.toHaveBeenCalled();
    });

    it('refuses ORG_NOT_FOUND for an org that does not exist, and takes no lock', async () => {
      mockPrisma.org.findUnique.mockResolvedValue(null);

      const error = await refusal(act());

      expect(error.code).toBe('ORG_NOT_FOUND');
      expect(mockPrisma.org.findUnique).toHaveBeenCalledWith({
        where: { id: ORG },
        select: { id: true },
      });
      expect(mockWithAccountLock).not.toHaveBeenCalled();
    });
  });
});

describe('grantBalance', () => {
  it('credits a GRANT lot with the reason and expiry, under the org’s lock, and answers what it wrote', async () => {
    const expiresAt = new Date('2027-06-01T00:00:00.000Z');

    const result = await grantBalance(ORG, {
      amountMicros: 5_000_000n,
      reason: 'Goodwill',
      expiresAt,
    });

    expect(mockWithAccountLock).toHaveBeenCalledWith(ORG, expect.any(Function));
    expect(mockLedger.credit).toHaveBeenCalledWith(
      'GRANT',
      'GRANT',
      5_000_000n,
      { reason: 'Goodwill', expiresAt },
      { reason: 'Goodwill' }
    );
    expect(result).toEqual({ lotId: 'lot1', entryIds: ['e1', 'e2'], balanceAfterMicros: 1_000n });
  });

  it('gives a lot that never expires when no expiry is named', async () => {
    await grantBalance(ORG, { amountMicros: 1n, reason: 'r' });

    expect(mockLedger.credit).toHaveBeenCalledWith(
      'GRANT',
      'GRANT',
      1n,
      { reason: 'r', expiresAt: null },
      { reason: 'r' }
    );
  });
});

describe('adjustBalance', () => {
  it('adjusts up with an ADJUSTMENT lot and draws nothing', async () => {
    const result = await adjustBalance(ORG, { amountMicros: 250n, reason: 'Fix' });

    expect(mockLedger.credit).toHaveBeenCalledWith(
      'ADJUSTMENT',
      'ADJUSTMENT',
      250n,
      { reason: 'Fix' },
      { reason: 'Fix' }
    );
    expect(mockLedger.draw).not.toHaveBeenCalled();
    expect(result.lotId).toBe('lot1');
  });

  it('adjusts down by drawing the amount without its sign, and makes no lot', async () => {
    const result = await adjustBalance(ORG, { amountMicros: -400n, reason: 'Fix' });

    expect(mockLedger.draw).toHaveBeenCalledWith('ADJUSTMENT', 400n, { reason: 'Fix' });
    expect(mockLedger.credit).not.toHaveBeenCalled();
    expect(result).toEqual({ lotId: null, entryIds: ['e1', 'e2'], balanceAfterMicros: 1_000n });
  });

  it('allows a down adjustment of exactly the balance', async () => {
    await adjustBalance(ORG, { amountMicros: -1_000n, reason: 'Zero it' });

    expect(mockLedger.draw).toHaveBeenCalledWith('ADJUSTMENT', 1_000n, { reason: 'Zero it' });
  });

  it('refuses INVALID one micro past the balance, naming the balance, and draws nothing', async () => {
    const error = await refusal(adjustBalance(ORG, { amountMicros: -1_001n, reason: 'Too far' }));

    expect(error.code).toBe('INVALID');
    expect(error.message).toContain('(1000 micros)');
    expect(mockLedger.draw).not.toHaveBeenCalled();
  });

  it('refuses any down adjustment when the balance is zero or below', async () => {
    mockLedger.balanceMicros = -50n;

    const error = await refusal(adjustBalance(ORG, { amountMicros: -1n, reason: 'r' }));

    expect(error.code).toBe('INVALID');
    expect(mockLedger.draw).not.toHaveBeenCalled();
  });
});

describe('resolving a pack’s failed refund (t-1232)', () => {
  const PAY = 'pay_1';

  beforeEach(() => {
    mockLedger.tx.billingPayment.findFirst.mockResolvedValue({ refundFailedMicros: 4_000_000n });
  });

  it('gives the credits back through an adjustment up, taking the share out of what the refunds account for', async () => {
    const result = await adjustBalance(ORG, {
      amountMicros: 4_000_000n,
      reason: 'Refund failed: credits given back',
      refundFailurePaymentId: PAY,
      refundFailureMicros: 4_000_000n,
    });

    expect(mockLedger.tx.billingPayment.findFirst).toHaveBeenCalledWith({
      where: { id: PAY, orgId: ORG, refundFailedMicros: { not: null } },
      select: { refundFailedMicros: true },
    });
    expect(mockLedger.tx.billingPayment.update).toHaveBeenCalledWith({
      where: { id: PAY },
      data: {
        refundFailedMicros: null,
        refundFailedMinor: null,
        refundFailedAt: null,
        refundedMicros: { decrement: 4_000_000n },
      },
    });
    expect(mockLedger.credit).toHaveBeenCalledWith(
      'ADJUSTMENT',
      'ADJUSTMENT',
      4_000_000n,
      { reason: 'Refund failed: credits given back' },
      { reason: 'Refund failed: credits given back' }
    );
    expect(result.refundFailure).toEqual({ paymentId: PAY, micros: 4_000_000n });
  });

  it('settles another way with no ledger entry, counting the share as refunded', async () => {
    const result = await settleRefundFailure(ORG, {
      paymentId: PAY,
      reason: 'Paid by transfer',
      refundFailureMicros: 4_000_000n,
    });

    expect(mockLedger.tx.billingPayment.update).toHaveBeenCalledWith({
      where: { id: PAY },
      data: {
        refundFailedMicros: null,
        refundFailedMinor: null,
        refundFailedAt: null,
        otherRefundMicros: { increment: 4_000_000n },
      },
    });
    expect(mockLedger.credit).not.toHaveBeenCalled();
    expect(mockLedger.draw).not.toHaveBeenCalled();
    expect(result).toEqual({
      lotId: null,
      entryIds: [],
      balanceAfterMicros: 1_000n,
      refundFailure: { paymentId: PAY, micros: 4_000_000n },
    });
  });

  it.each([
    [
      'giving back',
      () =>
        adjustBalance(ORG, {
          amountMicros: 5n,
          reason: 'r',
          refundFailurePaymentId: PAY,
          refundFailureMicros: 4_000_000n,
        }),
    ],
    [
      'settling',
      () =>
        settleRefundFailure(ORG, { paymentId: PAY, reason: 'r', refundFailureMicros: 4_000_000n }),
    ],
  ])('refuses NOT_FOUND %s for a payment with no mark, and moves nothing', async (_name, act) => {
    mockLedger.tx.billingPayment.findFirst.mockResolvedValue(null);

    const error = await refusal(act());

    expect(error.code).toBe('NOT_FOUND');
    expect(mockLedger.tx.billingPayment.update).not.toHaveBeenCalled();
    expect(mockLedger.credit).not.toHaveBeenCalled();
  });

  it('refuses INVALID giving back by an adjustment down, before taking the lock', async () => {
    const error = await refusal(
      adjustBalance(ORG, {
        amountMicros: -5n,
        reason: 'r',
        refundFailurePaymentId: PAY,
        refundFailureMicros: 5n,
      })
    );

    expect(error.code).toBe('INVALID');
    expect(mockWithAccountLock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'giving back',
      () =>
        adjustBalance(ORG, {
          amountMicros: 2_000_000n,
          reason: 'r',
          refundFailurePaymentId: PAY,
          refundFailureMicros: 2_000_000n,
        }),
    ],
    [
      'settling',
      () =>
        settleRefundFailure(ORG, { paymentId: PAY, reason: 'r', refundFailureMicros: 2_000_000n }),
    ],
  ])(
    'refuses INVALID %s when the mark changed since the page loaded, and moves nothing (review round 2)',
    async (_name, act) => {
      const error = await refusal(act());

      expect(error.code).toBe('INVALID');
      expect(error.message).toContain('changed since the page was loaded');
      expect(mockLedger.tx.billingPayment.update).not.toHaveBeenCalled();
      expect(mockLedger.credit).not.toHaveBeenCalled();
    }
  );

  it('refuses INVALID a payment named without the mark it holds, before taking the lock', async () => {
    const error = await refusal(
      adjustBalance(ORG, { amountMicros: 5n, reason: 'r', refundFailurePaymentId: PAY })
    );

    expect(error.code).toBe('INVALID');
    expect(mockWithAccountLock).not.toHaveBeenCalled();
  });

  it('an adjustment naming no payment touches no payment', async () => {
    const result = await adjustBalance(ORG, { amountMicros: 5n, reason: 'r' });

    expect(mockLedger.tx.billingPayment.findFirst).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('refundFailure');
  });
});

describe('recordOfflinePurchase', () => {
  const input = {
    amountMicros: 9_000_000n,
    moneyValueMinor: 1_200n,
    currency: 'gbp',
    reference: 'INV-77',
  };

  it('credits an OFFLINE_PURCHASE lot carrying money value, currency, reference and reason', async () => {
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');

    const result = await recordOfflinePurchase(ORG, {
      ...input,
      reason: 'Bank transfer',
      expiresAt,
    });

    expect(mockLedger.credit).toHaveBeenCalledWith(
      'OFFLINE_PURCHASE',
      'OFFLINE_PURCHASE',
      9_000_000n,
      {
        moneyValueMinor: 1_200n,
        currency: 'gbp',
        reference: 'INV-77',
        reason: 'Bank transfer',
        expiresAt,
      },
      { reason: 'Bank transfer' }
    );
    expect(mockLedger.tx.orgBillingAccount.update).not.toHaveBeenCalled();
    expect(result.balanceAfterMicros).toBe(1_000n);
  });

  it('writes a null reason and no expiry when none are given', async () => {
    await recordOfflinePurchase(ORG, input);

    expect(mockLedger.credit).toHaveBeenCalledWith(
      'OFFLINE_PURCHASE',
      'OFFLINE_PURCHASE',
      9_000_000n,
      expect.objectContaining({ reason: null, expiresAt: null }),
      { reason: null }
    );
  });

  it('refuses a currency the app does not bill in, before taking the lock', async () => {
    const error = await refusal(recordOfflinePurchase(ORG, { ...input, currency: 'jpy' }));

    expect(error.code).toBe('INVALID');
    expect(error.message).toBe('currency: the app does not bill in "jpy" (it bills in gbp, usd)');
    expect(mockWithAccountLock).not.toHaveBeenCalled();
  });

  it('refuses a currency other than the one the account is billed in', async () => {
    mockLedger.account = { currency: 'usd' };

    const error = await refusal(recordOfflinePurchase(ORG, input));

    expect(error.code).toBe('INVALID');
    expect(error.message).toContain('billed in "usd"');
    expect(mockLedger.credit).not.toHaveBeenCalled();
    expect(mockLedger.tx.orgBillingAccount.update).not.toHaveBeenCalled();
  });

  it('fixes the currency on an account that has none, before crediting', async () => {
    mockLedger.account = { currency: null };
    const order: string[] = [];
    mockLedger.tx.orgBillingAccount.update.mockImplementation(() => {
      order.push('update');
      return Promise.resolve({});
    });
    mockLedger.credit.mockImplementation(() => {
      order.push('credit');
      return Promise.resolve({ lotId: 'lot1', entries: WRITTEN });
    });

    await recordOfflinePurchase(ORG, input);

    expect(mockLedger.tx.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { currency: 'gbp' },
    });
    expect(order).toEqual(['update', 'credit']);
  });
});

describe('the most a balance may hold', () => {
  it('refuses a grant that would take the balance past it, before writing anything', async () => {
    mockLedger.balanceMicros = MAX_BALANCE_MICROS - 5n;

    await expect(grantBalance(ORG, { amountMicros: 6n, reason: 'r' })).rejects.toMatchObject({
      code: 'INVALID',
    });
    expect(mockLedger.credit).not.toHaveBeenCalled();
    await expect(grantBalance(ORG, { amountMicros: 5n, reason: 'r' })).resolves.toBeDefined();
  });

  it('refuses an adjustment up or an offline purchase the same way', async () => {
    mockLedger.balanceMicros = MAX_BALANCE_MICROS;
    await expect(adjustBalance(ORG, { amountMicros: 1n, reason: 'r' })).rejects.toMatchObject({
      code: 'INVALID',
    });
    await expect(
      recordOfflinePurchase(ORG, {
        amountMicros: 1n,
        moneyValueMinor: 1n,
        currency: 'gbp',
        reference: 'INV-1',
      })
    ).rejects.toMatchObject({ code: 'INVALID' });
  });
});

describe('an org erased between the check and the lock', () => {
  it('answers ORG_NOT_FOUND, not a server error', async () => {
    const { AccountOrgMissingError } = await import('@/lib/billing/balance/ledger');
    mockWithAccountLock.mockRejectedValue(new AccountOrgMissingError('gone'));
    await expect(grantBalance(ORG, { amountMicros: 1n, reason: 'r' })).rejects.toMatchObject({
      code: 'ORG_NOT_FOUND',
    });
  });

  it('passes any other failure through', async () => {
    mockWithAccountLock.mockRejectedValue(new Error('db down'));
    await expect(grantBalance(ORG, { amountMicros: 1n, reason: 'r' })).rejects.toThrow('db down');
  });
});

describe('a read of an org that does not exist', () => {
  it('answers ORG_NOT_FOUND even with no way to charge chosen', async () => {
    mockPrepaidCharging.mockReturnValue(null);
    mockPrisma.org.findUnique.mockResolvedValue(null);
    await expect(orgBalanceView(ORG, { limit: 10 })).rejects.toMatchObject({
      code: 'ORG_NOT_FOUND',
    });
    await expect(staffBalanceView(ORG, { limit: 10 })).rejects.toMatchObject({
      code: 'ORG_NOT_FOUND',
    });
  });
});

describe('entryLabel', () => {
  it.each([
    [
      'the activity key first',
      { kind: 'ACTIVITY', activityKey: 'chat', operation: 'chat_turn' },
      'chat',
    ],
    [
      'the operation when there is no key',
      { kind: 'ACTIVITY', activityKey: null, operation: 'chat_turn' },
      'chat_turn',
    ],
    [
      'the kind in lower case when there is neither',
      { kind: 'OFFLINE_PURCHASE', activityKey: null, operation: null },
      'offline_purchase',
    ],
  ] as const)('labels with %s', (_name, entry, label) => {
    expect(entryLabel(entry)).toBe(label);
  });
});

describe('staffBalanceView', () => {
  const account = {
    currency: 'gbp',
    balanceMicros: 7n,
    chargedThrough: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  function rows(n: number) {
    return Array.from({ length: n }, (_, i) => ({ id: `en${i}`, markupBps: 1500 }));
  }

  beforeEach(() => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(account);
    mockPrisma.billingLot.findMany.mockResolvedValue([{ id: 'lot1' }]);
  });

  it('reads the account, all lots and one page of entries newest first, with pricing selected', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue(rows(2));

    const view = await staffBalanceView(ORG, { limit: 5 });

    expect(mockPrisma.orgBillingAccount.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: ORG } })
    );
    expect(mockPrisma.billingLot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: ORG } })
    );
    const query = mockPrisma.billingLedgerEntry.findMany.mock.calls[0][0] as {
      where: unknown;
      take: number;
      orderBy: unknown;
      select: Record<string, true>;
    };
    expect(query.where).toEqual({ orgId: ORG });
    expect(query.take).toBe(6);
    expect(query.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(query).not.toHaveProperty('cursor');
    expect(query.select).toMatchObject({ markupBps: true, tierKey: true, costLogId: true });
    expect(view.account).toEqual(account);
    expect(view.lots).toEqual([{ id: 'lot1' }]);
    expect(view.entries).toHaveLength(2);
    expect(view.nextCursor).toBeNull();
  });

  it('trims the extra row and points nextCursor at the last row kept when there is a next page', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue(rows(4));

    const view = await staffBalanceView(ORG, { limit: 3 });

    expect(view.entries.map((e) => e.id)).toEqual(['en0', 'en1', 'en2']);
    expect(view.nextCursor).toBe('en2');
  });

  it('has no next page when exactly limit rows come back', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue(rows(3));

    const view = await staffBalanceView(ORG, { limit: 3 });

    expect(view.entries).toHaveLength(3);
    expect(view.nextCursor).toBeNull();
  });

  it('starts after the cursor entry, skipping it', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([]);

    await staffBalanceView(ORG, { limit: 3, cursor: 'en9' });

    expect(mockPrisma.billingLedgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: { id: 'en9' }, skip: 1 })
    );
  });

  it('answers a null account for an org that has never been charged', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([]);

    const view = await staffBalanceView(ORG, { limit: 3 });

    expect(view.account).toBeNull();
  });
});

describe('staffBalanceView: AI charges waiting (t-1233)', () => {
  const waiting = (i: number) => ({
    costLogId: `cost${i}`,
    operation: 'chat',
    activityKey: null,
    occurredAt: new Date('2026-12-01T10:00:00Z'),
    firstFailedAt: new Date('2026-12-01T10:01:00Z'),
    lastFailedAt: new Date('2026-12-02T10:00:00Z'),
    lastError: 'P2034',
  });

  /** As the read lists one whose cost row is still there (t-1237). */
  const listed = (i: number) => ({ ...waiting(i), costRowMissing: false });

  beforeEach(() => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    mockPrisma.billingLot.findMany.mockResolvedValue([]);
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([]);
    // Every cost row asked for is there, unless a test says otherwise.
    mockPrisma.aiCostLog.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id, totalCostUsd: 0 })))
    );
    mockPrisma.org.findUnique.mockResolvedValue({ id: ORG, status: 'ACTIVE' });
  });

  it('lists the org’s waiting charges longest first, at most 100, without counting a short list', async () => {
    mockPrisma.failedAiCharge.findMany.mockResolvedValue([waiting(1), waiting(2)]);

    const view = await staffBalanceView(ORG, { limit: 5 });

    expect(view.waitingCharges).toEqual([listed(1), listed(2)]);
    expect(view.waitingNotRetried).toBeNull();
    expect(view.waitingChargesTotal).toBe(2);
    expect(mockPrisma.failedAiCharge.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: ORG },
        orderBy: [{ firstFailedAt: 'asc' }, { costLogId: 'asc' }],
        take: 100,
      })
    );
    expect(mockPrisma.failedAiCharge.count).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a short list is its own count
  });

  it('counts them all when the list is full', async () => {
    mockPrisma.failedAiCharge.findMany.mockResolvedValue(
      Array.from({ length: 100 }, (_, i) => waiting(i))
    );
    mockPrisma.failedAiCharge.count.mockResolvedValue(140);

    const view = await staffBalanceView(ORG, { limit: 5 });

    expect(view.waitingCharges).toHaveLength(100);
    expect(view.waitingChargesTotal).toBe(140);
  });

  it('lists them under postpaid too: a postpaid org’s charges wait as well', async () => {
    mockPrepaidCharging.mockReturnValue(null);
    mockAiCharging.mockReturnValue(charging({ way: 'postpaid' }));
    mockPrisma.failedAiCharge.findMany.mockResolvedValue([waiting(1)]);

    const view = await staffBalanceView(ORG, { limit: 5 });

    expect(view.way).toBe('postpaid');
    expect(view.waitingCharges).toEqual([listed(1)]);
  });

  it('says which charge’s cost row is gone, so it can only be written off (t-1237)', async () => {
    mockPrisma.failedAiCharge.findMany.mockResolvedValue([waiting(1), waiting(2)]);
    mockPrisma.aiCostLog.findMany.mockResolvedValue([{ id: 'cost2' }]);

    const view = await staffBalanceView(ORG, { limit: 5 });

    expect(view.waitingCharges.map((c) => [c.costLogId, c.costRowMissing])).toEqual([
      ['cost1', true],
      ['cost2', false],
    ]);
    expect(mockPrisma.aiCostLog.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['cost1', 'cost2'] } },
      select: { id: true },
    });
  });

  it('says the sweep will not retry them for an exempt org, or a suspended one (t-1237)', async () => {
    mockPrisma.failedAiCharge.findMany.mockResolvedValue([waiting(1)]);
    mockAiCharging.mockReturnValue(charging({ exempt: ({ orgId }) => orgId === ORG }));
    expect((await staffBalanceView(ORG, { limit: 5 })).waitingNotRetried).toBe('exempt');

    mockAiCharging.mockReturnValue(charging());
    mockPrisma.org.findUnique.mockResolvedValue({ id: ORG, status: 'SUSPENDED' });
    expect((await staffBalanceView(ORG, { limit: 5 })).waitingNotRetried).toBe('suspended');
  });

  it('reads nothing more while none waits', async () => {
    mockPrisma.failedAiCharge.findMany.mockResolvedValue([]);
    mockPrisma.org.findUnique.mockResolvedValue({ id: ORG, status: 'SUSPENDED' });

    const view = await staffBalanceView(ORG, { limit: 5 });

    expect(view.waitingCharges).toEqual([]);
    expect(view.waitingNotRetried).toBeNull();
    expect(mockPrisma.org.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ select: { status: true } })
    );
  });
});

describe('orgBalanceView', () => {
  const FORBIDDEN = [
    'markupBps',
    'tierKey',
    'ruleKey',
    'priceBookVersionId',
    'totalCostUsd',
    'microsPerUsd',
    'costLogId',
  ];

  /** Every key at every depth. */
  function keysOf(value: unknown, out = new Set<string>()): Set<string> {
    if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
    else if (value && typeof value === 'object' && !(value instanceof Date)) {
      for (const [k, v] of Object.entries(value)) {
        out.add(k);
        keysOf(v, out);
      }
    }
    return out;
  }

  /** A DB row as the staff read would return it: pricing included. */
  function entryRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'en1',
      kind: 'ACTIVITY',
      amountMicros: -30n,
      balanceAfterMicros: 970n,
      activityKey: 'chat',
      operation: 'chat_turn',
      reason: 'Chat with the support agent',
      occurredAt: new Date('2026-12-05T10:00:00.000Z'),
      markupBps: 1500,
      tierKey: 'premium',
      ruleKey: 'cost_plus_markup',
      priceBookVersionId: 'ver1',
      totalCostUsd: 0.01,
      microsPerUsd: 1_000_000n,
      costLogId: 'cost1',
      ...overrides,
    };
  }

  beforeEach(() => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      currency: 'gbp',
      balanceMicros: 970n,
    });
    mockPrisma.billingLot.findMany.mockResolvedValue([]);
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([entryRow()]);
  });

  it('carries no pricing key at any depth, even when the rows hold them', async () => {
    const view = await orgBalanceView(ORG, { limit: 10 });

    const keys = keysOf(view);
    for (const key of FORBIDDEN) expect(keys.has(key)).toBe(false);
    expect(Object.keys(view.entries[0]).sort()).toEqual(
      [
        'amountMicros',
        'balanceAfterMicros',
        'id',
        'kind',
        'label',
        'occurredAt',
        'reason',
        'source',
      ].sort()
    );
  });

  it('never asks the database for a pricing column, on entries or lots', async () => {
    await orgBalanceView(ORG, { limit: 10 });

    const entrySelect = (
      mockPrisma.billingLedgerEntry.findMany.mock.calls[0][0] as {
        select: Record<string, true>;
      }
    ).select;
    const lotSelect = (
      mockPrisma.billingLot.findMany.mock.calls[0][0] as {
        select: Record<string, true>;
      }
    ).select;
    for (const key of FORBIDDEN) {
      expect(entrySelect).not.toHaveProperty(key);
      expect(lotSelect).not.toHaveProperty(key);
    }
    // A lot's money value and reference are staff's too.
    expect(lotSelect).not.toHaveProperty('moneyValueMinor');
    expect(lotSelect).not.toHaveProperty('reference');
  });

  it('never reads a failed refund’s mark: the org sees nothing until staff adjust (t-1232)', async () => {
    await orgBalanceView(ORG, { limit: 10 });

    const lotSelect = JSON.stringify(
      (mockPrisma.billingLot.findMany.mock.calls[0][0] as { select: unknown }).select
    );
    expect(lotSelect).not.toMatch(/refundFailed|otherRefund/);
  });

  it('reads only lots with something left that have not passed their date', async () => {
    await orgBalanceView(ORG, { limit: 10 });

    expect(mockPrisma.billingLot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          orgId: ORG,
          remainingMicros: { gt: 0n },
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
        },
      })
    );
  });

  it('shows what can be spent: the counter less lots past their date not yet lapsed', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      currency: 'gbp',
      balanceMicros: 100n,
    });
    mockPrisma.billingLot.aggregate.mockResolvedValue({ _sum: { remainingMicros: 40n } });

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.balanceMicros).toBe(60n);
    expect(mockPrisma.billingLot.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ expiresAt: { lte: expect.any(Date) } }),
      })
    );
  });

  it.each(['ACTIVITY', 'ACTIVITY_REVERSED'])('shows the reason on a %s entry', async (kind) => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([entryRow({ kind })]);

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.entries[0].reason).toBe('Chat with the support agent');
  });

  it.each(['ADJUSTMENT', 'OFFLINE_PURCHASE', 'SHORTFALL_SETTLED'])(
    'hides the reason on a %s entry, which staff wrote',
    async (kind) => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
        entryRow({ kind, reason: 'Internal: customer threatened to leave' }),
      ]);

      const view = await orgBalanceView(ORG, { limit: 10 });

      expect(view.entries[0].reason).toBeNull();
      expect(
        JSON.stringify(view, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))
      ).not.toContain('threatened');
    }
  );

  it('labels each entry from its activity key, operation or kind', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
      entryRow({ id: 'a' }),
      entryRow({ id: 'b', activityKey: null }),
      entryRow({ id: 'c', activityKey: null, operation: null, kind: 'GRANT' }),
    ]);

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.entries.map((e) => e.label)).toEqual(['chat', 'chat_turn', 'grant']);
  });

  it('answers a prepaid_money app with its currency, no unit, the balance and the reserve', async () => {
    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view).toMatchObject({
      way: 'prepaid_money',
      unit: null,
      currency: 'gbp',
      balanceMicros: 970n,
      reserveMicros: 500n,
    });
  });

  it('reads a money balance in the currency its packs are priced in, for an org with no account yet', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    mockOrgCurrency.mockResolvedValue('eur');

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.currency).toBe('eur');
    expect(view.packs?.every((pack) => pack.currency === 'eur')).toBe(true);
  });

  it('falls back to the app’s first currency, and a zero balance, for an org with no account yet', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.currency).toBe('gbp');
    expect(view.balanceMicros).toBe(0n);
  });

  it('answers a prepaid_unit app with a copy of its unit and no currency when the account has none', async () => {
    const unit = { key: 'credits', singular: 'credit', plural: 'credits' };
    mockPrepaidCharging.mockReturnValue(
      charging({ way: 'prepaid_unit', unit, currencies: ['gbp'] })
    );
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.way).toBe('prepaid_unit');
    expect(view.unit).toEqual(unit);
    expect(view.unit).not.toBe(unit);
    // The currency it would buy in (the app's first), since the price list is read for it.
    expect(view.currency).toBe('gbp');
  });

  it('answers no currency under prepaid_unit with no account when the price list cannot be read', async () => {
    mockPrepaidCharging.mockReturnValue(
      charging({
        way: 'prepaid_unit',
        unit: { key: 'credits', singular: 'credit', plural: 'credits' },
        currencies: ['gbp'],
      })
    );
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    mockOrgCurrency.mockRejectedValue(new Error('price book down'));

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.currency).toBeNull();
    expect(view.packs).toBeNull();
  });

  it('keeps an account’s own currency under prepaid_unit', async () => {
    mockPrepaidCharging.mockReturnValue(
      charging({ way: 'prepaid_unit', unit: { key: 'c', singular: 'c', plural: 'cs' } })
    );
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      currency: 'usd',
      balanceMicros: 1n,
    });

    const view = await orgBalanceView(ORG, { limit: 10 });

    expect(view.currency).toBe('usd');
  });

  it('pages entries with a nextCursor at the last row kept', async () => {
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
      entryRow({ id: 'x1' }),
      entryRow({ id: 'x2' }),
      entryRow({ id: 'x3' }),
    ]);

    const view = await orgBalanceView(ORG, { limit: 2 });

    expect(view.entries.map((e) => e.id)).toEqual(['x1', 'x2']);
    expect(view.nextCursor).toBe('x2');
  });

  it('has no nextCursor on the last page', async () => {
    const view = await orgBalanceView(ORG, { limit: 2 });

    expect(view.nextCursor).toBeNull();
  });
});

// ─── t-1219: what the org's billing page is told, and the staff read's additions ──

const UNIT = { key: 'credits', singular: 'credit', plural: 'credits' };

/** A resolved org price list holding only what the pages read, plus pricing the org must never see. */
function pricing(content: { packs?: unknown[]; unitValue?: Record<string, bigint> } = {}): unknown {
  return {
    version: {
      id: 'ver1',
      number: 1,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      content: {
        packs: [],
        unitValue: {},
        // Pricing an org must never be handed (the held rule): sentinels to find in any answer.
        microsPerUsd: { gbp: 777_777n },
        tiers: [{ key: 'premium', markupBps: 4321 }],
        ...content,
      },
    },
    lateVersion: false,
    pinned: false,
    tierKey: 'premium',
    missingTierKey: null,
    markupBps: 4321,
    markupOverridden: false,
    ownKeyFeeBps: null,
  };
}

const PACKS = [
  {
    key: 'starter',
    label: 'Starter',
    expiresAfterDays: 365,
    prices: {
      gbp: { priceMinor: 1000n, taxInclusive: true, micros: 10_000_000n },
      usd: { priceMinor: 1300n, taxInclusive: false, micros: 10_000_000n },
    },
  },
  {
    key: 'big',
    label: 'Big',
    expiresAfterDays: null,
    prices: { gbp: { priceMinor: 9000n, taxInclusive: true, micros: 100_000_000n } },
  },
];

function json(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

describe('orgBalanceView: what the org is told (t-1219)', () => {
  const NOW = new Date('2026-12-09T12:00:00.000Z');

  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: 'en1',
      kind: 'ACTIVITY',
      amountMicros: -30n,
      balanceAfterMicros: 970n,
      activityKey: 'chat',
      operation: null,
      reason: 'Chat',
      occurredAt: new Date('2026-12-05T10:00:00.000Z'),
      lot: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      currency: 'gbp',
      balanceMicros: 1_240_000_000n,
    });
    mockPrisma.billingLot.findMany.mockResolvedValue([]);
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([row()]);
    mockPrepaidCharging.mockReturnValue(
      charging({ way: 'prepaid_unit', unit: UNIT, currencies: ['gbp'], reserveMicros: 500n })
    );
    mockResolveOrgPricing.mockResolvedValue(pricing({ packs: PACKS, unitValue: { gbp: 80_000n } }));
  });

  describe('what the balance is worth', () => {
    it('is worked out exactly at the price list’s display value: 1,240 units at £0.08 is 9,920 pence', async () => {
      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.worth).toEqual({
        currency: 'gbp',
        unitValueMicros: 80_000n,
        amountMinor: 9_920n,
      });
      expect(mockResolveOrgPricing).toHaveBeenCalledWith(ORG, NOW);
    });

    it('is worked out on what can be spent, not the counter: lots past their date are left out', async () => {
      mockPrisma.billingLot.aggregate.mockResolvedValue({
        _sum: { remainingMicros: 240_000_000n },
      });

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      // 1,000 units × £0.08 = £80.00.
      expect(view.worth?.amountMinor).toBe(8_000n);
    });

    it('rounds once, half away from zero, to the currency’s minor unit', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
        currency: 'gbp',
        balanceMicros: 62_500n,
      });

      // 0.0625 unit × £0.08 = £0.005 = 0.5 pence, rounded to 1.
      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).worth?.amountMinor).toBe(1n);
    });

    it('is worth nothing, never a negative sum, for a balance that is owed', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
        currency: 'gbp',
        balanceMicros: -3_000_000n,
      });

      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).worth?.amountMinor).toBe(0n);
    });

    it('is null for a balance held in money, however the price list is written', async () => {
      mockPrepaidCharging.mockReturnValue(charging({ way: 'prepaid_money' }));

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect('worth' in view).toBe(true);
      expect(view.worth).toBeNull();
    });

    it('is null when the price list has no display value in the org’s currency', async () => {
      mockResolveOrgPricing.mockResolvedValue(
        pricing({ packs: PACKS, unitValue: { usd: 90_000n } })
      );

      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).worth).toBeNull();
    });

    it('is null when no price list version has been published', async () => {
      mockResolveOrgPricing.mockResolvedValue(null);

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.worth).toBeNull();
      expect(view.packs).toEqual([]);
    });

    it('is not in the answer at all when the app turns it off: the key is absent, not null', async () => {
      mockPrepaidCharging.mockReturnValue(
        chargingWith(
          { showWorth: false },
          { way: 'prepaid_unit', unit: UNIT, currencies: ['gbp'], reserveMicros: 500n }
        )
      );

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect('worth' in view).toBe(false);
      expect(Object.keys(view)).not.toContain('worth');
      expect(json(view)).not.toContain('80000');
      expect(json(view)).not.toContain('9920');
    });

    it('is absent under a balance held in money too, when the app turns it off', async () => {
      mockPrepaidCharging.mockReturnValue(chargingWith({ showWorth: false }));

      expect('worth' in (await orgBalanceView(ORG, { limit: 10 }, NOW))).toBe(false);
    });
  });

  describe('a grant’s reason', () => {
    const grant = (reason: string | null = 'Goodwill for the outage') =>
      row({ kind: 'GRANT', activityKey: null, reason });

    it('is shown by default', async () => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([grant()]);

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.entries[0].reason).toBe('Goodwill for the outage');
    });

    it('is null, and nowhere in the answer, when the app turns it off', async () => {
      mockPrepaidCharging.mockReturnValue(chargingWith({ showGrantReason: false }));
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([grant()]);

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.entries[0].reason).toBeNull();
      expect(json(view)).not.toContain('outage');
    });

    it('does not hide the app’s own activity reason when only grants are turned off', async () => {
      mockPrepaidCharging.mockReturnValue(chargingWith({ showGrantReason: false }));

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.entries[0].reason).toBe('Chat');
    });

    it.each(['ADJUSTMENT', 'OFFLINE_PURCHASE', 'SHORTFALL_SETTLED'] as const)(
      'is still never shown on a %s, whatever the setting',
      async (kind) => {
        mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
          row({ kind, reason: 'Internal note' }),
        ]);

        const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

        expect(view.entries[0].reason).toBeNull();
      }
    );
  });

  describe('orgSeesReason', () => {
    it.each([
      ['ACTIVITY', true, true],
      ['ACTIVITY', false, true],
      ['ACTIVITY_REVERSED', false, true],
      ['GRANT', true, true],
      ['GRANT', false, false],
      ['ADJUSTMENT', true, false],
      ['USAGE', true, false],
    ] as const)('%s with showGrantReason %s is %s', (kind, show, expected) => {
      expect(orgSeesReason(kind, show)).toBe(expected);
    });
  });

  describe('when balance is low, and which sections', () => {
    it('starts at twice the stopping level when the app declared nothing', async () => {
      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.lowBalanceMicros).toBe(1_000n);
      expect(view.sections).toEqual(['balance', 'packs', 'topUp', 'activity']);
    });

    it('starts at the level the app declared', async () => {
      mockPrepaidCharging.mockReturnValue(chargingWith({ lowBalanceMicros: 7_777n }));

      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).lowBalanceMicros).toBe(7_777n);
    });

    it('is null when the app says never', async () => {
      mockPrepaidCharging.mockReturnValue(chargingWith({ lowBalanceMicros: null }));

      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).lowBalanceMicros).toBeNull();
    });

    it('lists the sections the app chose, in its order', async () => {
      mockPrepaidCharging.mockReturnValue(chargingWith({ sections: ['balance', 'activity'] }));

      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).sections).toEqual([
        'balance',
        'activity',
      ]);
    });

    it('hands over a copy of the sections, so the frozen setting cannot be changed through the answer', async () => {
      const declared = chargingWith({ sections: ['packs'] });
      mockPrepaidCharging.mockReturnValue(declared);

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);
      view.sections.push('balance');

      expect(declared.display?.sections).toEqual(['packs']);
    });
  });

  describe('belowReserve', () => {
    it.each([
      ['above the reserve', 970n, false],
      ['exactly the reserve', 500n, false],
      ['one under the reserve', 499n, true],
      ['nothing left', 0n, true],
    ])('is %s: %s', async (_name, balance, expected) => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
        currency: 'gbp',
        balanceMicros: balance,
      });

      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).belowReserve).toBe(expected);
    });

    it('counts what can be spent: a balance only lapsed lots hold is below the reserve', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
        currency: 'gbp',
        balanceMicros: 900n,
      });
      mockPrisma.billingLot.aggregate.mockResolvedValue({ _sum: { remainingMicros: 800n } });

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.balanceMicros).toBe(100n);
      expect(view.belowReserve).toBe(true);
    });
  });

  describe('an org the app exempts from charging', () => {
    beforeEach(() => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
        currency: 'gbp',
        balanceMicros: 0n,
      });
    });

    it('is told neither that work is paused nor that its balance is low, though the balance is empty', async () => {
      mockPrepaidCharging.mockReturnValue(
        charging({ exempt: ({ orgId }) => orgId === ORG, reserveMicros: 500n })
      );

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.balanceMicros).toBe(0n);
      expect(view.belowReserve).toBe(false);
      expect(view.lowBalanceMicros).toBeNull();
    });

    it('is told both for an org that is charged, on the same empty balance', async () => {
      mockPrepaidCharging.mockReturnValue(
        charging({
          exempt: ({ orgId }) => orgId === 'cmsomeotherorg000000000',
          reserveMicros: 500n,
        })
      );

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.belowReserve).toBe(true);
      expect(view.lowBalanceMicros).toBe(1_000n);
    });
  });

  describe('where an entry’s balance came from', () => {
    it('names the plan and period for an allowance, and nothing of a payment', async () => {
      const periodStart = new Date('2026-12-01T00:00:00.000Z');
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
        row({
          kind: 'ALLOWANCE',
          lot: { kind: 'ALLOWANCE', planKey: 'pro', periodStart, payment: null },
        }),
      ]);

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.entries[0].source).toEqual({
        lotKind: 'ALLOWANCE',
        planKey: 'pro',
        periodStart,
        packKey: null,
        topUp: false,
        paidMinor: null,
        taxMinor: null,
        currency: null,
      });
    });

    it('names the pack, what was paid and the tax, and whether automatic top-up bought it, for a pack', async () => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
        row({
          kind: 'PURCHASE',
          lot: {
            kind: 'PURCHASE',
            planKey: null,
            periodStart: null,
            payment: {
              packKey: 'starter',
              topUp: true,
              amountMinor: 1000n,
              taxMinor: 200n,
              currency: 'gbp',
            },
          },
        }),
      ]);

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.entries[0].source).toEqual({
        lotKind: 'PURCHASE',
        planKey: null,
        periodStart: null,
        packKey: 'starter',
        topUp: true,
        paidMinor: 1000n,
        taxMinor: 200n,
        currency: 'gbp',
      });
    });

    it('is null for an entry with no lot', async () => {
      expect((await orgBalanceView(ORG, { limit: 10 }, NOW)).entries[0].source).toBeNull();
    });

    it('is read with the lot and its payment, and never a price, a money value, a reference or a refund', async () => {
      await orgBalanceView(ORG, { limit: 10 }, NOW);

      const select = (
        mockPrisma.billingLedgerEntry.findMany.mock.calls[0][0] as {
          select: { lot: { select: Record<string, unknown> } };
        }
      ).select.lot.select;
      expect(Object.keys(select).sort()).toEqual(['kind', 'payment', 'periodStart', 'planKey']);
      expect(
        Object.keys((select.payment as { select: Record<string, true> }).select).sort()
      ).toEqual(['amountMinor', 'currency', 'packKey', 'taxMinor', 'topUp']);
    });
  });

  describe('the packs on sale', () => {
    it('are the price list’s, in the org’s currency, leaving out a pack with no price in it', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
        currency: 'usd',
        balanceMicros: 1n,
      });
      mockOrgCurrency.mockResolvedValue('usd');

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.packs).toEqual([
        {
          key: 'starter',
          label: 'Starter',
          currency: 'usd',
          priceMinor: 1300n,
          taxInclusive: false,
          micros: 10_000_000n,
          expiresAfterDays: 365,
        },
      ]);
    });

    it('carry a pack’s own price, tax basis and expiry, and a null expiry for never', async () => {
      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(
        view.packs?.map((p) => [p.key, p.priceMinor, p.taxInclusive, p.expiresAfterDays])
      ).toEqual([
        ['starter', 1000n, true, 365],
        ['big', 9000n, true, null],
      ]);
      expect(mockOrgCurrency).toHaveBeenCalledWith(
        ORG,
        expect.objectContaining({ way: 'prepaid_unit' })
      );
    });

    it('are null, with the failure logged, when the price list cannot be read; the balance is still answered', async () => {
      mockResolveOrgPricing.mockRejectedValue(new Error('price book down'));

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.packs).toBeNull();
      expect(view.worth).toBeNull();
      expect(view.balanceMicros).toBe(1_240_000_000n);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('could not read the org'),
        { orgId: ORG, error: 'price book down' }
      );
    });

    it('log a thrown value that is not an Error as its text', async () => {
      mockOrgCurrency.mockRejectedValue('plain string');

      const view = await orgBalanceView(ORG, { limit: 10 }, NOW);

      expect(view.packs).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.any(String), {
        orgId: ORG,
        error: 'plain string',
      });
    });
  });

  it('carries none of the price list’s pricing, whatever the version holds', async () => {
    const text = json(await orgBalanceView(ORG, { limit: 10 }, NOW));

    for (const sentinel of ['4321', '777777', 'markupBps', 'microsPerUsd', 'premium', 'tiers']) {
      expect(text).not.toContain(sentinel);
    }
  });
});

/** Both reads of the app's choice agree, as they do outside a test. */
function appChooses(choice: AiCharging): void {
  mockPrepaidCharging.mockReturnValue(choice);
  mockAiCharging.mockReturnValue(choice);
}

describe('staffBalanceView: the additions (t-1219)', () => {
  const NOW = new Date('2026-12-09T12:00:00.000Z');
  const account = {
    currency: 'gbp',
    balanceMicros: 1_240_000_000n,
    chargedThrough: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  beforeEach(() => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(account);
    mockPrisma.billingLot.findMany.mockResolvedValue([{ id: 'lot1' }]);
    mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([]);
  });

  it('answers how the app charges, a copy of its unit, the reserve and whether the org sees a grant’s reason', async () => {
    appChooses(chargingWith({ showGrantReason: false }, { way: 'prepaid_unit', unit: UNIT }));

    const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

    expect(view).toMatchObject({
      way: 'prepaid_unit',
      unit: UNIT,
      reserveMicros: 500n,
      orgSeesGrantReason: false,
    });
    expect(view.unit).not.toBe(UNIT);
  });

  it('says the org sees a grant’s reason by default', async () => {
    expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).orgSeesGrantReason).toBe(true);
  });

  describe('under postpaid', () => {
    beforeEach(() => {
      mockPrepaidCharging.mockReturnValue(null);
      mockAiCharging.mockReturnValue(charging({ way: 'postpaid' }));
    });

    it('answers the account and the entries instead of refusing, with no lots and no worth', async () => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([{ id: 'u1' }]);

      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(view.way).toBe('postpaid');
      expect(view.unit).toBeNull();
      expect(view.lots).toEqual([]);
      expect(view.worth).toBeNull();
      expect(view.account).toEqual(account);
      expect(view.currency).toBe('gbp');
      expect(view.entries.map((e) => e.id)).toEqual(['u1']);
    });

    it('does not read lots, or the price list for packs, there being none', async () => {
      await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(mockPrisma.billingLot.findMany).not.toHaveBeenCalled();
      expect(mockResolveOrgPricing).not.toHaveBeenCalled();
    });

    it('prices an org with no account yet in the app’s first currency', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);

      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).currency).toBe('gbp');
    });

    it('has no currency when the app declares none and there is no account', async () => {
      mockAiCharging.mockReturnValue(charging({ way: 'postpaid', currencies: [] }));
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);

      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).currency).toBeNull();
    });

    it('does not aggregate lapsed lots, there being none', async () => {
      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(mockPrisma.billingLot.aggregate).not.toHaveBeenCalled();
      expect(view.spendableMicros).toBe(1_240_000_000n);
    });
  });

  describe('what can be spent', () => {
    beforeEach(() => {
      appChooses(charging({ way: 'prepaid_unit', unit: UNIT, currencies: ['gbp'] }));
      mockResolveOrgPricing.mockResolvedValue(pricing({ unitValue: { gbp: 80_000n } }));
    });

    it('is the counter less the lots past their date that no writer has lapsed yet', async () => {
      mockPrisma.billingLot.aggregate.mockResolvedValue({
        _sum: { remainingMicros: 240_000_000n },
      });

      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(view.spendableMicros).toBe(1_000_000_000n);
      // The raw counter stays what it is.
      expect(view.account?.balanceMicros).toBe(1_240_000_000n);
      expect(mockPrisma.billingLot.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { orgId: ORG, remainingMicros: { gt: 0n }, expiresAt: { lte: NOW } },
        })
      );
    });

    it('is the whole counter when no lot has lapsed', async () => {
      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).spendableMicros).toBe(1_240_000_000n);
    });

    it('is nothing for an org with no account yet', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);

      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).spendableMicros).toBe(0n);
    });

    it('is what the worth is worked out on, not the raw counter', async () => {
      mockPrisma.billingLot.aggregate.mockResolvedValue({
        _sum: { remainingMicros: 240_000_000n },
      });

      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      // 1,000,000,000 micros at 80,000 per unit, against 9,920 for the whole counter.
      expect(view.worth?.amountMinor).toBeLessThan(9_920n);
      expect(view.worth?.amountMinor).toBe(8_000n);
    });
  });

  describe('what the balance is worth', () => {
    beforeEach(() => {
      appChooses(charging({ way: 'prepaid_unit', unit: UNIT, currencies: ['gbp'] }));
      mockResolveOrgPricing.mockResolvedValue(pricing({ unitValue: { gbp: 80_000n } }));
    });

    it('is worked out on the account’s counter at the display value', async () => {
      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(view.worth).toEqual({
        currency: 'gbp',
        unitValueMicros: 80_000n,
        amountMinor: 9_920n,
      });
    });

    it('is worked out for an org with no account yet as nothing, in the currency it would buy in', async () => {
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);

      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(view.currency).toBe('gbp');
      expect(view.worth).toEqual({ currency: 'gbp', unitValueMicros: 80_000n, amountMinor: 0n });
    });

    it('is still shown to staff when the app turns it off for the org', async () => {
      appChooses(
        chargingWith({ showWorth: false }, { way: 'prepaid_unit', unit: UNIT, currencies: ['gbp'] })
      );

      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).worth?.amountMinor).toBe(9_920n);
    });

    it('is null for a balance held in money', async () => {
      appChooses(charging({ way: 'prepaid_money' }));

      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).worth).toBeNull();
    });
  });

  describe('what each call cost the platform', () => {
    const entry = (id: string, costLogId: string | null) => ({ id, markupBps: 1500, costLogId });

    it('is the cost row’s total in US dollars to six places, read in one query for the whole page', async () => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([
        entry('a', 'c1'),
        entry('b', 'c2'),
        entry('c', null),
      ]);
      mockPrisma.aiCostLog.findMany.mockResolvedValue([
        { id: 'c1', totalCostUsd: 0.0123456 },
        { id: 'c2', totalCostUsd: 2 },
      ]);

      const view = await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(mockPrisma.aiCostLog.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.aiCostLog.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['c1', 'c2'] } },
        select: { id: true, totalCostUsd: true },
      });
      expect(view.entries.map((e) => [e.id, e.costUsd])).toEqual([
        ['a', '0.012346'],
        ['b', '2.000000'],
        ['c', null],
      ]);
    });

    it('is null for an entry whose cost row has been pruned', async () => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([entry('a', 'gone')]);
      mockPrisma.aiCostLog.findMany.mockResolvedValue([]);

      expect((await staffBalanceView(ORG, { limit: 5 }, NOW)).entries[0].costUsd).toBeNull();
    });

    it('is not asked for at all when no entry names a cost row', async () => {
      mockPrisma.billingLedgerEntry.findMany.mockResolvedValue([entry('a', null)]);

      await staffBalanceView(ORG, { limit: 5 }, NOW);

      expect(mockPrisma.aiCostLog.findMany).not.toHaveBeenCalled();
    });
  });

  describe('one kind of movement', () => {
    it('lists only the kinds asked for', async () => {
      await staffBalanceView(ORG, { limit: 5, kinds: ['GRANT', 'ADJUSTMENT'] }, NOW);

      expect(mockPrisma.billingLedgerEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { orgId: ORG, kind: { in: ['GRANT', 'ADJUSTMENT'] } } })
      );
    });

    it('lists every kind for an empty filter, as for none', async () => {
      await staffBalanceView(ORG, { limit: 5, kinds: [] }, NOW);

      expect(mockPrisma.billingLedgerEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { orgId: ORG } })
      );
    });
  });

  it('reads each lot with its pack payment: paid, tax, refunded, disputed, and a failed refund’s mark (t-1232)', async () => {
    await staffBalanceView(ORG, { limit: 5 }, NOW);

    const select = (
      mockPrisma.billingLot.findMany.mock.calls[0][0] as {
        select: { payment: { select: Record<string, true> } };
      }
    ).select;
    expect(Object.keys(select.payment.select).sort()).toEqual(
      [
        'amountMinor',
        'currency',
        'dispute',
        'disputeAppliedAt',
        'id',
        'packKey',
        'refundFailedAt',
        'refundFailedMicros',
        'refundFailedMinor',
        'refundedMinor',
        'status',
        'taxMinor',
        'topUp',
        'updatedAt',
      ].sort()
    );
  });
});
