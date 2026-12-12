/**
 * Billing AI use after the period (§144 t-1221,
 * `.context/billing/prepaid-balances.md#postpaid`).
 *
 * Under `postpaid` each paid call is priced and recorded as a `USAGE` entry
 * with no lot and no balance change (`chargeCostRow`, t-1216), and the
 * period's total reaches the provider through §139's usage report as the
 * platform meter `ai_charge_minor`: the org's charges in the period, in whole
 * minor units of its billing currency.
 *
 * **The count** ({@link countAiCharges}) sums the org's `USAGE` entries with
 * `occurredAt` in the window, in micros, and rounds half up to minor units
 * once. An entry charged after its own period was already counted (the
 * sweep's hour of slack was not enough) is counted where it was written
 * instead: in the window holding its `createdAt`. So no charge is in two
 * reports, and none is lost.
 *
 * **A period waits for its charges** ({@link aiChargesSettledThrough}): §139
 * counts a period five minutes after it ends, but a call the sweep charges
 * late would then fall in a period already sent. The count waits until the
 * org's sweep watermark (`chargedThrough`) is past the period's end.
 *
 * **The currency** is the subscription's ({@link syncSubscriptionCurrency}):
 * the webhook writes it to the org's account; once a charge exists a
 * different one is logged and shown in config health, never converted.
 *
 * Tenancy posture: each org's reads run as that org (`runAsOrg`); the config
 * health reads cross orgs under the audited system scope.
 */

import { Prisma } from '@prisma/client';

import type { AiCharging } from '@/lib/billing/ai-charging';
import { isExemptOrg } from '@/lib/billing/balance/gate';
import { lockAccount } from '@/lib/billing/balance/ledger';
import { minorUnitExponent } from '@/lib/billing/currency';
import { AI_CHARGE_METER_KEY } from '@/lib/billing/overage';
import { aiCharging, registeredPlans } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';

const MICROS_PER_MAJOR = 1_000_000n;

/** The largest count a usage report holds (`BillingUsageReport.used` is a Postgres `integer`). */
export const MAX_REPORTED_MINOR = 2_147_483_647n;

/**
 * Micros of a currency's major unit as whole minor units, rounded half up:
 * the period's one rounding. 1 GBP is 1,000,000 micros and 100 pence, so
 * 18,734,480 micros is 1,873.448 pence, reported as 1,873.
 */
export function microsToMinorHalfUp(micros: bigint, currency: string): bigint {
  if (micros < 0n) throw new Error('A period’s AI charges cannot be negative');
  const scale = 10n ** BigInt(minorUnitExponent(currency));
  return (micros * scale * 2n + MICROS_PER_MAJOR) / (MICROS_PER_MAJOR * 2n);
}

/** The org's billing currency, or the app's first while its account has none (as pricing takes it). */
export async function postpaidCurrency(orgId: string, charging: AiCharging): Promise<string> {
  const account = await runAsOrg(orgId, () =>
    prisma.orgBillingAccount.findUnique({ where: { orgId }, select: { currency: true } })
  );
  const currency = account?.currency ?? charging.currencies[0];
  if (!currency) throw new Error('The app bills AI use in no currency');
  return currency;
}

/**
 * The SQL condition "entry `e` was written after its own period's report was
 * counted": a counted `ai_charge_minor` report of the org whose period holds
 * the entry's `occurredAt`, counted before the entry's `createdAt`.
 */
const LATE = Prisma.sql`EXISTS (
  SELECT 1 FROM "billing_usage_report" r
  WHERE r."orgId" = e."orgId"
    AND r."meterKey" = ${AI_CHARGE_METER_KEY}
    AND r."countedAt" IS NOT NULL
    AND e."occurredAt" >= r."periodStart"
    AND e."occurredAt" < r."periodEnd"
    AND e."createdAt" > r."countedAt"
)`;

/**
 * The entries `e` a window's count takes: every `USAGE` entry of the org
 * that occurred in it, less those written after their period was counted,
 * plus those written in it after an earlier period was counted. The AI
 * charges export lists the same entries behind each report.
 */
export function chargedWithin(
  orgId: string,
  window: { from: Date; to: Date },
  createdBefore?: Date
): Prisma.Sql {
  const { from, to } = window;
  // A period's count takes only entries written up to its cutoff, which it
  // stores as the report's `countedAt`: so an entry written after it is in
  // the next window by LATE, and none is in both.
  const cutoff = createdBefore ? Prisma.sql`AND e."createdAt" <= ${createdBefore}` : Prisma.empty;
  return Prisma.sql`e."orgId" = ${orgId}
    AND e."kind" = 'USAGE'
    ${cutoff}
    AND (
      (e."occurredAt" >= ${from} AND e."occurredAt" < ${to}
        AND (NOT ${LATE} OR (e."createdAt" >= ${from} AND e."createdAt" < ${to})))
      OR
      (e."createdAt" >= ${from} AND e."createdAt" < ${to}
        AND NOT (e."occurredAt" >= ${from} AND e."occurredAt" < ${to})
        AND ${LATE})
    )`;
}

/** The org's AI charges within `[from, to)`, in micros: the entries {@link chargedWithin} takes. */
export async function aiChargeMicrosWithin(
  orgId: string,
  window: { from: Date; to: Date },
  createdBefore?: Date
): Promise<bigint> {
  const rows = await runAsOrg(
    orgId,
    () =>
      prisma.$queryRaw<{ total: string | null }[]>`
      SELECT (-SUM(e."amountMicros"))::text AS total
      FROM "billing_ledger_entry" e
      WHERE ${chargedWithin(orgId, window, createdBefore)}`
  );
  const total = rows[0]?.total ?? null;
  return total === null ? 0n : BigInt(total);
}

/**
 * The `ai_charge_minor` meter: the org's AI charges within the window, in
 * whole minor units of its billing currency, rounded half up once. Zero when
 * the app does not bill AI use after the period. A period's count passes
 * `createdBefore`, its cutoff ({@link AI_CHARGE_COUNT_MARGIN_MS}). Throws when
 * the figure does not fit a usage report, rather than report a wrong one.
 */
export async function countAiCharges(
  orgId: string,
  window: { from: Date; to: Date },
  createdBefore?: Date
): Promise<number> {
  const charging = aiCharging();
  if (!charging || charging.way !== 'postpaid') return 0;
  const micros = await aiChargeMicrosWithin(orgId, window, createdBefore);
  const minor = microsToMinorHalfUp(micros, await postpaidCurrency(orgId, charging));
  if (minor > MAX_REPORTED_MINOR) {
    throw new Error(
      `The org's AI charges for the period (${minor.toString()} minor units) exceed what a usage report holds`
    );
  }
  return Number(minor);
}

/**
 * How far before the count its cutoff is: longer than any ledger transaction
 * may run (`withAccountLock` times out at 20 seconds), so an entry dated
 * before the cutoff has committed by the time the count reads.
 */
export const AI_CHARGE_COUNT_MARGIN_MS = 60 * 1000;

/**
 * How long past a period's end its count waits for the period's calls to be
 * charged before it counts what there is. A call charged after the count is
 * not lost: it is billed in the next period (the LATE rule). Under Stripe's
 * default hour of grace, so a stuck sweep does not cost the invoice.
 */
export const AI_CHARGE_WAIT_MAX_MS = 45 * 60 * 1000;

/** How old a cost row must be before an uncharged one counts as missed, not in flight. */
const INLINE_CHARGE_WINDOW_MS = 60 * 1000;

/** The furthest back the sweep looks (`SWEEP_MAX_LOOKBACK_MS`): older rows are never charged. */
const SWEEP_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * Whether every call in the period is charged, so it can be counted: the
 * org's sweep watermark is at or past its end, or, a minute after its end,
 * no cost row in the period the watermark has not passed is still waiting
 * for its charge (a chargeable row with no part-0 entry). The second answer
 * does not wait out the watermark's hour of trail: a row committed later
 * than that is charged into the next period. True when the app does not
 * bill after the period or the org is exempt.
 */
export async function aiChargesSettledThrough(
  orgId: string,
  period: { from: Date; to: Date },
  now: Date = new Date()
): Promise<boolean> {
  const charging = aiCharging();
  if (!charging || charging.way !== 'postpaid' || isExemptOrg(charging, orgId)) return true;
  const end = period.to;
  const account = await runAsOrg(orgId, () =>
    prisma.orgBillingAccount.findUnique({ where: { orgId }, select: { chargedThrough: true } })
  );
  if (account && account.chargedThrough.getTime() >= end.getTime()) return true;
  if (now.getTime() < end.getTime() + INLINE_CHARGE_WINDOW_MS) return false;
  // Rows before the watermark are settled; rows past the sweep's look-back
  // (a day before now, as the sweep reads it) are never charged, so they
  // cannot hold the period. Nor can an own-key row: with no fee rate it is
  // settled with no entry, and a fee charged late is billed next period. Nor
  // a row not chargeable when made (t-1235): it is never charged.
  const starts = [period.from.getTime(), now.getTime() - SWEEP_LOOKBACK_MS];
  if (account) starts.push(account.chargedThrough.getTime());
  const from = new Date(Math.max(...starts));
  const waiting = await runAsOrg(
    orgId,
    () =>
      prisma.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "ai_cost_log" c
      WHERE c."orgId" = ${orgId}
        AND c."createdAt" >= ${from}
        AND c."createdAt" < ${end}
        AND c."chargeable" = true
        AND c."isLocal" = false
        AND c."ownKey" = false
        AND NOT EXISTS (
          SELECT 1 FROM "billing_ledger_entry" e WHERE e."costLogId" = c."id" AND e."part" = 0
        )
      LIMIT 1`
  );
  return waiting.length === 0;
}

/**
 * Inside the webhook's transaction, as the org: under `postpaid`, write the
 * subscription's currency to the org's account, when the app bills in it.
 * The account's currency (the app's first while it has none, which is what
 * its charges were priced in) changes only while the org has no charge.
 * Once a charge exists a different currency is logged at error and left for
 * config health to show: the charges already priced are in the account's
 * currency, and converting them would bill an amount nobody priced.
 *
 * @returns what it did.
 */
export async function syncSubscriptionCurrency(
  tx: Prisma.TransactionClient,
  orgId: string,
  currency: string | null | undefined,
  now: Date = new Date()
): Promise<'off' | 'none' | 'unchanged' | 'set' | 'mismatch' | 'unsupported'> {
  const charging = aiCharging();
  if (!charging || charging.way !== 'postpaid') return 'off';
  if (!currency) return 'none';
  const code = currency.toLowerCase();
  // Most deliveries change nothing: say so without holding the account row,
  // which every charge of the org waits on.
  const held = await tx.orgBillingAccount.findUnique({
    where: { orgId },
    select: { currency: true },
  });
  if (held?.currency === code) return 'unchanged';
  const account = await lockAccount(tx, orgId, now);
  if (account.currency === code) return 'unchanged';
  // The price book prices only the app's currencies: an account moved to
  // another would price every later call with no rate. It is left as it is,
  // and config health shows the subscription's currency against it.
  if (!charging.currencies.includes(code)) {
    logger.error("billing: the subscription's currency is not one the app bills in; not taken", {
      orgId,
      subscriptionCurrency: code,
      currencies: charging.currencies,
    });
    return 'unsupported';
  }
  // While the account has none, its charges are priced in the app's first.
  const pricedIn = account.currency ?? charging.currencies[0];
  if (pricedIn !== code) {
    const charged = await tx.billingLedgerEntry.findFirst({
      where: { orgId, kind: 'USAGE', amountMicros: { lt: 0n } },
      select: { id: true },
    });
    if (charged) {
      logger.error(
        "billing: the subscription's currency differs from the org's billing currency, and charges exist in it; not converted",
        { orgId, accountCurrency: pricedIn, subscriptionCurrency: code }
      );
      return 'mismatch';
    }
  }
  await tx.orgBillingAccount.update({ where: { orgId }, data: { currency: code } });
  return 'set';
}

/** Read across orgs: the audited system scope at `multi`, unscoped at `single`. */
function acrossOrgs<T>(reason: string, fn: () => Promise<T>): Promise<T> {
  return isMultiTenant() ? runAsSystem(reason, fn) : fn();
}

/** How far back config health looks for a postpaid org's charges. */
export const POSTPAID_HEALTH_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * Orgs charged under postpaid in the last 31 days whose subscription record
 * is not live at `provider` (none, ended, not yet paid for, or at another
 * provider), or is on a plan that does not bill `ai_charge_minor`: their
 * charges are recorded and nothing is billed. Empty when
 * the app does not bill after the period.
 */
export async function postpaidOrgsNotBilled(
  provider: string | null,
  now: Date = new Date()
): Promise<string[]> {
  const charging = aiCharging();
  if (!charging || charging.way !== 'postpaid') return [];
  // A live subscription bills these charges only on a plan billing the meter.
  const billing = registeredPlans()
    .filter((plan) => AI_CHARGE_METER_KEY in plan.meteredItems)
    .map((plan) => plan.key);
  const since = new Date(now.getTime() - POSTPAID_HEALTH_WINDOW_MS);
  const rows = await acrossOrgs(
    'billing: postpaid orgs with no live subscription',
    () =>
      prisma.$queryRaw<{ orgId: string }[]>`
      SELECT DISTINCT e."orgId"
      FROM "billing_ledger_entry" e
      WHERE e."kind" = 'USAGE'
        AND e."orgId" IS NOT NULL
        AND e."amountMicros" < 0
        AND e."occurredAt" >= ${since}
        AND NOT EXISTS (
          SELECT 1 FROM "org_billing_subscription" s
          WHERE s."orgId" = e."orgId"
            AND s."provider" = ${provider}
            AND s."status" IN ('ACTIVE', 'PAST_DUE')
            AND s."subscriptionRef" IS NOT NULL
            AND s."planKey" = ANY(${billing})
        )
      ORDER BY e."orgId"
      `
  );
  // Exempt orgs are left out before the list is cut, so they cannot crowd it out.
  return rows
    .map((row) => row.orgId)
    .filter((orgId) => !isExemptOrg(charging, orgId))
    .slice(0, 100);
}

/**
 * Orgs whose subscription is in a currency other than the org's billing
 * currency (the app's first while it has none): the webhook would not change
 * it, since charges exist, or the app does not bill in the subscription's.
 * Empty when the app does not bill after the period.
 */
export async function postpaidCurrencyMismatches(): Promise<
  { orgId: string; accountCurrency: string; subscriptionCurrency: string }[]
> {
  const charging = aiCharging();
  if (!charging || charging.way !== 'postpaid') return [];
  // The account's currency is the app's first while it has none.
  const first = charging.currencies[0] ?? null;
  return acrossOrgs(
    'billing: postpaid orgs whose subscription currency differs',
    () =>
      prisma.$queryRaw<{ orgId: string; accountCurrency: string; subscriptionCurrency: string }[]>`
      SELECT a."orgId", COALESCE(a."currency", ${first}) AS "accountCurrency",
             s."currency" AS "subscriptionCurrency"
      FROM "org_billing_account" a
      JOIN "org_billing_subscription" s ON s."orgId" = a."orgId"
      WHERE s."currency" IS NOT NULL
        AND COALESCE(a."currency", ${first}) IS DISTINCT FROM s."currency"
        AND s."status" IN ('ACTIVE', 'PAST_DUE')
      ORDER BY a."orgId"
      LIMIT 100`
  );
}
