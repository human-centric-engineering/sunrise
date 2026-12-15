/**
 * The `balanceTopUps` job: charging a top-up, and following it to its end
 * (§144 t-1218, `.context/billing/prepaid-balances.md#the-charge`).
 *
 * Per org, every tick, as the org. At rest (the app does not charge) and for an
 * exempt org it makes no query; for an org with no account, one read; for
 * any other, two (the account and any top-up in flight, which is followed
 * even once top-up is off).
 *
 * **Following a top-up already sent**, first, whether or not top-up is still
 * on (turning it off does not recall a charge):
 *
 * - one `PENDING` with no payment reference was never answered (the process
 *   died between inserting it and recording the answer): `chargeForPack` is
 *   asked again with the same `purchaseId`, which the contract makes safe;
 * - one `PENDING` with a reference for more than five minutes is fetched and
 *   reconciled, as the webhook would, so a lost event does not strand it;
 * - one still `PENDING` after 24 hours, or `NEEDS_CUSTOMER` after 24 hours,
 *   is failed, so it can never block the next for good.
 *
 * **Charging a new one**, for a marked account (or one below its threshold
 * that no debit marked), under the org's billing lock:
 *
 * 1. stop if a top-up is in flight: never two at once, by the check and by
 *    the partial unique index `billing_payment_one_top_up_in_flight`;
 * 2. stop, and clear the mark, if the balance is back at or above the threshold;
 * 3. under the app's `topUpPriceRise` of `pause` (Sunrise's default,
 *    t-1229), stop if the pack costs more in the price list in force, in the
 *    consent's currency and before tax, than the open consent's `priceMinor`:
 *    pause top-up for the price rise (`topUpPriceRoseAt`, which only agreeing
 *    to the terms again lifts), write no payment, and email the recipients once;
 *    an equal or lower price, or `charge`, charges the price in force;
 * 4. stop, clear the mark, and email the recipients once a month, if the pack
 *    would take the month's top-ups past the maximum (with tax as the app's
 *    `topUpMaximumIncludesTax` says);
 * 5. insert the `BillingPayment` (`PENDING`, `topUp`) and commit; then,
 *    outside the lock, call `chargeForPack` and record the answer.
 *
 * **The answer.** `paid` and `pending` record the reference and credit
 * nothing: the lot arrives by the webhook's reconcile, or this job's own
 * fetch. `needs_customer` waits in `NEEDS_CUSTOMER` and emails the recipients
 * the action link. `declined` and `no_payment_method` fail the top-up, pause
 * top-up on the account and email the recipients a link to buy a pack; it is
 * never retried. A throw records nothing, so the next tick asks again.
 *
 * **Who is told** (t-1234): every email goes to one list, built once per
 * email by `recipients()`: the org's OWNERs always, and the members the
 * app's who-may-buy answer admits (`buyersToTell()`, `lib/billing/buyers.ts`).
 */

import { Prisma } from '@prisma/client';

import { topUpPriceRiseOf } from '@/lib/billing/ai-charging';
import TopUpNeedsYouEmail from '@/emails/top-up-needs-you';
import TopUpStoppedEmail, { type TopUpStoppedReason } from '@/emails/top-up-stopped';
import { isExemptOrg, prepaidCharging, readSpendableBalance } from '@/lib/billing/balance/gate';
import { notifyBalanceMoved } from '@/lib/billing/balance/ledger';
import { packTaxInstruction } from '@/lib/billing/balance/packs';
import { reconcilePayment } from '@/lib/billing/balance/payments';
import {
  chargesWithoutCustomer,
  agreedPack,
  consentTaxInclusive,
  monthTopUpsMinor,
  packCurrency,
  packGone,
  priceRise,
  TOP_UP_IN_FLIGHT,
  utcMonthOf,
  wouldPassMaximum,
  type TopUpCharger,
} from '@/lib/billing/balance/top-up';
import { billingProvider } from '@/lib/billing/config';
import { billingTaxMode } from '@/lib/billing/plans';
import { publishedPriceBookVersion, resolveOrgPricing } from '@/lib/billing/price-book';
import {
  BillingPriceMissingError,
  type ChargeForPackAnswer,
  type ChargeForPackInput,
} from '@/lib/billing/provider';
import { ORG_BILLING_PAGE_PATH } from '@/lib/billing/routes';
import { lockOrgBilling } from '@/lib/billing/subscriptions';
import { BillingTaxUnsupportedError } from '@/lib/billing/tax';
import { prisma } from '@/lib/db/client';
import { emailLocaleForUser } from '@/lib/email/locale';
import { sendEmail } from '@/lib/email/send';
import { emailTranslator } from '@/lib/email/translate';
import { env } from '@/lib/env';
import { formatterFor } from '@/lib/i18n/format';
import { minorUnitExponent } from '@/lib/billing/currency';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { logger } from '@/lib/logging';
import { orgIdForCall, runAsOrg } from '@/lib/tenancy/context';
import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { buyersToTell, whoMayBuyRule } from '@/lib/billing/buyers';

/** A top-up `PENDING` this long with a reference is fetched and reconciled by the job. */
export const TOP_UP_FETCH_AFTER_MS = 5 * 60 * 1000;

/** A top-up still in flight this long is failed (`PENDING` or `NEEDS_CUSTOMER`). */
export const TOP_UP_GIVE_UP_MS = 24 * 60 * 60 * 1000;

const JOB_TRANSACTION = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 10_000,
  timeout: 20_000,
} as const;

/** What one org's run did. */
export interface TopUpRunResult {
  /** A new top-up was charged (whatever the provider answered). */
  charged: number;
  /** A top-up with no answer was asked again. */
  askedAgain: number;
  /** A pending top-up was fetched and reconciled. */
  fetched: number;
  /** A top-up was failed: declined, no card, or 24 hours in flight. */
  failed: number;
  /** The monthly maximum stopped a top-up. */
  atMaximum: number;
}

const EMPTY: TopUpRunResult = { charged: 0, askedAgain: 0, fetched: 0, failed: 0, atMaximum: 0 };

/** The payment row the job works on. */
const PAYMENT_FIELDS = {
  id: true,
  status: true,
  paymentRef: true,
  packKey: true,
  priceBookVersionId: true,
  currency: true,
  expectedMinor: true,
  createdAt: true,
} as const;
type TopUpPayment = Prisma.BillingPaymentGetPayload<{ select: typeof PAYMENT_FIELDS }>;

/**
 * The per-org maintenance job (`balanceTopUps`). Runs as the org the job
 * visits.
 */
export async function balanceTopUps(now: Date = new Date()): Promise<TopUpRunResult> {
  const charging = prepaidCharging();
  const orgId = orgIdForCall();
  if (!charging || orgId === null || isExemptOrg(charging, orgId)) return EMPTY;

  const account = await prisma.orgBillingAccount.findUnique({
    where: { orgId },
    select: {
      topUpEnabled: true,
      topUpPausedAt: true,
      topUpPriceRoseAt: true,
      topUpDueAt: true,
      topUpThresholdMicros: true,
      topUpMaximumNotifiedAt: true,
    },
  });
  if (!account) return EMPTY;

  const provider = await billingProvider();
  if (!provider || !chargesWithoutCustomer(provider)) return EMPTY;

  const result: TopUpRunResult = { ...EMPTY };
  const inFlight = await prisma.billingPayment.findFirst({
    where: { orgId, topUp: true, status: { in: [...TOP_UP_IN_FLIGHT] } },
    select: PAYMENT_FIELDS,
  });
  if (inFlight) {
    await follow(provider, orgId, inFlight, now, result);
    return result;
  }

  const threshold = account.topUpThresholdMicros;
  // A price-rise pause holds only while the app's rule pauses: an app that
  // moved to `charge` charges the org at the price in force (review round 2).
  const pausesOnRise = topUpPriceRiseOf(charging) === 'pause';
  if (
    !account.topUpEnabled ||
    account.topUpPausedAt !== null ||
    (pausesOnRise && account.topUpPriceRoseAt !== null) ||
    threshold === null
  ) {
    return result;
  }
  // Marked by a debit, or below the threshold with no mark (a mark lost).
  // An unmarked account the monthly maximum already stopped this month waits
  // for the next debit's mark rather than reserving again every tick.
  // Unmarked or not, the balance compared is the spendable one: a lot past
  // its date that no writer has lapsed yet marks nothing, yet the gate
  // already refuses on it (t-1243).
  if (account.topUpDueAt === null) {
    const notified = account.topUpMaximumNotifiedAt;
    if (notified !== null && notified.getTime() >= utcMonthOf(now).from.getTime()) return result;
  }
  if ((await readSpendableBalance(orgId, now)) >= threshold) {
    if (account.topUpDueAt !== null) await clearMark(orgId);
    return result;
  }
  await chargeNew(provider, orgId, now, result);
  return result;
}

async function clearMark(orgId: string): Promise<void> {
  await prisma.orgBillingAccount.updateMany({
    where: { orgId, topUpDueAt: { not: null } },
    data: { topUpDueAt: null },
  });
}

// ─── Following a top-up already sent ────────────────────────────────────────

async function follow(
  provider: TopUpCharger,
  orgId: string,
  payment: TopUpPayment,
  now: Date,
  result: TopUpRunResult
): Promise<void> {
  const age = now.getTime() - payment.createdAt.getTime();
  if (payment.status === 'PENDING' && payment.paymentRef === null && age < TOP_UP_GIVE_UP_MS) {
    // Inserted, and the answer never recorded: ask again, same purchase,
    // while the org still consents. Once top-up is off or its consent has
    // ended, it is failed instead: the charge may never have been sent, and
    // one that was is still credited by the webhook (review round 3).
    if (!(await stillConsents(orgId))) {
      const failed = await prisma.billingPayment.updateMany({
        where: { id: payment.id, status: 'PENDING', paymentRef: null, lot: null },
        data: { status: 'FAILED' },
      });
      if (failed.count > 0) result.failed += 1;
      return;
    }
    result.askedAgain += 1;
    await charge(provider, orgId, payment, now, result);
    return;
  }
  // A pending one is fetched after five minutes, so a lost event does not
  // strand it; one waiting for its cardholder once, before it is given up,
  // in case it was confirmed and the event was lost.
  const fetchNow =
    payment.paymentRef !== null &&
    ((payment.status === 'PENDING' && age >= TOP_UP_FETCH_AFTER_MS) || age >= TOP_UP_GIVE_UP_MS);
  if (fetchNow && payment.paymentRef !== null) {
    if (await fetchAndReconcile(provider, orgId, payment.paymentRef, now)) {
      result.fetched += 1;
    }
  }
  if (age < TOP_UP_GIVE_UP_MS) return;
  // In flight for 24 hours: failed, so it cannot block the next one for good.
  // A payment the provider later reports paid is lifted back by the webhook.
  const failed = await prisma.billingPayment.updateMany({
    where: { id: payment.id, status: { in: [...TOP_UP_IN_FLIGHT] }, lot: null },
    data: { status: 'FAILED' },
  });
  if (failed.count > 0) {
    // Not settled in 24 hours: top-up pauses, as after a decline, so the
    // card is not charged again the next tick while this one may still be
    // paid, and the owners are not emailed a fresh link each day (review
    // rounds 1 and 2). A pack bought through checkout resumes it.
    await prisma.orgBillingAccount.updateMany({
      where: { orgId, topUpEnabled: true, topUpPausedAt: null },
      data: { topUpPausedAt: now, topUpDueAt: null },
    });
  }
  if (failed.count > 0) {
    result.failed += 1;
    logger.warn('billing: a top-up still in flight after 24 hours is failed', {
      orgId,
      paymentId: payment.id,
      status: payment.status,
    });
  }
}

/** Whether the org has top-up on with a consent in force. */
async function stillConsents(orgId: string): Promise<boolean> {
  const [account, consent] = await Promise.all([
    prisma.orgBillingAccount.findUnique({ where: { orgId }, select: { topUpEnabled: true } }),
    prisma.topUpConsent.findFirst({ where: { orgId, endedAt: null }, select: { id: true } }),
  ]);
  return account?.topUpEnabled === true && consent !== null;
}

/** Fetch the payment and reconcile it, as the webhook does; whether it was fetched. */
async function fetchAndReconcile(
  provider: TopUpCharger,
  orgId: string,
  paymentRef: string,
  now: Date
): Promise<boolean> {
  try {
    const payment = await provider.fetchPayment(paymentRef);
    if (!payment) return false;
    const reconciled = await prisma.$transaction(async (tx) => {
      if (!(await lockOrgBilling(tx, orgId))) return null;
      return reconcilePayment(tx, { orgId, providerKey: provider.key, payment, now });
    }, JOB_TRANSACTION);
    if (reconciled) notifyBalanceMoved(orgId, reconciled.movedMicros);
    return reconciled !== null;
  } catch (error) {
    logger.warn('billing: fetching a pending top-up failed; the next tick tries again', {
      orgId,
      paymentRef,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// ─── Charging a new one ─────────────────────────────────────────────────────

/** The settings and price a new top-up is charged at, read under the lock. */
type Reserved =
  | { payment: TopUpPayment }
  | {
      payment: null;
      /** The maximum stopped it and the recipients are to be told (once a month). */
      tellMaximum?: { packLabel: string; maximumMinor: bigint; currency: string; month: Date };
      /** The price rose above the consent's and paused top-up: tell them, once (t-1229, t-1241). */
      tellPriceRise?: {
        reason: 'price_rise' | 'price_tax';
        packLabel: string;
        currency: string;
        agreedMinor: bigint;
        currentMinor: bigint;
        once: string;
      };
      /** The pack left the price list, or has no price in the consent's currency: paused, tell them once (t-1241). */
      tellGone?: {
        reason: 'pack_withdrawn' | 'pack_no_price';
        packLabel: string;
        currency: string;
        once: string;
      };
      /** The org's billing currency is not the one its maximum was agreed in: paused, tell them once (t-1245). */
      tellCurrency?: {
        packLabel: string;
        /** The consent's currency, which the maximum is in. */
        agreedCurrency: string;
        maximumMinor: bigint;
        /** The org's billing currency now, which a top-up would be charged in. */
        currency: string;
        once: string;
      };
    };

async function reserve(
  provider: TopUpCharger,
  orgId: string,
  now: Date,
  result: TopUpRunResult
): Promise<Reserved> {
  const none: Reserved = { payment: null };
  const charging = prepaidCharging();
  if (!charging) return none;
  const pricing = await resolveOrgPricing(orgId, now);

  return prisma.$transaction(async (tx): Promise<Reserved> => {
    if (!(await lockOrgBilling(tx, orgId))) return none;
    // Step 1: never two at once (the partial unique index holds it too).
    const open = await tx.billingPayment.findFirst({
      where: { orgId, topUp: true, status: { in: [...TOP_UP_IN_FLIGHT] } },
      select: { id: true },
    });
    if (open) return none;
    const account = await tx.orgBillingAccount.findUnique({
      where: { orgId },
      select: {
        topUpThresholdMicros: true,
        currency: true,
        topUpEnabled: true,
        topUpPausedAt: true,
        topUpPriceRoseAt: true,
        topUpPackKey: true,
        topUpMonthlyMaximumMinor: true,
        topUpMaximumNotifiedAt: true,
      },
    });
    const consent = await tx.topUpConsent.findFirst({
      where: { orgId, endedAt: null },
      select: {
        id: true,
        currency: true,
        priceMinor: true,
        packKey: true,
        priceBookVersionId: true,
        maximumIncludesTax: true,
      },
    });
    // No charge without consent: an account on with no open consent is
    // never charged (it cannot be made so through the API).
    if (
      !account?.topUpEnabled ||
      account.topUpPausedAt !== null ||
      (topUpPriceRiseOf(charging) === 'pause' && account.topUpPriceRoseAt !== null) ||
      !account.topUpPackKey ||
      account.topUpMonthlyMaximumMinor === null ||
      !consent ||
      account.topUpThresholdMicros === null
    ) {
      return none;
    }
    // Step 2, under the lock: a top-up or pack credited since the job's
    // first read may have lifted the balance (review round 2).
    if ((await readSpendableBalance(orgId, now)) >= account.topUpThresholdMicros) {
      await tx.orgBillingAccount.update({ where: { orgId }, data: { topUpDueAt: null } });
      return none;
    }
    if (!pricing) {
      logger.error('billing: no price list is published for a top-up; none charged', {
        orgId,
        packKey: account.topUpPackKey,
      });
      return none;
    }
    // The org's billing currency changed after the consent was agreed
    // (t-1245): a top-up would be charged in it, and a maximum agreed in
    // another currency cannot bound that charge. So under any rule for a
    // rise top-up pauses as for a withdrawn pack (only agreeing to new terms,
    // in the new currency, lifts it) and those told are emailed once. The
    // conditional write pauses once: a later tick finds it paused and does
    // nothing, with no error each tick. Before the pack's checks, since no
    // price in either currency can be charged under these terms.
    if (account.currency !== null && account.currency !== consent.currency) {
      const paused = await tx.orgBillingAccount.updateMany({
        where: { orgId, topUpEnabled: true, topUpPriceRoseAt: null },
        data: { topUpPriceRoseAt: now, topUpDueAt: null },
      });
      if (paused.count === 0) return none;
      logger.info('billing: the org’s currency is not the one its top-up was agreed in; paused', {
        orgId,
        consentId: consent.id,
        consentCurrency: consent.currency,
        currency: account.currency,
      });
      const listed = pricing.version.content.packs.find((p) => p.key === account.topUpPackKey);
      return {
        payment: null,
        tellCurrency: {
          packLabel: listed?.label ?? (await agreedPack(consent)).label ?? account.topUpPackKey,
          agreedCurrency: consent.currency,
          maximumMinor: account.topUpMonthlyMaximumMinor,
          currency: account.currency,
          once: `currency:${consent.id}:${account.currency}`,
        },
      };
    }
    // A pack withdrawn from the price list in force, or still listed with no
    // price in the consent's currency (t-1241): nothing can be charged under
    // any rule, so top-up pauses as for a price rise (only agreeing to new
    // terms lifts it) and those told are emailed once. The conditional write
    // pauses once: a later tick finds it paused and does nothing, with no
    // error each tick.
    // Looked for in the consent's currency under `pause`, and in the one
    // charged under `charge` (review round 1).
    const goneIn = packCurrency(charging, account, consent);
    const gone = packGone(pricing.version, account.topUpPackKey, goneIn);
    const pack = pricing.version.content.packs.find((p) => p.key === account.topUpPackKey);
    if (gone || !pack) {
      const paused = await tx.orgBillingAccount.updateMany({
        where: { orgId, topUpEnabled: true, topUpPriceRoseAt: null },
        data: { topUpPriceRoseAt: now, topUpDueAt: null },
      });
      if (paused.count === 0) return none;
      logger.info('billing: the top-up pack is no longer sold in the consent’s currency; paused', {
        orgId,
        packKey: account.topUpPackKey,
        consentId: consent.id,
        why: gone ?? 'withdrawn',
      });
      return {
        payment: null,
        tellGone: {
          reason: gone === 'no_price' ? 'pack_no_price' : 'pack_withdrawn',
          // Named as the consent's version named it when the list no longer does.
          packLabel: pack?.label ?? (await agreedPack(consent)).label ?? account.topUpPackKey,
          currency: goneIn,
          once: `pack:${consent.id}:${pricing.version.id}`,
        },
      };
    }
    // The consent's currency: one that differs paused above (t-1245).
    const currency = consent.currency;
    // Step 3 (t-1229): a price above the one agreed is not charged under
    // `pause`. Compared in the consent's currency, the list's price against
    // the price the consent recorded, as shown when agreed, with no tax
    // estimated; a price that stopped including tax at the same or a higher
    // amount is a rise too (t-1241). Under the lock, so racing ticks pause
    // once, and the conditional write tells them once.
    const listed = pack.prices[currency];
    if (topUpPriceRiseOf(charging) === 'pause' && listed) {
      const rise = priceRise(
        { priceMinor: consent.priceMinor, taxInclusive: await consentTaxInclusive(consent) },
        listed
      );
      if (rise) {
        const paused = await tx.orgBillingAccount.updateMany({
          where: { orgId, topUpEnabled: true, topUpPriceRoseAt: null },
          data: { topUpPriceRoseAt: now, topUpDueAt: null },
        });
        if (paused.count === 0) return none;
        logger.info('billing: the top-up pack’s price rose above the price agreed; paused', {
          orgId,
          packKey: pack.key,
          consentId: consent.id,
          why: rise,
        });
        return {
          payment: null,
          tellPriceRise: {
            reason: rise === 'tax' ? 'price_tax' : 'price_rise',
            packLabel: pack.label,
            currency: consent.currency,
            agreedMinor: consent.priceMinor,
            currentMinor: listed.priceMinor,
            once: `price:${consent.id}:${pricing.version.id}`,
          },
        };
      }
    }
    const price = listed;
    if (!price) {
      logger.error('billing: the top-up pack is not on sale in the org’s currency; none charged', {
        orgId,
        packKey: account.topUpPackKey,
        currency,
      });
      return none;
    }
    // A tax the provider cannot honour charges nothing, and writes no
    // payment: config health's billing_tax_unsupported says why (review round 1).
    try {
      packTaxInstruction({
        mode: billingTaxMode(),
        providerKey: provider.key,
        capability: provider.capabilities?.tax,
        taxAt: price.taxAt,
      });
    } catch (error) {
      if (!(error instanceof BillingTaxUnsupportedError)) throw error;
      logger.error('billing: a top-up cannot be charged with the tax the app chose; none charged', {
        orgId,
        packKey: pack.key,
      });
      return none;
    }

    // Step 4: the month's maximum, with tax as the app chose, and never on a
    // looser basis than the owner agreed to (t-1243): a maximum agreed as
    // including tax still counts tax after the app stops counting it.
    const includesTax = charging.topUpMaximumIncludesTax || consent.maximumIncludesTax;
    // Only this month's top-ups in the consent's currency count (t-1246).
    const month = await monthTopUpsMinor(tx, orgId, now, includesTax, currency);
    const next = {
      expectedMinor: price.priceMinor,
      taxInclusive: price.taxInclusive,
      amountMinor: null,
      taxMinor: null,
    };
    if (
      wouldPassMaximum({
        chargedMinor: month.chargedMinor,
        next,
        maximumMinor: account.topUpMonthlyMaximumMinor,
        includesTax,
        estimatedTaxRate: month.rate,
      })
    ) {
      result.atMaximum += 1;
      const { from } = utcMonthOf(now);
      const notified = account.topUpMaximumNotifiedAt;
      const tell = notified === null || notified.getTime() < from.getTime();
      await tx.orgBillingAccount.update({
        where: { orgId },
        data: { topUpDueAt: null, ...(tell ? { topUpMaximumNotifiedAt: from } : {}) },
      });
      return tell
        ? {
            payment: null,
            tellMaximum: {
              packLabel: pack.label,
              maximumMinor: account.topUpMonthlyMaximumMinor,
              currency,
              month: from,
            },
          }
        : none;
    }

    // Step 5: the payment, committed before the provider is called.
    // A price-rise pause left from a rule that paused is lifted by the charge.
    await tx.orgBillingAccount.update({
      where: { orgId },
      data: { topUpDueAt: null, ...(account.topUpPriceRoseAt ? { topUpPriceRoseAt: null } : {}) },
    });
    const payment = await tx.billingPayment.create({
      data: {
        orgId,
        provider: provider.key,
        topUp: true,
        packKey: pack.key,
        priceBookVersionId: pricing.version.id,
        currency,
        expectedMinor: price.priceMinor,
        taxInclusive: price.taxInclusive,
      },
      select: PAYMENT_FIELDS,
    });
    return { payment };
  }, JOB_TRANSACTION);
}

async function chargeNew(
  provider: TopUpCharger,
  orgId: string,
  now: Date,
  result: TopUpRunResult
): Promise<void> {
  let reserved: Reserved;
  try {
    reserved = await reserve(provider, orgId, now, result);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      // Another tick inserted one first: the partial unique index held.
      return;
    }
    throw error;
  }
  if (!reserved.payment) {
    const tell = reserved.tellMaximum;
    if (tell) {
      await sendQuietly(() =>
        emailStopped(orgId, 'monthly_maximum', tell, `month:${tell.month.toISOString()}`)
      );
    }
    const rose = reserved.tellPriceRise;
    if (rose) {
      await sendQuietly(() =>
        emailStopped(
          orgId,
          rose.reason,
          { packLabel: rose.packLabel, maximumMinor: 0n, currency: rose.currency, prices: rose },
          rose.once
        )
      );
    }
    const moved = reserved.tellCurrency;
    if (moved) {
      await sendQuietly(() =>
        emailStopped(
          orgId,
          'currency_changed',
          {
            packLabel: moved.packLabel,
            maximumMinor: moved.maximumMinor,
            // The maximum is written in the currency it was agreed in.
            maximumCurrency: moved.agreedCurrency,
            currency: moved.currency,
          },
          moved.once
        )
      );
    }
    const gone = reserved.tellGone;
    if (gone) {
      await sendQuietly(() =>
        emailStopped(
          orgId,
          gone.reason,
          { packLabel: gone.packLabel, maximumMinor: 0n, currency: gone.currency },
          gone.once
        )
      );
    }
    return;
  }
  result.charged += 1;
  await charge(provider, orgId, reserved.payment, now, result);
}

/** Call `chargeForPack` for the payment and record what it answered. */
async function charge(
  provider: TopUpCharger,
  orgId: string,
  payment: TopUpPayment,
  now: Date,
  result: TopUpRunResult
): Promise<void> {
  // Still ours to charge: org erasure (or anything else) may have failed it
  // since it was reserved (review round 1).
  const current = await prisma.billingPayment.findUnique({
    where: { id: payment.id },
    select: { status: true },
  });
  if (current?.status !== 'PENDING') return;
  const input = await chargeInput(provider, orgId, payment);
  let answer: ChargeForPackAnswer;
  if (input === 'tax_unsupported') return;
  if (input === 'pack_missing') {
    if (await failAndPause(orgId, payment.id, null, now)) result.failed += 1;
    return;
  }
  if (input === null) {
    answer = { status: 'no_payment_method' };
  } else {
    try {
      answer = await provider.chargeForPack(input);
    } catch (error) {
      if (error instanceof BillingPriceMissingError) {
        // The operator's setup, not the card: failed and paused, and logged
        // for staff. The owners are not asked to buy a pack that cannot be sold.
        logger.error('billing: the top-up pack’s price is not set up at the provider', {
          orgId,
          paymentId: payment.id,
          priceLookupKey: error.priceLookupKey,
        });
        if (await failAndPause(orgId, payment.id, null, now)) result.failed += 1;
        return;
      }
      // No answer: nothing recorded, so the next tick asks again.
      logger.error('billing: a top-up charge had no answer; the next tick asks again', {
        orgId,
        paymentId: payment.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
  await record(orgId, payment, answer, now, result);
}

/** What `chargeForPack` is given; `null` with no customer; refused for tax. */
async function chargeInput(
  provider: TopUpCharger,
  orgId: string,
  payment: TopUpPayment
): Promise<ChargeForPackInput | null | 'tax_unsupported' | 'pack_missing'> {
  const pack = await packOf(payment);
  const record = await prisma.orgBillingSubscription.findUnique({
    where: { orgId },
    select: { provider: true, customerRef: true, subscriptionRef: true },
  });
  const price = pack?.prices[payment.currency];
  let tax;
  try {
    tax = packTaxInstruction({
      mode: billingTaxMode(),
      providerKey: provider.key,
      capability: provider.capabilities?.tax,
      taxAt: price?.taxAt ?? 'purchase',
    });
  } catch (error) {
    if (!(error instanceof BillingTaxUnsupportedError)) throw error;
    // Nothing is charged untaxed: config health's billing_tax_unsupported says why.
    logger.error('billing: a top-up cannot be charged with the tax the app chose', {
      orgId,
      paymentId: payment.id,
    });
    await prisma.billingPayment.updateMany({
      where: { id: payment.id, status: 'PENDING' },
      data: { status: 'FAILED' },
    });
    return 'tax_unsupported';
  }
  if (!pack) {
    // The operator's price list, not the card: failed and paused with no
    // email, as a price missing at the provider is (review round 2).
    logger.error('billing: a top-up names a pack its price list version does not hold', {
      orgId,
      paymentId: payment.id,
      packKey: payment.packKey,
      priceBookVersionId: payment.priceBookVersionId,
    });
    return 'pack_missing';
  }
  if (record?.provider !== provider.key || !record.customerRef) return null;
  return {
    orgId,
    customerRef: record.customerRef,
    subscriptionRef: record.subscriptionRef,
    purchaseId: payment.id,
    priceLookupKey: pack.priceLookupKey,
    currency: payment.currency,
    ...(tax ? { tax } : {}),
  };
}

/** Fail the top-up and pause top-up on the account; whether this call failed it. */
async function failAndPause(
  orgId: string,
  paymentId: string,
  paymentRef: string | null,
  now: Date
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const failed = await tx.billingPayment.updateMany({
      where: { id: paymentId, status: 'PENDING', lot: null },
      data: { status: 'FAILED', ...(paymentRef ? { paymentRef } : {}) },
    });
    if (failed.count === 0) return false;
    await tx.orgBillingAccount.updateMany({
      where: { orgId, topUpEnabled: true },
      data: { topUpPausedAt: now, topUpDueAt: null },
    });
    return true;
  }, JOB_TRANSACTION);
}

/** Record the provider's answer. Every write is guarded by the row still being `PENDING`. */
async function record(
  orgId: string,
  payment: TopUpPayment,
  answer: ChargeForPackAnswer,
  now: Date,
  result: TopUpRunResult
): Promise<void> {
  const audit = (status: string, extra: Record<string, unknown> = {}) =>
    logAdminAction({
      // The job acted, not a person.
      userId: null,
      action: 'org.billing.top_up',
      entityType: 'org',
      entityId: orgId,
      actingOrgId: orgId,
      metadata: { paymentId: payment.id, packKey: payment.packKey, status, ...extra },
    });

  switch (answer.status) {
    case 'paid':
    case 'pending': {
      // Credits nothing: the lot arrives by the webhook, or this job's fetch.
      await prisma.billingPayment.updateMany({
        where: { id: payment.id, status: 'PENDING', paymentRef: null },
        data: { paymentRef: answer.paymentRef },
      });
      audit(answer.status, { paymentRef: answer.paymentRef });
      return;
    }
    case 'needs_customer': {
      const moved = await prisma.billingPayment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: { status: 'NEEDS_CUSTOMER', paymentRef: answer.paymentRef },
      });
      audit('needs_customer', { paymentRef: answer.paymentRef });
      if (moved.count > 0) await emailNeedsYou(orgId, payment, answer.actionUrl);
      return;
    }
    case 'declined':
    case 'no_payment_method': {
      const paymentRef = answer.status === 'declined' ? answer.paymentRef : null;
      if (await failAndPause(orgId, payment.id, paymentRef, now)) {
        result.failed += 1;
        audit(answer.status, answer.status === 'declined' ? { reason: answer.reason } : {});
        const label = (await packOf(payment))?.label ?? payment.packKey;
        await sendQuietly(() =>
          emailStopped(
            orgId,
            answer.status,
            { packLabel: label, maximumMinor: 0n, currency: payment.currency },
            `payment:${payment.id}`
          )
        );
      }
      return;
    }
  }
}

/** Send an email after the write it reports has committed; a failure is logged, never thrown. */
async function sendQuietly(send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (error) {
    logger.error('billing: a top-up email could not be sent', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The pack a top-up was charged for, in the price list version it was read from. */
async function packOf(payment: TopUpPayment) {
  const version = await publishedPriceBookVersion(payment.priceBookVersionId);
  return version?.content.packs.find((p) => p.key === payment.packKey) ?? null;
}

// ─── Telling the OWNERs, and whoever else may buy ───────────────────────────

/** A minor-unit amount as money in `locale`. */
export function moneyIn(locale: string, minor: bigint, currency: string): string {
  const major = Number(minor) / 10 ** minorUnitExponent(currency);
  return formatterFor(locale).number(major, {
    style: 'currency',
    currency: currency.toUpperCase(),
  });
}

/** Who is told of a top-up: a member's id, address and the language their email is written in. */
interface Recipient {
  id: string;
  email: string;
  where: Awaited<ReturnType<typeof emailLocaleForUser>>;
}

/** Members whose account erasure has not been requested (t-1241). */
const NOT_ERASING = { erasureRequestedAt: null } as const;

/**
 * The org's name and everyone told of its top-ups (t-1234): the one list
 * every top-up email is sent to. The members the app's who-may-buy answer
 * admits, asked per member with no session (`buyersToTell()`), and always
 * the org's OWNERs. With no answer set, or a billing init that failed, the
 * OWNERs alone. Either way a member whose account erasure is requested is
 * left out (t-1241). One member query; an address is used once, however many
 * members share it.
 */
async function recipients(orgId: string): Promise<{ org: string; recipients: Recipient[] } | null> {
  const ownersOnly = whoMayBuyRule() === 'owner';
  const user = { select: { id: true, email: true } } as const;
  const [org, members] = await Promise.all([
    // `Org` and `OrgMembership` are system models: no tenant scope is needed.
    prisma.org.findUnique({ where: { id: orgId }, select: { name: true } }),
    // A member whose account erasure is requested is told nothing (t-1241):
    // the erasure is under way, and the address is about to go.
    ownersOnly
      ? prisma.orgMembership
          .findMany({ where: { orgId, role: ORG_OWNER_ROLE, user: NOT_ERASING }, select: { user } })
          .then((rows) => rows.map((row) => ({ role: ORG_OWNER_ROLE, user: row.user })))
      : prisma.orgMembership.findMany({
          where: { orgId, user: NOT_ERASING },
          select: { role: true, user },
        }),
  ]);
  if (!org) return null;
  if (!members.some((member) => member.role === ORG_OWNER_ROLE)) {
    // Owners whose erasure is requested are left out above (t-1241), so say so.
    logger.warn(
      'billing: an org’s top-up has no owner to tell (owners awaiting erasure are left out)',
      {
        orgId,
      }
    );
  }
  const told = new Set(
    buyersToTell(
      orgId,
      members.map((member) => ({ userId: member.user.id, orgRole: member.role }))
    )
  );
  const list: Recipient[] = [];
  const addresses = new Set<string>();
  for (const { user: member } of members) {
    const address = member.email.trim().toLowerCase();
    if (!told.has(member.id) || addresses.has(address)) continue;
    addresses.add(address);
    list.push({ ...member, where: await emailLocaleForUser(member.id, { orgId }) });
  }
  return { org: org.name, recipients: list };
}

function billingUrl(query = ''): string {
  return `${env.BETTER_AUTH_URL.replace(/\/+$/, '')}${ORG_BILLING_PAGE_PATH}${query}`;
}

/** Email everyone told of top-ups the link where the cardholder confirms the payment. */
async function emailNeedsYou(
  orgId: string,
  payment: TopUpPayment,
  actionUrl: string
): Promise<void> {
  await sendQuietly(async () => {
    const found = await recipients(orgId);
    if (!found) return;
    const pack = (await packOf(payment))?.label ?? payment.packKey;
    for (const owner of found.recipients) {
      const price = moneyIn(owner.where.locale, payment.expectedMinor, payment.currency);
      await sendEmail({
        to: owner.email,
        subject: emailTranslator(owner.where, 'emails.topUpNeedsYou')('subject', {
          org: found.org,
        }),
        react: TopUpNeedsYouEmail({
          orgName: found.org,
          packLabel: pack,
          price,
          actionUrl,
          ...owner.where,
        }),
        idempotencyKey: `top-up-needs-you:${payment.id}:${owner.id}`,
      });
    }
  });
}

/** Email everyone told of top-ups that a top-up stopped, and why, with a link to the billing page. */
async function emailStopped(
  orgId: string,
  reason: TopUpStoppedReason,
  detail: {
    packLabel: string;
    maximumMinor: bigint;
    currency: string;
    /** The maximum's currency when it is not `currency` (t-1245). */
    maximumCurrency?: string;
    /** For `price_rise`: the price agreed and the price now, in `currency`. */
    prices?: { agreedMinor: bigint; currentMinor: bigint };
  },
  /** What makes the email once-only: the payment, the month, or the consent and price list. */
  once: string
): Promise<void> {
  const found = await recipients(orgId);
  if (!found) return;
  for (const owner of found.recipients) {
    await sendEmail({
      to: owner.email,
      subject: emailTranslator(owner.where, 'emails.topUpStopped')('subject', {
        org: found.org,
        reason,
      }),
      react: TopUpStoppedEmail({
        orgName: found.org,
        reason,
        packLabel: detail.packLabel,
        maximum: moneyIn(
          owner.where.locale,
          detail.maximumMinor,
          detail.maximumCurrency ?? detail.currency
        ),
        ...(detail.prices
          ? {
              agreedPrice: moneyIn(owner.where.locale, detail.prices.agreedMinor, detail.currency),
              newPrice: moneyIn(owner.where.locale, detail.prices.currentMinor, detail.currency),
            }
          : {}),
        // For the pack's code where a price is missing (t-1241).
        currencyCode: detail.currency.toUpperCase(),
        // A pack bought resumes a decline's pause, never a price rise's or a
        // withdrawn pack's: those need new terms (t-1229, t-1241).
        billingUrl: billingUrl(
          reason === 'declined' || reason === 'no_payment_method' ? '?topUp=paused' : ''
        ),
        ...owner.where,
      }),
      idempotencyKey: `top-up-stopped:${orgId}:${reason}:${once}:${owner.id}`,
    });
  }
}

/** Run the job for one org from a script (the smoke), as the org. */
export function balanceTopUpsFor(orgId: string, now: Date = new Date()): Promise<TopUpRunResult> {
  return runAsOrg(orgId, () => balanceTopUps(now));
}
