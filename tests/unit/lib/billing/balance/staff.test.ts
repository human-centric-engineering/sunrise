/**
 * Unit Tests: lib/billing/balance/staff.ts (§144 t-1216)
 *
 * Prisma, the account lock, the app's charging choice and the tenant scope are
 * mocked; `BalanceError`, `entryLabel` and the view mapping are real. Pins:
 * what each staff act asks the ledger to write, what each refuses, and that
 * the org-facing read never carries pricing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import type { AiCharging } from '@/lib/billing/ai-charging';

const mockPrisma = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgBillingAccount: { findUnique: vi.fn() },
  billingLot: { findMany: vi.fn(), aggregate: vi.fn() },
  billingLedgerEntry: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLedger = vi.hoisted(() => ({
  credit: vi.fn(),
  draw: vi.fn(),
  balanceMicros: 0n,
  account: { currency: null as string | null },
  tx: { orgBillingAccount: { update: vi.fn() } },
}));
const mockWithAccountLock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger', () => ({
  withAccountLock: mockWithAccountLock,
  AccountOrgMissingError: class AccountOrgMissingError extends Error {},
}));

const mockPrepaidCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/gate', () => ({ prepaidCharging: mockPrepaidCharging }));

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
  recordOfflinePurchase,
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

  describe.each(acts)('%s', (_name, act) => {
    it('refuses NOT_PREPAID naming "AI charging is off" when the app chose no way, and takes no lock', async () => {
      mockPrepaidCharging.mockReturnValue(null);
      mockAiCharging.mockReturnValue(null);

      const error = await refusal(act());

      expect(error.code).toBe('NOT_PREPAID');
      expect(error.message).toMatch(/AI charging is off/);
      expect(mockWithAccountLock).not.toHaveBeenCalled();
    });

    it('refuses NOT_PREPAID naming postpaid when the app bills after the period', async () => {
      mockPrepaidCharging.mockReturnValue(null);
      mockAiCharging.mockReturnValue(charging({ way: 'postpaid' }));

      const error = await refusal(act());

      expect(error.code).toBe('NOT_PREPAID');
      expect(error.message).toMatch(/postpaid/);
      expect(error.message).not.toMatch(/AI charging is off/);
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
      ['amountMicros', 'balanceAfterMicros', 'id', 'kind', 'label', 'occurredAt', 'reason'].sort()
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

  it.each(['GRANT', 'ADJUSTMENT', 'OFFLINE_PURCHASE', 'SHORTFALL_SETTLED'])(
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
    expect(view.currency).toBeNull();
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
