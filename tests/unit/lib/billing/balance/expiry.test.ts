/**
 * Unit Tests: plan allowances, lots lapsing and the end of a detached record
 * (§144 t-1216)
 *
 * The hourly per-org `balanceExpiry` job makes the org's plan allowance for the
 * period it is in (once) and counts the lots due to lapse; the system job
 * `pruneDetachedFinancialRecords` deletes an erased org's records after the
 * retention period. The ledger is faked at `withAccountLock`: the lock's own
 * lapse-then-write order is the ledger's tests.
 *
 * @see lib/billing/balance/expiry.ts
 * @see .context/billing/prepaid-balances.md#expiry
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: {
    orgBillingSubscription: { findUnique: vi.fn() },
    orgBillingAccount: { findUnique: vi.fn() },
    billingLot: {
      findFirst: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    billingLedgerEntry: { findMany: vi.fn(), deleteMany: vi.fn() },
    billingPayment: { findMany: vi.fn(), deleteMany: vi.fn() },
    billingPaymentReversal: { findMany: vi.fn(), deleteMany: vi.fn() },
    topUpConsent: { findMany: vi.fn(), deleteMany: vi.fn() },
  },
  withAccountLock: vi.fn(),
  credit: vi.fn(),
  txFindFirst: vi.fn(),
  prepaidCharging: vi.fn(),
  isExemptOrg: vi.fn(),
  aiCharging: vi.fn(),
  billingPlansFailed: vi.fn(),
  retentionYears: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  resolveOrgPricing: vi.fn(),
  orgIdForCall: vi.fn(),
}));

vi.mock('@/lib/db/client', () => ({ prisma: mocks.db }));
vi.mock('@/lib/billing/balance/ledger', () => ({ withAccountLock: mocks.withAccountLock }));
vi.mock('@/lib/billing/balance/gate', () => ({
  prepaidCharging: mocks.prepaidCharging,
  isExemptOrg: mocks.isExemptOrg,
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: mocks.aiCharging,
  billingPlansFailed: mocks.billingPlansFailed,
  financialRecordRetentionYears: mocks.retentionYears,
}));
vi.mock('@/lib/logging', () => ({ logger: mocks.logger }));
vi.mock('@/lib/billing/price-book', () => ({
  resolveOrgPricing: mocks.resolveOrgPricing,
  balanceKeyOf: () => 'unit',
}));
vi.mock('@/lib/tenancy/context', () => ({ orgIdForCall: mocks.orgIdForCall }));

import type { AiCharging } from '@/lib/billing/ai-charging';
import {
  RETENTION_BATCH,
  allowancePeriodOf,
  balanceExpiry,
  ensurePlanAllowance,
  pruneDetachedFinancialRecords,
  utcMonthPeriod,
} from '@/lib/billing/balance/expiry';
import { uniqueViolationError } from '@/tests/helpers/prisma-errors';

const ORG = 'cmorg0000000000000000orga';
const NOW = new Date('2026-12-07T10:00:00.000Z');
const DEC_START = new Date('2026-12-01T00:00:00.000Z');
const JAN_START = new Date('2027-01-01T00:00:00.000Z');
const VERSION_ID = 'pbv-3';

function chargingFor(): AiCharging {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp', 'usd'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    topUpMaximumIncludesTax: true,
    exempt: () => false,
  };
}

/** The ledger as `withAccountLock` hands it to the callback. */
const fakeLedger = {
  credit: mocks.credit,
  tx: { billingLot: { findFirst: mocks.txFindFirst } },
  lapsedLots: 0,
};

/** An org on a hand-assigned plan with an allowance, in the one state that makes a lot. */
function seedAllowance(
  options: {
    amount?: bigint;
    subscription?: Record<string, unknown>;
  } = {}
): AiCharging {
  const charging = chargingFor();
  mocks.prepaidCharging.mockReturnValue(charging);
  mocks.db.orgBillingSubscription.findUnique.mockResolvedValue({
    planKey: 'pro',
    status: 'ACTIVE',
    providerLive: false,
    periodStart: null,
    periodEnd: null,
    ...options.subscription,
  });
  mocks.resolveOrgPricing.mockResolvedValue({
    version: {
      id: VERSION_ID,
      content: {
        planAllowances: {
          pro: { unit: options.amount ?? 500_000_000n, gbp: 111n, usd: 222n },
          free: { unit: 0n },
          legacy: { gbp: 333n },
        },
      },
    },
  });
  return charging;
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeLedger.lapsedLots = 0;
  mocks.prepaidCharging.mockReturnValue(null);
  mocks.isExemptOrg.mockReturnValue(false);
  mocks.aiCharging.mockReturnValue(null);
  mocks.orgIdForCall.mockReturnValue(ORG);
  mocks.resolveOrgPricing.mockResolvedValue(null);
  mocks.db.orgBillingSubscription.findUnique.mockResolvedValue(null);
  mocks.db.orgBillingAccount.findUnique.mockResolvedValue(null);
  mocks.db.billingLot.findFirst.mockResolvedValue(null);
  mocks.db.billingLot.count.mockResolvedValue(0);
  mocks.db.billingLot.findMany.mockResolvedValue([]);
  mocks.db.billingPayment.findMany.mockResolvedValue([]);
  mocks.db.billingPayment.deleteMany.mockResolvedValue({ count: 0 });
  mocks.db.billingPaymentReversal.findMany.mockResolvedValue([]);
  mocks.db.billingPaymentReversal.deleteMany.mockResolvedValue({ count: 0 });
  mocks.db.billingLot.deleteMany.mockResolvedValue({ count: 0 });
  mocks.db.billingLedgerEntry.findMany.mockResolvedValue([]);
  mocks.db.billingLedgerEntry.deleteMany.mockResolvedValue({ count: 0 });
  mocks.db.topUpConsent.findMany.mockResolvedValue([]);
  mocks.db.topUpConsent.deleteMany.mockResolvedValue({ count: 0 });
  mocks.txFindFirst.mockResolvedValue(null);
  mocks.credit.mockResolvedValue({ lotId: 'lot-1', entries: [] });
  mocks.withAccountLock.mockImplementation(
    (_orgId: string, fn: (ledger: typeof fakeLedger) => Promise<unknown>) => fn(fakeLedger)
  );
});

describe('utcMonthPeriod', () => {
  it('is the UTC calendar month holding the date', () => {
    expect(utcMonthPeriod(NOW)).toEqual({ start: DEC_START, end: JAN_START });
  });

  it('puts the first instant of a month in that month, and the last in the one before', () => {
    expect(utcMonthPeriod(new Date('2027-01-01T00:00:00.000Z')).start).toEqual(JAN_START);
    expect(utcMonthPeriod(new Date('2026-12-31T23:59:59.999Z'))).toEqual({
      start: DEC_START,
      end: JAN_START,
    });
  });

  it('rolls December into January of the next year, and handles a short month', () => {
    expect(utcMonthPeriod(new Date('2027-02-15T00:00:00Z'))).toEqual({
      start: new Date('2027-02-01T00:00:00.000Z'),
      end: new Date('2027-03-01T00:00:00.000Z'),
    });
  });
});

describe('allowancePeriodOf', () => {
  const providerPeriod = {
    providerLive: true,
    periodStart: new Date('2026-11-20T00:00:00.000Z'),
    periodEnd: new Date('2026-12-20T00:00:00.000Z'),
  };

  it('is the provider’s period while the provider holds a live subscription and it is current', () => {
    expect(allowancePeriodOf(providerPeriod, NOW)).toEqual({
      start: providerPeriod.periodStart,
      end: providerPeriod.periodEnd,
    });
  });

  it('is the UTC month for a plan assigned by hand, whatever dates it carries', () => {
    expect(allowancePeriodOf({ ...providerPeriod, providerLive: false }, NOW)).toEqual({
      start: DEC_START,
      end: JAN_START,
    });
  });

  it.each([
    ['no period start', { periodStart: null }],
    ['no period end', { periodEnd: null }],
    ['a period that has ended', { periodEnd: new Date('2026-12-05T00:00:00.000Z') }],
    ['a period ending at this instant', { periodEnd: NOW }],
    ['a period that has not started', { periodStart: new Date('2026-12-08T00:00:00.000Z') }],
  ])(
    'answers no period with %s, rather than the month: that would be a second allowance',
    (_label, override) => {
      expect(allowancePeriodOf({ ...providerPeriod, ...override }, NOW)).toBeNull();
    }
  );

  it('uses a provider period that starts at this very instant', () => {
    const period = { ...providerPeriod, periodStart: NOW };

    expect(allowancePeriodOf(period, NOW)).toEqual({ start: NOW, end: period.periodEnd });
  });
});

describe('ensurePlanAllowance', () => {
  it('makes no allowance while a provider period has ended and the renewal has not arrived', async () => {
    seedAllowance({
      subscription: {
        providerLive: true,
        periodStart: new Date('2026-11-15T10:00:00.000Z'),
        periodEnd: new Date('2026-12-07T10:00:00.000Z'),
      },
    });

    await expect(ensurePlanAllowance(ORG, new Date('2026-12-07T10:30:00.000Z'))).resolves.toBe(
      false
    );
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('makes nothing at rest, and reads nothing', async () => {
    mocks.prepaidCharging.mockReturnValue(null);

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.db.orgBillingSubscription.findUnique).not.toHaveBeenCalled();
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('makes nothing for an exempt org, and reads nothing', async () => {
    const charging = seedAllowance();
    mocks.isExemptOrg.mockReturnValue(true);

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);

    expect(mocks.isExemptOrg).toHaveBeenCalledWith(charging, ORG);
    expect(mocks.db.orgBillingSubscription.findUnique).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('makes nothing for an org with no subscription', async () => {
    seedAllowance();
    mocks.db.orgBillingSubscription.findUnique.mockResolvedValue(null);

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('makes nothing for an org on no plan', async () => {
    seedAllowance({ subscription: { planKey: null } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it.each(['ENDED', 'INCOMPLETE'])('makes nothing for a %s subscription', async (status) => {
    seedAllowance({ subscription: { status } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.db.billingLot.findFirst).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it.each(['ACTIVE', 'PAST_DUE'])('makes the lot for a %s subscription', async (status) => {
    seedAllowance({ subscription: { status } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(true);
    expect(mocks.credit).toHaveBeenCalledTimes(1);
  });

  it('makes nothing when the period’s lot already exists, and prices nothing', async () => {
    seedAllowance();
    mocks.db.billingLot.findFirst.mockResolvedValue({ id: 'lot-existing' });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);

    // Asked for this org's allowance for this period start, whatever its plan (t-1243).
    expect(mocks.db.billingLot.findFirst).toHaveBeenCalledWith({
      where: { orgId: ORG, kind: 'ALLOWANCE', periodStart: DEC_START },
      select: { id: true },
    });
    expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('makes nothing when no price book version is published', async () => {
    seedAllowance();
    mocks.resolveOrgPricing.mockResolvedValue(null);

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('makes nothing when the version has no allowance for the plan', async () => {
    seedAllowance({ subscription: { planKey: 'unlisted' } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('makes nothing when the plan’s allowance is not in the app’s unit', async () => {
    // `legacy` lists an amount in gbp only, which is no balance's key.
    seedAllowance({ subscription: { planKey: 'legacy' } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('makes nothing for an allowance of zero', async () => {
    seedAllowance({ subscription: { planKey: 'free' } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('makes one ALLOWANCE lot for the UTC month, priced by the version at the period start', async () => {
    seedAllowance();

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(true);

    // Priced as of the period's start, not as of now.
    expect(mocks.resolveOrgPricing).toHaveBeenCalledWith(ORG, DEC_START);
    expect(mocks.withAccountLock).toHaveBeenCalledWith(ORG, expect.any(Function), NOW);
    expect(mocks.credit).toHaveBeenCalledTimes(1);
    expect(mocks.credit).toHaveBeenCalledWith(
      'ALLOWANCE',
      'ALLOWANCE',
      500_000_000n,
      {
        planKey: 'pro',
        periodStart: DEC_START,
        expiresAt: JAN_START,
        priceBookVersionId: VERSION_ID,
      },
      { priceBookVersionId: VERSION_ID }
    );
  });

  it('takes the allowance in the app’s unit, never an amount the version lists in a currency', async () => {
    seedAllowance({ amount: 444n });

    await ensurePlanAllowance(ORG, NOW);

    expect(mocks.credit.mock.calls[0]?.[2]).toBe(444n);
    expect(mocks.db.orgBillingAccount.findUnique).not.toHaveBeenCalled();
  });

  it('makes the lot for the provider’s period, and prices it as of that period’s start', async () => {
    const periodStart = new Date('2026-11-20T00:00:00.000Z');
    const periodEnd = new Date('2026-12-20T00:00:00.000Z');
    seedAllowance({ subscription: { providerLive: true, periodStart, periodEnd } });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(true);

    expect(mocks.db.billingLot.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: ORG, kind: 'ALLOWANCE', periodStart } })
    );
    expect(mocks.resolveOrgPricing).toHaveBeenCalledWith(ORG, periodStart);
    expect(mocks.credit).toHaveBeenCalledWith(
      'ALLOWANCE',
      'ALLOWANCE',
      500_000_000n,
      expect.objectContaining({ periodStart, expiresAt: periodEnd }),
      expect.anything()
    );
  });

  it('makes no second allowance in a period when the org changes plan mid-period (t-1243)', async () => {
    // The provider keeps the period's start across a plan change, so the
    // org's Basic lot for this period is the one found: Pro's waits for the
    // next period, and switching back mints nothing either.
    const periodStart = new Date('2026-11-20T00:00:00.000Z');
    const periodEnd = new Date('2026-12-20T00:00:00.000Z');
    seedAllowance({ subscription: { providerLive: true, periodStart, periodEnd } });
    const basicLot = { id: 'lot-basic', planKey: 'basic', periodStart };
    mocks.db.billingLot.findFirst.mockImplementation(
      ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          where.orgId === ORG &&
            where.periodStart === periodStart &&
            (where.planKey === undefined || where.planKey === 'basic')
            ? basicLot
            : null
        )
    );

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);

    expect(mocks.withAccountLock).not.toHaveBeenCalled();
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('a second call, with the lot now made, makes none and credits nothing more', async () => {
    seedAllowance();
    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(true);
    mocks.db.billingLot.findFirst.mockResolvedValue({ id: 'lot-1' });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);

    expect(mocks.credit).toHaveBeenCalledTimes(1);
  });

  it('checks again under the lock, and credits nothing when another run made it meanwhile', async () => {
    seedAllowance();
    mocks.txFindFirst.mockResolvedValue({ id: 'lot-by-other-instance' });

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);

    expect(mocks.txFindFirst).toHaveBeenCalledWith({
      where: { orgId: ORG, kind: 'ALLOWANCE', periodStart: DEC_START },
      select: { id: true },
    });
    expect(mocks.credit).not.toHaveBeenCalled();
  });

  it('answers false when the unique key refuses a second lot (P2002 from the lock)', async () => {
    seedAllowance();
    mocks.withAccountLock.mockRejectedValue(
      uniqueViolationError({ index: 'billing_lot_allowance_key', modelName: 'BillingLot' })
    );

    await expect(ensurePlanAllowance(ORG, NOW)).resolves.toBe(false);
  });

  it('rethrows any other failure from the lock', async () => {
    seedAllowance();
    mocks.withAccountLock.mockRejectedValue(new Error('deadlock'));

    await expect(ensurePlanAllowance(ORG, NOW)).rejects.toThrow('deadlock');
  });
});

describe('balanceExpiry', () => {
  it('makes no query at rest', async () => {
    mocks.prepaidCharging.mockReturnValue(null);

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 0, allowances: 0 });

    expect(mocks.db.orgBillingSubscription.findUnique).not.toHaveBeenCalled();
    expect(mocks.db.billingLot.count).not.toHaveBeenCalled();
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('makes no query when the job visits no org', async () => {
    seedAllowance();
    mocks.orgIdForCall.mockReturnValue(null);

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 0, allowances: 0 });
    expect(mocks.db.billingLot.count).not.toHaveBeenCalled();
  });

  it('makes no query for an exempt org', async () => {
    seedAllowance();
    mocks.isExemptOrg.mockReturnValue(true);

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 0, allowances: 0 });
    expect(mocks.db.billingLot.count).not.toHaveBeenCalled();
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('takes no lock when no lot is due, asking only about this org’s lots past their date', async () => {
    mocks.prepaidCharging.mockReturnValue(chargingFor());
    mocks.db.billingLot.count.mockResolvedValue(0);

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 0, allowances: 0 });

    expect(mocks.db.billingLot.count).toHaveBeenCalledWith({
      where: { orgId: ORG, remainingMicros: { gt: 0n }, expiresAt: { lte: NOW } },
    });
    expect(mocks.withAccountLock).not.toHaveBeenCalled();
  });

  it('takes the lock when lots are due, and answers what the lock lapsed', async () => {
    mocks.prepaidCharging.mockReturnValue(chargingFor());
    mocks.db.billingLot.count.mockResolvedValue(5);
    // The lock is what lapses them; the count is only the reason to take it.
    fakeLedger.lapsedLots = 2;

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 2, allowances: 0 });

    expect(mocks.withAccountLock).toHaveBeenCalledTimes(1);
    expect(mocks.withAccountLock).toHaveBeenCalledWith(ORG, expect.any(Function), NOW);
  });

  it('counts the allowance it made, and lapses what is due, in the same run', async () => {
    seedAllowance();
    mocks.db.billingLot.count.mockResolvedValue(1);
    fakeLedger.lapsedLots = 1;

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 1, allowances: 1 });

    // One lock for the allowance, one for the lapse.
    expect(mocks.withAccountLock).toHaveBeenCalledTimes(2);
    expect(mocks.credit).toHaveBeenCalledTimes(1);
  });

  it('counts no allowance when the period’s lot is already made', async () => {
    seedAllowance();
    mocks.db.billingLot.findFirst.mockResolvedValue({ id: 'lot-existing' });

    await expect(balanceExpiry(NOW)).resolves.toEqual({ lapsed: 0, allowances: 0 });
    expect(mocks.credit).not.toHaveBeenCalled();
  });
});

describe('pruneDetachedFinancialRecords', () => {
  const CUTOFF = new Date('2019-12-07T10:00:00.000Z');

  beforeEach(() => {
    mocks.billingPlansFailed.mockReturnValue(false);
    mocks.retentionYears.mockReturnValue(7);
  });

  it('makes no query at rest', async () => {
    mocks.aiCharging.mockReturnValue(null);

    await expect(pruneDetachedFinancialRecords(NOW)).resolves.toEqual({
      entriesDeleted: 0,
      lotsDeleted: 0,
      paymentsDeleted: 0,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });

    expect(mocks.db.billingPayment.findMany).not.toHaveBeenCalled();
    expect(mocks.db.billingPayment.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.billingLedgerEntry.findMany).not.toHaveBeenCalled();
    expect(mocks.db.billingLedgerEntry.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.billingLot.findMany).not.toHaveBeenCalled();
    expect(mocks.db.billingLot.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps records for seven years, and looks only at detached rows older than that', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    const before = NOW.getTime();

    await pruneDetachedFinancialRecords(NOW);

    expect(NOW.getTime()).toBe(before);
    const entryQuery = mocks.db.billingLedgerEntry.findMany.mock.calls[0]?.[0];
    expect(entryQuery.where.orgId).toBeNull();
    expect(entryQuery.where.createdAt).toEqual({ lt: CUTOFF });
    expect(entryQuery.take).toBe(RETENTION_BATCH);
    expect(mocks.db.billingLot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: null, createdAt: { lt: CUTOFF }, entries: { none: {} } },
        take: RETENTION_BATCH,
      })
    );
  });

  it('holds back an entry whose reversal is not itself past the cutoff', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());

    await pruneDetachedFinancialRecords(NOW);

    const entryQuery = mocks.db.billingLedgerEntry.findMany.mock.calls[0]?.[0];
    expect(entryQuery.where.OR).toEqual([
      { reversedBy: { is: null } },
      { reversedBy: { is: { createdAt: { lt: CUTOFF } } } },
    ]);
  });

  it('deletes an entry together with the entry reversing it, only among detached rows', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingLedgerEntry.findMany.mockResolvedValue([
      { id: 'e1', reversedBy: { id: 'r1' } },
      { id: 'e2', reversedBy: null },
    ]);
    mocks.db.billingLedgerEntry.deleteMany.mockResolvedValue({ count: 3 });

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(mocks.db.billingLedgerEntry.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['e1', 'r1', 'e2'] }, orgId: null },
    });
    expect(result.entriesDeleted).toBe(3);
  });

  it('deletes no entry when none is old enough', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingLedgerEntry.findMany.mockResolvedValue([]);

    await expect(pruneDetachedFinancialRecords(NOW)).resolves.toEqual({
      entriesDeleted: 0,
      lotsDeleted: 0,
      paymentsDeleted: 0,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });
    expect(mocks.db.billingLedgerEntry.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes only the lots found with no entry naming them, after the entries are gone', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingLedgerEntry.findMany.mockResolvedValue([{ id: 'e1', reversedBy: null }]);
    mocks.db.billingLedgerEntry.deleteMany.mockResolvedValue({ count: 1 });
    mocks.db.billingLot.findMany.mockResolvedValue([{ id: 'lot-a' }, { id: 'lot-b' }]);
    mocks.db.billingLot.deleteMany.mockResolvedValue({ count: 2 });

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(mocks.db.billingLot.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['lot-a', 'lot-b'] } },
    });
    expect(result).toEqual({
      entriesDeleted: 1,
      lotsDeleted: 2,
      paymentsDeleted: 0,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });
    // A lot becomes deletable only once its entries have gone.
    expect(mocks.db.billingLedgerEntry.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.db.billingLot.findMany.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('deletes no lot when none is found', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingLot.findMany.mockResolvedValue([]);

    await pruneDetachedFinancialRecords(NOW);

    // Whatever it asks to delete is limited to the (empty) ids it found.
    for (const [args] of mocks.db.billingLot.deleteMany.mock.calls) {
      expect(args).toEqual({ where: { id: { in: [] } } });
    }
  });
});

describe('pruneDetachedFinancialRecords: payments (§144 t-1217)', () => {
  const CUTOFF = new Date('2019-12-07T10:00:00.000Z');

  beforeEach(() => {
    mocks.billingPlansFailed.mockReturnValue(false);
    mocks.retentionYears.mockReturnValue(7);
  });

  it('finds only detached payments older than the cutoff, a batch at a time', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());

    await pruneDetachedFinancialRecords(NOW);

    expect(mocks.db.billingPayment.findMany).toHaveBeenCalledWith({
      where: { orgId: null, createdAt: { lt: CUTOFF }, reversals: { none: {} } },
      select: { id: true },
      take: RETENTION_BATCH,
    });
  });

  it('deletes detached refund records past the period, aged from when each was learned of (t-1239)', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingPaymentReversal.findMany.mockResolvedValue([{ id: 'rev-a' }]);
    mocks.db.billingPaymentReversal.deleteMany.mockResolvedValue({ count: 1 });

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(mocks.db.billingPaymentReversal.findMany).toHaveBeenCalledWith({
      where: { orgId: null, learnedAt: { lt: CUTOFF } },
      select: { id: true },
      take: RETENTION_BATCH,
    });
    expect(mocks.db.billingPaymentReversal.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['rev-a'] }, orgId: null },
    });
    expect(result.reversalsDeleted).toBe(1);
    // Records go before payments, so a payment whose records went this run can go next run.
    expect(mocks.db.billingPaymentReversal.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.db.billingPayment.findMany.mock.invocationCallOrder[0]
    );
  });

  it('deletes exactly the payments it found and counts them', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingPayment.findMany.mockResolvedValue([{ id: 'pay-a' }, { id: 'pay-b' }]);
    mocks.db.billingPayment.deleteMany.mockResolvedValue({ count: 2 });

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(mocks.db.billingPayment.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['pay-a', 'pay-b'] } },
    });
    expect(result).toEqual({
      entriesDeleted: 0,
      lotsDeleted: 0,
      paymentsDeleted: 2,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });
  });

  it('reports each of the three counts from its own delete', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());
    mocks.db.billingLedgerEntry.findMany.mockResolvedValue([{ id: 'e1', reversedBy: null }]);
    mocks.db.billingLedgerEntry.deleteMany.mockResolvedValue({ count: 4 });
    mocks.db.billingLot.findMany.mockResolvedValue([{ id: 'lot-a' }]);
    mocks.db.billingLot.deleteMany.mockResolvedValue({ count: 5 });
    mocks.db.billingPayment.findMany.mockResolvedValue([{ id: 'pay-a' }]);
    mocks.db.billingPayment.deleteMany.mockResolvedValue({ count: 6 });

    await expect(pruneDetachedFinancialRecords(NOW)).resolves.toEqual({
      entriesDeleted: 4,
      lotsDeleted: 5,
      paymentsDeleted: 6,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });
  });

  it('deletes no payment id when none is old enough', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor());

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(result.paymentsDeleted).toBe(0);
    for (const [args] of mocks.db.billingPayment.deleteMany.mock.calls) {
      expect(args).toEqual({ where: { id: { in: [] } } });
    }
  });
});

describe('pruneDetachedFinancialRecords: the app’s period (§144 t-1230)', () => {
  beforeEach(() => {
    mocks.billingPlansFailed.mockReturnValue(false);
    mocks.aiCharging.mockReturnValue(chargingFor());
  });

  const cutoffs = () => [
    mocks.db.billingLedgerEntry.findMany.mock.calls[0]?.[0].where.createdAt,
    mocks.db.billingLot.findMany.mock.calls[0]?.[0].where.createdAt,
    mocks.db.billingPayment.findMany.mock.calls[0]?.[0].where.createdAt,
  ];

  it.each([
    ['ten years, longer', 10, '2016-12-07T10:00:00.000Z'],
    ['three years, shorter', 3, '2023-12-07T10:00:00.000Z'],
    ['one year', 1, '2025-12-07T10:00:00.000Z'],
  ])('moves every cutoff to the period declared: %s', async (_label, years, at) => {
    mocks.retentionYears.mockReturnValue(years);

    await pruneDetachedFinancialRecords(NOW);

    expect(cutoffs()).toEqual([{ lt: new Date(at) }, { lt: new Date(at) }, { lt: new Date(at) }]);
  });

  it.each([1, 7, 10])(
    'never touches a live org’s rows: every read and delete is of detached rows, under %i years',
    async (years) => {
      mocks.retentionYears.mockReturnValue(years);
      mocks.db.billingLedgerEntry.findMany.mockResolvedValue([{ id: 'e1', reversedBy: null }]);
      mocks.db.billingLedgerEntry.deleteMany.mockResolvedValue({ count: 1 });

      await pruneDetachedFinancialRecords(NOW);

      expect(mocks.db.billingLedgerEntry.findMany.mock.calls[0]?.[0].where.orgId).toBeNull();
      expect(mocks.db.billingLedgerEntry.deleteMany.mock.calls[0]?.[0].where.orgId).toBeNull();
      expect(mocks.db.billingLot.findMany.mock.calls[0]?.[0].where.orgId).toBeNull();
      expect(mocks.db.billingPayment.findMany.mock.calls[0]?.[0].where.orgId).toBeNull();
    }
  );

  it('logs what each run deleted of each kind, the period and the cutoff', async () => {
    mocks.retentionYears.mockReturnValue(3);
    mocks.db.billingLedgerEntry.findMany.mockResolvedValue([{ id: 'e1', reversedBy: null }]);
    mocks.db.billingLedgerEntry.deleteMany.mockResolvedValue({ count: 4 });
    mocks.db.billingLot.findMany.mockResolvedValue([{ id: 'lot-a' }]);
    mocks.db.billingLot.deleteMany.mockResolvedValue({ count: 5 });
    mocks.db.billingPayment.findMany.mockResolvedValue([{ id: 'pay-a' }]);
    mocks.db.billingPayment.deleteMany.mockResolvedValue({ count: 6 });
    mocks.db.topUpConsent.findMany.mockResolvedValue([{ id: 'consent-a' }]);
    mocks.db.topUpConsent.deleteMany.mockResolvedValue({ count: 7 });

    await pruneDetachedFinancialRecords(NOW);

    expect(mocks.logger.info).toHaveBeenCalledWith(
      'billing: detached financial records past retention deleted',
      {
        retentionYears: 3,
        cutoff: '2023-12-07T10:00:00.000Z',
        entriesDeleted: 4,
        lotsDeleted: 5,
        paymentsDeleted: 6,
        reversalsDeleted: 0,
        consentsDeleted: 7,
      }
    );
  });

  it('logs a run that deleted nothing too, with its cutoff', async () => {
    mocks.retentionYears.mockReturnValue(7);
    mocks.db.billingLedgerEntry.findMany.mockResolvedValue([]);
    mocks.db.billingLot.findMany.mockResolvedValue([]);
    mocks.db.billingLot.deleteMany.mockResolvedValue({ count: 0 });
    mocks.db.billingPayment.findMany.mockResolvedValue([]);
    mocks.db.billingPayment.deleteMany.mockResolvedValue({ count: 0 });

    await pruneDetachedFinancialRecords(NOW);

    expect(mocks.logger.info).toHaveBeenCalledWith(
      'billing: detached financial records past retention deleted',
      expect.objectContaining({ cutoff: '2019-12-07T10:00:00.000Z', entriesDeleted: 0 })
    );
  });

  it('deletes nothing, and says why, when the app’s billing init failed', async () => {
    mocks.billingPlansFailed.mockReturnValue(true);
    mocks.retentionYears.mockReturnValue(7);

    await expect(pruneDetachedFinancialRecords(NOW)).resolves.toEqual({
      entriesDeleted: 0,
      lotsDeleted: 0,
      paymentsDeleted: 0,
      reversalsDeleted: 0,
      consentsDeleted: 0,
    });

    expect(mocks.db.billingLedgerEntry.findMany).not.toHaveBeenCalled();
    expect(mocks.db.billingLedgerEntry.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.billingLot.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.billingPayment.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.topUpConsent.findMany).not.toHaveBeenCalled();
    expect(mocks.db.topUpConsent.deleteMany).not.toHaveBeenCalled();
    expect(mocks.retentionYears).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('no financial record was deleted this run')
    );
  });
});

describe('pruneDetachedFinancialRecords: top-up consents (§144 t-1236)', () => {
  /** A consent as the table holds it, for a stand-in that applies the job's own filter. */
  interface Consent {
    id: string;
    orgId: string | null;
    agreedAt: Date;
    endedAt: Date | null;
  }
  type Range = { lt: Date };
  interface ConsentWhere {
    orgId?: null;
    OR?: Array<{ endedAt?: Range | null; agreedAt?: Range }>;
    id?: { in: string[] };
  }
  const before = (at: Date | null, range: Range | null | undefined) =>
    range === undefined ? true : range === null ? at === null : at !== null && at < range.lt;
  const matches = (row: Consent, where: ConsentWhere) =>
    (where.orgId !== null || row.orgId === null) &&
    (where.id === undefined || where.id.in.includes(row.id)) &&
    (where.OR === undefined ||
      where.OR.some(
        (branch) =>
          before(row.endedAt, branch.endedAt) &&
          (branch.agreedAt === undefined || before(row.agreedAt, branch.agreedAt))
      ));

  let table: Consent[];
  const ids = () => table.map((row) => row.id).sort();
  const years = (n: number, from = NOW) => {
    const at = new Date(from);
    at.setUTCFullYear(at.getUTCFullYear() - n);
    return at;
  };
  const day = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    mocks.billingPlansFailed.mockReturnValue(false);
    mocks.aiCharging.mockReturnValue(chargingFor());
    table = [];
    mocks.db.topUpConsent.findMany.mockImplementation(
      ({ where, take }: { where: ConsentWhere; take: number }) =>
        Promise.resolve(
          table
            .filter((row) => matches(row, where))
            .slice(0, take)
            .map(({ id }) => ({ id }))
        )
    );
    mocks.db.topUpConsent.deleteMany.mockImplementation(({ where }: { where: ConsentWhere }) => {
      const gone = table.filter((row) => matches(row, where));
      table = table.filter((row) => !gone.includes(row));
      return Promise.resolve({ count: gone.length });
    });
  });

  it.each([1, 7, 10])(
    'deletes a detached consent ended past the period and keeps one ended inside it, under %i years',
    async (period) => {
      mocks.retentionYears.mockReturnValue(period);
      table = [
        {
          id: 'past',
          orgId: null,
          agreedAt: years(period + 3),
          endedAt: years(period, new Date(NOW.getTime() - day)),
        },
        {
          id: 'inside',
          orgId: null,
          agreedAt: years(period + 3),
          endedAt: years(period, new Date(NOW.getTime() + day)),
        },
      ];

      const result = await pruneDetachedFinancialRecords(NOW);

      expect(result.consentsDeleted).toBe(1);
      expect(ids()).toEqual(['inside']);
    }
  );

  it('dates a consent by when it ended, not when it was agreed: agreed eight years ago and ended last year, it stays', async () => {
    mocks.retentionYears.mockReturnValue(7);
    table = [
      { id: 'long-running', orgId: null, agreedAt: years(8), endedAt: years(1) },
      { id: 'ended-long-ago', orgId: null, agreedAt: years(9), endedAt: years(8) },
    ];

    await pruneDetachedFinancialRecords(NOW);

    expect(ids()).toEqual(['long-running']);
  });

  it('dates a detached consent with no end by when it was agreed, on both sides of the cutoff', async () => {
    mocks.retentionYears.mockReturnValue(7);
    table = [
      { id: 'old', orgId: null, agreedAt: years(7, new Date(NOW.getTime() - day)), endedAt: null },
      {
        id: 'young',
        orgId: null,
        agreedAt: years(7, new Date(NOW.getTime() + day)),
        endedAt: null,
      },
    ];

    await pruneDetachedFinancialRecords(NOW);

    expect(ids()).toEqual(['young']);
  });

  it.each([1, 7, 10])(
    'never deletes a live org’s consent, however old, under %i years',
    async (period) => {
      mocks.retentionYears.mockReturnValue(period);
      table = [
        { id: 'live-ended', orgId: 'org-live', agreedAt: years(40), endedAt: years(30) },
        { id: 'live-open', orgId: 'org-live', agreedAt: years(40), endedAt: null },
      ];

      const result = await pruneDetachedFinancialRecords(NOW);

      expect(result.consentsDeleted).toBe(0);
      expect(ids()).toEqual(['live-ended', 'live-open']);
      expect(mocks.db.topUpConsent.findMany.mock.calls[0]?.[0].where.orgId).toBeNull();
      expect(mocks.db.topUpConsent.deleteMany.mock.calls[0]?.[0].where.orgId).toBeNull();
    }
  );

  it('takes a batch at a time, and counts what it deleted in the run’s log', async () => {
    mocks.retentionYears.mockReturnValue(7);
    table = Array.from({ length: RETENTION_BATCH + 5 }, (_, i) => ({
      id: `c${i}`,
      orgId: null,
      agreedAt: years(20),
      endedAt: years(10),
    }));

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(result.consentsDeleted).toBe(RETENTION_BATCH);
    expect(table).toHaveLength(5);
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'billing: detached financial records past retention deleted',
      expect.objectContaining({ consentsDeleted: RETENTION_BATCH })
    );
  });

  it('deletes no consent when the app’s billing init failed', async () => {
    mocks.billingPlansFailed.mockReturnValue(true);
    table = [{ id: 'past', orgId: null, agreedAt: years(30), endedAt: years(20) }];

    const result = await pruneDetachedFinancialRecords(NOW);

    expect(result.consentsDeleted).toBe(0);
    expect(ids()).toEqual(['past']);
  });
});
