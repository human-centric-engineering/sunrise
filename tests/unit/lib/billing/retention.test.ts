/**
 * Unit Tests: how long an erased org's financial records are kept (§144
 * t-1230)
 *
 * The real registration (`lib/billing/retention.ts`), read through the real
 * billing init gate (`lib/billing/plans.ts`), and the real retention job
 * (`pruneDetachedFinancialRecords`) over a mocked Prisma; the app's init comes
 * from a mocked `lib/app/billing.ts`. Pins: with nothing declared the cutoff
 * is seven years, exactly as before; a declared period moves it both ways and
 * does not need a prepaid way; an invalid period is refused and rolled back;
 * a failed init deletes nothing.
 *
 * @see lib/billing/retention.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const mockDb = vi.hoisted(() => ({
  billingLedgerEntry: { findMany: vi.fn(), deleteMany: vi.fn() },
  billingLot: { findMany: vi.fn(), deleteMany: vi.fn() },
  billingPayment: { findMany: vi.fn(), deleteMany: vi.fn() },
  billingPaymentReversal: { findMany: vi.fn(), deleteMany: vi.fn() },
  topUpConsent: { findMany: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockDb }));

vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

import { initAppBilling } from '@/lib/app/billing';
import { setAiCharging, type AiChargingDefinition } from '@/lib/billing/ai-charging';
import { pruneDetachedFinancialRecords } from '@/lib/billing/balance/expiry';
import {
  __resetBillingPlansForTests,
  aiCharging,
  billingPlansFailed,
  financialRecordRetentionYears,
} from '@/lib/billing/plans';
import {
  DEFAULT_FINANCIAL_RECORD_RETENTION_YEARS,
  MAX_FINANCIAL_RECORD_RETENTION_YEARS,
  setFinancialRecordRetention,
  type FinancialRecordRetentionDefinition,
} from '@/lib/billing/retention';
import { __resetEntitlementRegistryForTests } from '@/lib/tenancy/entitlements';

const NOW = new Date('2026-12-07T10:00:00.000Z');

const CREDITS: AiChargingDefinition = {
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp'],
  rule: 'cost_plus_markup',
};

function appRegisters(body: () => void) {
  vi.mocked(initAppBilling).mockImplementation(body);
}

/**
 * The cutoff the job asks each of its four tables for, as an ISO date: a
 * consent's by when it ended, and by when it was agreed when it has no end
 * (t-1236).
 */
async function cutoffOfRun(): Promise<string[]> {
  await pruneDetachedFinancialRecords(NOW);
  const consents = mockDb.topUpConsent.findMany.mock.calls[0]?.[0].where.OR;
  return [
    mockDb.billingLedgerEntry.findMany.mock.calls[0]?.[0].where.createdAt.lt,
    mockDb.billingLot.findMany.mock.calls[0]?.[0].where.createdAt.lt,
    mockDb.billingPayment.findMany.mock.calls[0]?.[0].where.createdAt.lt,
    consents?.[0].endedAt.lt,
    consents?.[1].agreedAt.lt,
  ].map((date: Date) => date.toISOString());
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetBillingPlansForTests();
  __resetEntitlementRegistryForTests();
  vi.mocked(initAppBilling).mockImplementation(() => {});
  mockDb.billingLedgerEntry.findMany.mockResolvedValue([]);
  mockDb.billingLot.findMany.mockResolvedValue([]);
  mockDb.billingLot.deleteMany.mockResolvedValue({ count: 0 });
  mockDb.billingPayment.findMany.mockResolvedValue([]);
  mockDb.billingPayment.deleteMany.mockResolvedValue({ count: 0 });
  mockDb.billingPaymentReversal.findMany.mockResolvedValue([]);
  mockDb.billingPaymentReversal.deleteMany.mockResolvedValue({ count: 0 });
  mockDb.topUpConsent.findMany.mockResolvedValue([]);
  mockDb.topUpConsent.deleteMany.mockResolvedValue({ count: 0 });
});

describe('the retention period at rest', () => {
  it('is seven years with nothing declared, and the cutoff is seven years back, as before', async () => {
    appRegisters(() => setAiCharging(CREDITS));

    expect(DEFAULT_FINANCIAL_RECORD_RETENTION_YEARS).toBe(7);
    expect(financialRecordRetentionYears()).toBe(7);
    expect(await cutoffOfRun()).toEqual(
      Array.from({ length: 5 }, () => '2019-12-07T10:00:00.000Z')
    );
  });
});

describe('setFinancialRecordRetention', () => {
  it.each([
    ['longer', 10, '2016-12-07T10:00:00.000Z'],
    ['shorter', 3, '2023-12-07T10:00:00.000Z'],
  ])('moves the job’s cutoff to a %s period the app declares', async (_label, years, at) => {
    appRegisters(() => {
      setAiCharging(CREDITS);
      setFinancialRecordRetention({ years });
    });

    expect(financialRecordRetentionYears()).toBe(years);
    expect(await cutoffOfRun()).toEqual([at, at, at, at, at]);
  });

  it('does not need a way to charge to be declared, nor a prepaid one', () => {
    appRegisters(() => setFinancialRecordRetention({ years: 10 }));
    expect(aiCharging()).toBeNull();
    expect(financialRecordRetentionYears()).toBe(10);
  });

  it('takes the last declaration when the app declares twice', () => {
    appRegisters(() => {
      setFinancialRecordRetention({ years: 10 });
      setFinancialRecordRetention({ years: 8 });
    });
    expect(financialRecordRetentionYears()).toBe(8);
  });

  it(`accepts 1 and ${MAX_FINANCIAL_RECORD_RETENTION_YEARS} years`, () => {
    appRegisters(() => setFinancialRecordRetention({ years: 1 }));
    expect(financialRecordRetentionYears()).toBe(1);
    __resetBillingPlansForTests();
    appRegisters(() =>
      setFinancialRecordRetention({ years: MAX_FINANCIAL_RECORD_RETENTION_YEARS })
    );
    expect(financialRecordRetentionYears()).toBe(100);
  });

  it.each([
    ['zero', { years: 0 }],
    ['a fraction', { years: 6.5 }],
    ['more than 100', { years: 101 }],
    ['a string', { years: '7' }],
    ['nothing', null],
  ])('refuses %s at init, rolling back what the init registered', async (_label, definition) => {
    appRegisters(() => {
      setAiCharging(CREDITS);
      // Deliberately unchecked: an init written in JavaScript can pass anything.
      setFinancialRecordRetention(definition as unknown as FinancialRecordRetentionDefinition);
    });

    expect(billingPlansFailed()).toBe(true);
    expect(aiCharging()).toBeNull();
    expect(financialRecordRetentionYears()).toBe(7);
  });

  it('is rolled back when the init throws after declaring it', () => {
    appRegisters(() => {
      setFinancialRecordRetention({ years: 2 });
      throw new Error('the app’s init broke after declaring');
    });

    expect(billingPlansFailed()).toBe(true);
    expect(financialRecordRetentionYears()).toBe(7);
  });
});

describe('a failed billing init', () => {
  it('deletes nothing that run, rather than fall back to a period the app did not mean', async () => {
    appRegisters(() => {
      setAiCharging(CREDITS);
      setFinancialRecordRetention({ years: 30 });
      throw new Error('the app’s init broke');
    });

    await expect(pruneDetachedFinancialRecords(NOW)).resolves.toEqual({
      entriesDeleted: 0,
      lotsDeleted: 0,
      paymentsDeleted: 0,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });

    expect(mockDb.billingLedgerEntry.findMany).not.toHaveBeenCalled();
    expect(mockDb.billingLedgerEntry.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.billingLot.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.billingPayment.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.topUpConsent.deleteMany).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('no financial record was deleted this run')
    );
  });
});
