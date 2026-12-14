/**
 * Lots lapsing, plan allowances, and the end of a detached record (§144
 * t-1216, `.context/billing/prepaid-balances.md#expiry`).
 *
 * {@link balanceExpiry} is the hourly per-org job. It is the backstop for an
 * org with no activity: every writer lapses the lots that are due before it
 * draws, so the hour between runs never lets a lapsed lot be spent. It also
 * makes the org's plan allowance for the period it is in, once: unique on
 * (org, plan, period start), so a second instance or a second run makes none.
 * The period is the subscription's at the provider when it has one, else the
 * UTC calendar month, and the amount is the allowance in the version the org
 * is on when the period starts.
 *
 * {@link pruneDetachedFinancialRecords} is the system job that deletes an
 * erased org's lots, entries, payments and top-up consents once they are
 * older than the app's retention period (`setFinancialRecordRetention()`,
 * t-1230; seven years unless it declares another; consents since t-1236).
 * The ledger's trigger lets it, because their org is null; a live org's
 * records are never pruned.
 */

import { Prisma } from '@prisma/client';

import { isExemptOrg, prepaidCharging } from '@/lib/billing/balance/gate';
import { withAccountLock } from '@/lib/billing/balance/ledger';
import { aiCharging, billingPlansFailed, financialRecordRetentionYears } from '@/lib/billing/plans';
import { balanceKeyOf, resolveOrgPricing } from '@/lib/billing/price-book';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { orgIdForCall } from '@/lib/tenancy/context';

/** The most detached rows of each table one run deletes. */
export const RETENTION_BATCH = 1000;

/** A billing period an allowance is made for. */
export interface AllowancePeriod {
  start: Date;
  end: Date;
}

/** The UTC calendar month containing `now`. */
export function utcMonthPeriod(now: Date): AllowancePeriod {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

/**
 * The period an org on a plan is in: its subscription's at the provider while
 * the provider holds it, else the UTC month (a plan assigned by hand). `null`
 * while a provider subscription's period has ended and the renewal has not
 * reached us yet: the month would be another period start, and a second
 * allowance for the same weeks.
 */
export function allowancePeriodOf(
  subscription: {
    providerLive: boolean;
    periodStart: Date | null;
    periodEnd: Date | null;
  },
  now: Date
): AllowancePeriod | null {
  const { periodStart, periodEnd } = subscription;
  if (!subscription.providerLive) return utcMonthPeriod(now);
  if (
    periodStart !== null &&
    periodEnd !== null &&
    periodStart.getTime() <= now.getTime() &&
    periodEnd.getTime() > now.getTime()
  ) {
    return { start: periodStart, end: periodEnd };
  }
  return null;
}

/** What one org's run did. */
export interface BalanceExpiryResult {
  lapsed: number;
  allowances: number;
}

const NOTHING: BalanceExpiryResult = { lapsed: 0, allowances: 0 };

/**
 * Make the org's allowance lot for the period it is in, if its plan has one
 * in its version and it has not been made. Answers whether one was made.
 */
export async function ensurePlanAllowance(orgId: string, now: Date): Promise<boolean> {
  const charging = prepaidCharging();
  if (!charging || isExemptOrg(charging, orgId)) return false;
  const subscription = await prisma.orgBillingSubscription.findUnique({
    where: { orgId },
    select: {
      planKey: true,
      status: true,
      providerLive: true,
      periodStart: true,
      periodEnd: true,
    },
  });
  if (!subscription?.planKey) return false;
  if (subscription.status === 'ENDED' || subscription.status === 'INCOMPLETE') return false;
  const planKey = subscription.planKey;
  const period = allowancePeriodOf(subscription, now);
  if (period === null) return false;

  // One allowance per period, whatever the plan (t-1243): an org that changes
  // plan mid-period keeps the lot it has and gets the new plan's at the next
  // period, so a plan switched to and back within a period mints nothing.
  const made = await prisma.billingLot.findFirst({
    where: { orgId, kind: 'ALLOWANCE', periodStart: period.start },
    select: { id: true },
  });
  if (made) return false;

  const pricing = await resolveOrgPricing(orgId, period.start);
  if (!pricing) return false;
  const amount = pricing.version.content.planAllowances[planKey]?.[balanceKeyOf()];
  if (amount === undefined || amount <= 0n) return false;

  try {
    return await withAccountLock(
      orgId,
      async (ledger) => {
        // Under the account row, which serialises two runs for different plans too.
        const again = await ledger.tx.billingLot.findFirst({
          where: { orgId, kind: 'ALLOWANCE', periodStart: period.start },
          select: { id: true },
        });
        if (again) return false;
        await ledger.credit(
          'ALLOWANCE',
          'ALLOWANCE',
          amount,
          {
            planKey,
            periodStart: period.start,
            expiresAt: period.end,
            priceBookVersionId: pricing.version.id,
          },
          { priceBookVersionId: pricing.version.id }
        );
        return true;
      },
      now
    );
  } catch (error) {
    // A second instance made it first. The unique key is the backstop for
    // the same plan; for two plans in one period, the account row's lock and
    // the check under it are (t-1243).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return false;
    }
    throw error;
  }
}

/**
 * The hourly per-org job (`balanceExpiry`): lapse the org's lots that are
 * due, and make its plan allowance for the period it is in. Runs as the org
 * the job visits; at rest and for an exempt org it makes no query.
 */
export async function balanceExpiry(now: Date = new Date()): Promise<BalanceExpiryResult> {
  const charging = prepaidCharging();
  const orgId = orgIdForCall();
  if (!charging || orgId === null || isExemptOrg(charging, orgId)) return NOTHING;

  const allowances = (await ensurePlanAllowance(orgId, now)) ? 1 : 0;
  const due = await prisma.billingLot.count({
    where: { orgId, remainingMicros: { gt: 0n }, expiresAt: { lte: now } },
  });
  // The lock lapses what is due before anything else, so taking it is enough.
  const lapsed =
    due > 0 ? await withAccountLock(orgId, (ledger) => Promise.resolve(ledger.lapsedLots), now) : 0;
  return { lapsed, allowances };
}

/** What one run of the retention job deleted, of each kind (its log line also says the cutoff). */
export interface FinancialRecordPruneResult {
  entriesDeleted: number;
  lotsDeleted: number;
  paymentsDeleted: number;
  /** Detached records of refunds and lost disputes (t-1239). */
  reversalsDeleted: number;
  /** Detached top-up consents (t-1236). */
  consentsDeleted: number;
}

const NONE_DELETED: FinancialRecordPruneResult = {
  entriesDeleted: 0,
  lotsDeleted: 0,
  paymentsDeleted: 0,
  reversalsDeleted: 0,
  consentsDeleted: 0,
};

/**
 * Delete detached lots, entries, payments, records of refunds and lost
 * disputes, and top-up consents (an erased org's) older than the app's
 * retention period (t-1230), a batch at a time. A system job: a
 * detached row is no org's, so no org's scope can see it. An entry is deleted
 * with the entry reversing it, a lot only once no entry names it, and a
 * payment only once no record names it (a record is aged from when it was
 * learned of, t-1239). At rest
 * (the app does not charge) it makes no query, as every job here does, so a
 * declared period applies while the app charges: an app that
 * stops charging keeps its detached records until it charges again (review
 * round 2).
 *
 * **A failed billing init deletes nothing.** Its period was rolled back to
 * Sunrise's default, which may be shorter than the app meant, so the run
 * stops and logs why. **Each run logs** how many rows of each kind it
 * deleted and the cutoff it used, so a shortened period leaves a record of
 * what went.
 *
 * **A consent's age runs from when it ended** (t-1236): it authorised every
 * top-up charged while it was open, and those payments are kept for the
 * period from their own dates, so a consent agreed eight years ago and ended
 * last year stays. Erasing an org ends its open consent; one detached with no
 * end date is aged from when it was agreed. Nothing points at a consent by
 * key (the audit log and the top-up emails name its id as text only), so
 * deleting one can neither fail nor orphan a row.
 */
export async function pruneDetachedFinancialRecords(
  now: Date = new Date()
): Promise<FinancialRecordPruneResult> {
  if (billingPlansFailed()) {
    logger.error(
      'billing: the app’s billing init failed, so its financial record retention period is unknown; no financial record was deleted this run'
    );
    return NONE_DELETED;
  }
  if (!aiCharging()) return NONE_DELETED;
  const years = financialRecordRetentionYears();
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
  const old = { orgId: null, createdAt: { lt: cutoff } };
  const entries = await prisma.billingLedgerEntry.findMany({
    where: {
      ...old,
      OR: [{ reversedBy: { is: null } }, { reversedBy: { is: { createdAt: { lt: cutoff } } } }],
    },
    select: { id: true, reversedBy: { select: { id: true } } },
    orderBy: { createdAt: 'asc' },
    take: RETENTION_BATCH,
  });
  const ids = entries.flatMap((e) => (e.reversedBy ? [e.id, e.reversedBy.id] : [e.id]));
  const deletedEntries =
    ids.length > 0
      ? await prisma.billingLedgerEntry.deleteMany({ where: { id: { in: ids }, orgId: null } })
      : { count: 0 };
  const lots = await prisma.billingLot.deleteMany({
    where: {
      id: {
        in: (
          await prisma.billingLot.findMany({
            where: { ...old, entries: { none: {} } },
            select: { id: true },
            take: RETENTION_BATCH,
          })
        ).map((lot) => lot.id),
      },
    },
  });
  // A refund's or lost dispute's record is kept for the period from when it
  // was learned of (t-1239), so a payment goes only once no record names it.
  const reversals = await prisma.billingPaymentReversal.deleteMany({
    where: {
      id: {
        in: (
          await prisma.billingPaymentReversal.findMany({
            where: { orgId: null, learnedAt: { lt: cutoff } },
            select: { id: true },
            take: RETENTION_BATCH,
          })
        ).map((record) => record.id),
      },
      // Detached still: an id found above is never a live org's.
      orgId: null,
    },
  });
  // A payment's lot names it with SetNull, so the order does not matter (t-1217).
  const payments = await prisma.billingPayment.deleteMany({
    where: {
      id: {
        in: (
          await prisma.billingPayment.findMany({
            where: { ...old, reversals: { none: {} } },
            select: { id: true },
            take: RETENTION_BATCH,
          })
        ).map((payment) => payment.id),
      },
    },
  });
  const consents = await prisma.topUpConsent.deleteMany({
    where: {
      id: {
        in: (
          await prisma.topUpConsent.findMany({
            where: {
              orgId: null,
              OR: [{ endedAt: { lt: cutoff } }, { endedAt: null, agreedAt: { lt: cutoff } }],
            },
            select: { id: true },
            take: RETENTION_BATCH,
          })
        ).map((consent) => consent.id),
      },
      // Detached still: an id found above is never a live org's.
      orgId: null,
    },
  });
  const result: FinancialRecordPruneResult = {
    entriesDeleted: deletedEntries.count,
    lotsDeleted: lots.count,
    paymentsDeleted: payments.count,
    reversalsDeleted: reversals.count,
    consentsDeleted: consents.count,
  };
  logger.info('billing: detached financial records past retention deleted', {
    retentionYears: years,
    cutoff: cutoff.toISOString(),
    ...result,
  });
  return result;
}
