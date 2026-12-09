/**
 * An org's AI charges this period, under `postpaid` (§144 t-1219,
 * `.context/billing/prepaid-balances.md#postpaid`): what its billing page
 * shows in place of a balance.
 *
 * **The figure** is the one the period's usage report will send
 * ({@link aiChargeMicrosWithin}, rounded half up once to minor units of the
 * org's billing currency), so the page and the invoice agree. **The period**
 * is the subscription's current one; an org with no subscription period has
 * none to bill, so the page shows this UTC calendar month, says so
 * (`fromSubscription: false`) and names no invoice date.
 *
 * **Recent charges** are the newest `USAGE` entries that occurred in the
 * period, each with the period's total so far after it. Never cost, a
 * markup, a tier's rate or how cost converts (owner ruling, 2026-12-06): a
 * charge is its amount, a label and when.
 */

import { ConflictError } from '@/lib/api/errors';
import { entryLabel } from '@/lib/billing/balance/staff';
import {
  aiChargeMicrosWithin,
  microsToMinorHalfUp,
  postpaidCurrency,
} from '@/lib/billing/balance/postpaid';
import { aiCharging } from '@/lib/billing/plans';
import { loadOrgSubscription } from '@/lib/billing/subscriptions';
import { prisma } from '@/lib/db/client';
import { runAsOrg } from '@/lib/tenancy/context';

/** The most recent charges a page asks for. */
export const MAX_RECENT_CHARGES = 100;

/** What `GET /api/v1/orgs/[id]/billing/ai-use` answers. */
export interface OrgPeriodChargesView {
  way: 'postpaid';
  /** The org's billing currency; every amount is in it. */
  currency: string;
  /**
   * The period `[from, to)`: the subscription's, or (`fromSubscription:
   * false`) this UTC month when it has none, and then no invoice follows it.
   */
  period: { from: Date; to: Date; fromSubscription: boolean };
  /** Charged so far this period, before tax: exact in micros, and in minor units as invoiced. */
  chargedMicros: bigint;
  chargedMinor: bigint;
  /** The newest charges in the period, each with the period's total so far after it. */
  charges: {
    id: string;
    label: string;
    /** What it charged, in micros of the currency: zero or more. */
    chargeMicros: bigint;
    periodSoFarMicros: bigint;
    occurredAt: Date;
  }[];
  /** More charges in the period than these. */
  more: boolean;
}

function utcMonth(now: Date): { from: Date; to: Date } {
  return {
    from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

/**
 * The org's AI charges this period.
 *
 * @throws {ConflictError} `ai_charging_off` while the app has chosen no way
 *   to charge, `not_postpaid` under a prepaid way (read its balance instead).
 */
export async function orgPeriodChargesView(
  orgId: string,
  limit: number,
  now: Date = new Date()
): Promise<OrgPeriodChargesView> {
  const charging = aiCharging();
  if (!charging) {
    throw new ConflictError('AI charging is off: the app chose no way to charge', {
      reason: 'ai_charging_off',
    });
  }
  if (charging.way !== 'postpaid') {
    throw new ConflictError(
      'The app sells AI use from a prepaid balance: read the balance instead',
      { reason: 'not_postpaid' }
    );
  }
  const take = Math.min(Math.max(limit, 1), MAX_RECENT_CHARGES);
  const [subscription, currency] = await Promise.all([
    loadOrgSubscription(orgId),
    postpaidCurrency(orgId, charging),
  ]);
  const fromSubscription =
    subscription?.periodStart != null &&
    subscription.periodEnd != null &&
    subscription.periodEnd.getTime() > now.getTime();
  const period =
    fromSubscription && subscription?.periodStart && subscription.periodEnd
      ? { from: subscription.periodStart, to: subscription.periodEnd }
      : utcMonth(now);

  const chargedMicros = await aiChargeMicrosWithin(orgId, period);
  const rows = await runAsOrg(orgId, () =>
    prisma.billingLedgerEntry.findMany({
      where: { orgId, kind: 'USAGE', occurredAt: { gte: period.from, lt: period.to } },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      select: {
        id: true,
        kind: true,
        amountMicros: true,
        activityKey: true,
        operation: true,
        occurredAt: true,
      },
    })
  );
  const more = rows.length > take;
  let soFar = chargedMicros;
  const charges = (more ? rows.slice(0, take) : rows).map((row) => {
    const charge = -row.amountMicros;
    const after = soFar;
    soFar -= charge;
    return {
      id: row.id,
      label: entryLabel(row),
      chargeMicros: charge,
      periodSoFarMicros: after,
      occurredAt: row.occurredAt,
    };
  });
  return {
    way: 'postpaid',
    currency,
    period: { ...period, fromSubscription },
    chargedMicros,
    chargedMinor: microsToMinorHalfUp(chargedMicros < 0n ? 0n : chargedMicros, currency),
    charges,
    more,
  };
}
