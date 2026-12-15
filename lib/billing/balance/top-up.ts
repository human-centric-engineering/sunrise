/**
 * Automatic top-up's settings and consent (§144 t-1218,
 * `.context/billing/prepaid-balances.md#automatic-top-up`).
 *
 * An org's OWNER turns top-up on, or changes its three settings (the
 * threshold, the pack, the monthly maximum), by agreeing to terms the API
 * renders from the catalogue in the viewer's language ({@link topUpTerms}).
 * Agreeing writes a `TopUpConsent` with the exact text and its locale, the
 * settings and the price list version, and ends the earlier consent, in one
 * transaction under the org's billing lock. Turning top-up off ends the
 * consent at once and asks for nothing. Every refusal is decided before
 * anything is written: `provider_cannot` under a provider that cannot charge
 * without the customer, with a sentence saying so.
 *
 * The charge itself is the `balanceTopUps` job's
 * (`lib/billing/balance/top-up-job.ts`); the mark it acts on is
 * `markTopUpDue()` in the ledger. The arithmetic of the monthly maximum is
 * pure ({@link monthChargedMinor}, {@link wouldPassMaximum}), so it is tested
 * without a database.
 *
 * Who may call it is the route's business: an org OWNER, acting in it.
 */

import { createHash } from 'node:crypto';
import { createTranslator } from 'next-intl';
import { Prisma, type BillingPaymentStatus } from '@prisma/client';

import { topUpPriceRiseOf, type AiCharging } from '@/lib/billing/ai-charging';
import { prepaidCharging } from '@/lib/billing/balance/gate';
import { lockAccount } from '@/lib/billing/balance/ledger';
import { MAX_BALANCE_MICROS } from '@/lib/billing/balance/debit';
import { orgCurrency } from '@/lib/billing/balance/packs';
import { billingProvider, billingProviderChargesWithoutCustomer } from '@/lib/billing/config';
import { minorUnitExponent } from '@/lib/billing/currency';
import {
  priceBookVersionAt,
  publishedPriceBookVersion,
  resolveOrgPricing,
  type PublishedPriceBookVersion,
} from '@/lib/billing/price-book';
import type { BillingProvider } from '@/lib/billing/provider';
import { lockOrgBilling } from '@/lib/billing/subscriptions';
import { prisma } from '@/lib/db/client';
import { messagesFor } from '@/lib/i18n/catalogue';
import { I18N_FORMATS, formatterFor } from '@/lib/i18n/format';
import { runAsOrg } from '@/lib/tenancy/context';

/** The largest amount a `BigInt` column holds: 2⁶³ − 1. */
const MAX_STORED_MINOR = 9_223_372_036_854_775_807n;

/** A top-up the provider has not finished with: what keeps a second from starting. */
export const TOP_UP_IN_FLIGHT: readonly BillingPaymentStatus[] = ['PENDING', 'NEEDS_CUSTOMER'];

/** A top-up that counts toward the month's maximum: paid, or still in flight. */
export const TOP_UP_COUNTED: readonly BillingPaymentStatus[] = [
  'PENDING',
  'NEEDS_CUSTOMER',
  'PAID',
  'REFUNDED',
];

/** Why a top-up setting was refused. Nothing was written. */
export type TopUpErrorCode =
  | 'BILLING_OFF'
  | 'AI_CHARGING_OFF'
  /** The provider in use cannot charge a saved card without the customer. */
  | 'PROVIDER_CANNOT'
  | 'ORG_NOT_FOUND'
  | 'UNKNOWN_PACK'
  /** No price list is published, or the pack has no price in the org's currency. */
  | 'NOT_PURCHASABLE'
  /** A setting is out of range: the field and why are in the message. */
  | 'INVALID'
  /** The terms agreed to are not the terms these settings show now (a price changed). */
  | 'TERMS_CHANGED';

export class TopUpError extends Error {
  constructor(
    readonly code: TopUpErrorCode,
    message: string,
    /** For `INVALID`: the field. */
    readonly field?: string
  ) {
    super(message);
    this.name = 'TopUpError';
  }
}

/** The sentence an owner reads when the provider cannot charge without them. */
export function topUpProviderCannotMessage(providerKey: string): string {
  return `This app's payment provider ("${providerKey}") cannot charge a saved card without you present, so automatic top-up cannot be turned on. Buy packs as you need them, or ask platform staff to fix the billing setup.`;
}

/** An adapter that tops up: the capability, and both methods. */
export type TopUpCharger = BillingProvider &
  Required<Pick<BillingProvider, 'chargeForPack' | 'fetchPayment'>>;

/** Whether an adapter can charge a top-up: the capability, and both methods. */
export function chargesWithoutCustomer(provider: BillingProvider): provider is TopUpCharger {
  return (
    provider.capabilities?.chargeWithoutCustomer === true &&
    typeof provider.chargeForPack === 'function' &&
    typeof provider.fetchPayment === 'function'
  );
}

// ─── The monthly maximum ────────────────────────────────────────────────────

/** The UTC calendar month `now` is in: its first instant, and the next month's. */
export function utcMonthOf(now: Date): { from: Date; to: Date } {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { from, to };
}

/** A top-up as the maximum reads it. */
export interface CountedTopUp {
  expectedMinor: bigint;
  taxInclusive: boolean;
  /** What the provider says was paid before tax, and its tax; null until paid. */
  amountMinor: bigint | null;
  taxMinor: bigint | null;
}

/**
 * The tax an exclusive price is expected to carry, before it is paid:
 * `price × taxMinor ÷ amountMinor` of the org's last paid payment, rounded
 * up, or zero when it has none. Only an estimate (rates differ by place and
 * change), so the maximum is held to the tax actually charged once each
 * top-up is paid.
 */
export function estimatedTaxMinor(
  priceMinor: bigint,
  lastPaid: { amountMinor: bigint; taxMinor: bigint } | null
): bigint {
  if (!lastPaid || lastPaid.amountMinor <= 0n || lastPaid.taxMinor <= 0n) return 0n;
  const numerator = priceMinor * lastPaid.taxMinor;
  return (numerator + lastPaid.amountMinor - 1n) / lastPaid.amountMinor;
}

/**
 * What one top-up counts toward the month's maximum, in minor units. Paid:
 * what was charged, with its tax when the maximum includes tax. Not yet
 * paid: its price, plus the estimated tax when the maximum includes tax and
 * the price does not; an inclusive price counts whole either way (it cannot
 * be split before the provider says what the tax was).
 */
export function countedMinor(
  topUp: CountedTopUp,
  includesTax: boolean,
  estimatedTaxRate: { amountMinor: bigint; taxMinor: bigint } | null
): bigint {
  if (topUp.amountMinor !== null) {
    return includesTax ? topUp.amountMinor + (topUp.taxMinor ?? 0n) : topUp.amountMinor;
  }
  if (!includesTax || topUp.taxInclusive) return topUp.expectedMinor;
  return topUp.expectedMinor + estimatedTaxMinor(topUp.expectedMinor, estimatedTaxRate);
}

/** What the month's top-ups count toward its maximum, paid and in flight. */
export function monthChargedMinor(
  topUps: readonly CountedTopUp[],
  includesTax: boolean,
  estimatedTaxRate: { amountMinor: bigint; taxMinor: bigint } | null
): bigint {
  return topUps.reduce(
    (sum, topUp) => sum + countedMinor(topUp, includesTax, estimatedTaxRate),
    0n
  );
}

/** Whether charging `next` would take the month's top-ups past `maximumMinor`. */
export function wouldPassMaximum(input: {
  chargedMinor: bigint;
  next: CountedTopUp;
  maximumMinor: bigint;
  includesTax: boolean;
  estimatedTaxRate: { amountMinor: bigint; taxMinor: bigint } | null;
}): boolean {
  const next = countedMinor(input.next, input.includesTax, input.estimatedTaxRate);
  return input.chargedMinor + next > input.maximumMinor;
}

/** The org's last paid payment with an amount, for {@link estimatedTaxMinor}. */
export async function lastPaidTaxRate(
  tx: Prisma.TransactionClient,
  orgId: string
): Promise<{ amountMinor: bigint; taxMinor: bigint } | null> {
  const paid = await tx.billingPayment.findFirst({
    where: { orgId, status: { in: ['PAID', 'REFUNDED'] }, amountMinor: { gt: 0n } },
    orderBy: { paidAt: 'desc' },
    select: { amountMinor: true, taxMinor: true },
  });
  return paid?.amountMinor
    ? { amountMinor: paid.amountMinor, taxMinor: paid.taxMinor ?? 0n }
    : null;
}

/**
 * What the org's top-ups this UTC month count toward its maximum. A refund
 * gives no room back: the maximum is what may be charged to the card in a
 * month, and the charge was made (t-1218's call).
 *
 * Only top-ups charged in `currency`, the open consent's, are counted
 * (t-1246): the maximum was agreed in it, and Sunrise holds no exchange
 * rates, so a top-up in another currency cannot be added to it. A currency
 * change therefore starts the month's count again in the new currency. The
 * job's maximum check and the billing page's "this month" both read this.
 */
export async function monthTopUpsMinor(
  tx: Prisma.TransactionClient,
  orgId: string,
  now: Date,
  includesTax: boolean,
  currency: string
): Promise<{ chargedMinor: bigint; rate: { amountMinor: bigint; taxMinor: bigint } | null }> {
  const { from, to } = utcMonthOf(now);
  const [topUps, rate] = await Promise.all([
    tx.billingPayment.findMany({
      where: {
        orgId,
        topUp: true,
        currency,
        status: { in: [...TOP_UP_COUNTED] },
        createdAt: { gte: from, lt: to },
      },
      select: { expectedMinor: true, taxInclusive: true, amountMinor: true, taxMinor: true },
    }),
    lastPaidTaxRate(tx, orgId),
  ]);
  return { chargedMinor: monthChargedMinor(topUps, includesTax, rate), rate };
}

// ─── The terms ──────────────────────────────────────────────────────────────

/** The three settings an owner chooses. */
export interface TopUpSettingsInput {
  /** Below this balance a top-up is charged, in micros of the balance's unit. */
  thresholdMicros: bigint;
  packKey: string;
  /** The most charged in a UTC month, in minor units of the org's currency. */
  monthlyMaximumMinor: bigint;
}

/** The terms an owner agrees to, as shown, and what they were made from. */
export interface TopUpTerms {
  /** The exact text shown, paragraphs separated by a blank line. */
  text: string;
  locale: string;
  /** SHA-256 of the locale, the settings and the text: what the owner sends back to agree. */
  digest: string;
  packKey: string;
  packLabel: string;
  currency: string;
  priceMinor: bigint;
  taxInclusive: boolean;
  maximumIncludesTax: boolean;
  priceBookVersionId: string;
}

/**
 * The terms' digest: SHA-256 of the locale, the text and the exact settings,
 * so a threshold the text rounds (a count of units to two places) cannot be
 * agreed to under another one's text (review round 1).
 */
export function termsDigest(locale: string, text: string, settings: TopUpSettingsInput): string {
  const exact = `${settings.thresholdMicros}|${settings.packKey}|${settings.monthlyMaximumMinor}`;
  return createHash('sha256').update(`${locale}\n${exact}\n${text}`).digest('hex');
}

/** A minor-unit amount as money in `locale`. */
function money(locale: string, minor: bigint, currency: string): string {
  const exponent = minorUnitExponent(currency);
  const major = Number(minor) / 10 ** exponent;
  return formatterFor(locale).number(major, {
    style: 'currency',
    currency: currency.toUpperCase(),
  });
}

/** An amount of balance in `locale`: a count of the app's unit. */
function balanceAmount(locale: string, micros: bigint, charging: AiCharging): string {
  const major = Number(micros) / 1_000_000;
  const count = formatterFor(locale).number(major, { maximumFractionDigits: 2 });
  const shown = Math.round(major * 100) / 100;
  return `${count} ${shown === 1 ? charging.unit.singular : charging.unit.plural}`;
}

/**
 * The terms an OWNER agrees to for these settings, in `locale`, from the
 * catalogue (`admin.billing.topUp.terms`): the pack and its price; what a
 * price rise does, in the wording for the app's `topUpPriceRise` (t-1229:
 * `priceRisePause`, or `priceRiseCharge`), each saying only what the job
 * then does; the threshold; the monthly maximum and whether it includes tax;
 * that charges are made without them, to the card saved at their last
 * purchase; and how to turn it off, at once.
 *
 * Read through `messagesFor(locale)`, so an app's `overridePlatformMessages()`
 * of a paragraph is what is shown, digested and stored. An app that promises
 * notice of a price change in its wording sends that notice itself.
 *
 * @throws {TopUpError} as {@link setTopUp} refuses.
 */
export async function topUpTerms(
  orgId: string,
  settings: TopUpSettingsInput,
  locale: string,
  now: Date = new Date()
): Promise<TopUpTerms> {
  const { charging, priced } = await resolveTopUp(orgId, settings, now);
  const t = createTranslator({
    locale,
    messages: messagesFor(locale),
    namespace: 'admin.billing.topUp.terms',
    formats: I18N_FORMATS,
  });
  const price = money(locale, priced.priceMinor, priced.currency);
  const paragraphs = [
    t('pack', {
      threshold: balanceAmount(locale, settings.thresholdMicros, charging),
      pack: priced.packLabel,
      price,
      taxInclusive: String(priced.taxInclusive),
    }),
    topUpPriceRiseOf(charging) === 'pause' ? t('priceRisePause') : t('priceRiseCharge'),
    t('maximum', {
      maximum: money(locale, settings.monthlyMaximumMinor, priced.currency),
      includesTax: String(charging.topUpMaximumIncludesTax),
    }),
    t('card'),
    t('off'),
  ];
  const text = paragraphs.join('\n\n');
  return {
    text,
    locale,
    digest: termsDigest(locale, text, settings),
    packKey: priced.packKey,
    packLabel: priced.packLabel,
    currency: priced.currency,
    priceMinor: priced.priceMinor,
    taxInclusive: priced.taxInclusive,
    maximumIncludesTax: charging.topUpMaximumIncludesTax,
    priceBookVersionId: priced.priceBookVersionId,
  };
}

/** The checks every setting passes, in order, and the pack priced. */
async function resolveTopUp(
  orgId: string,
  settings: TopUpSettingsInput,
  now: Date
): Promise<{
  charging: AiCharging;
  priced: {
    packKey: string;
    packLabel: string;
    currency: string;
    priceMinor: bigint;
    taxInclusive: boolean;
    priceBookVersionId: string;
  };
}> {
  const charging = await assertMayTopUp();
  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) throw new TopUpError('ORG_NOT_FOUND', 'Organisation not found');

  if (settings.thresholdMicros < 0n || settings.thresholdMicros > MAX_BALANCE_MICROS) {
    throw new TopUpError(
      'INVALID',
      'The threshold must be zero or more, and within what a balance can hold.',
      'thresholdMicros'
    );
  }
  const pricing = await resolveOrgPricing(orgId, now);
  if (!pricing) {
    throw new TopUpError(
      'NOT_PURCHASABLE',
      'No price list has been published, so automatic top-up cannot be set up yet.'
    );
  }
  const pack = pricing.version.content.packs.find((p) => p.key === settings.packKey);
  if (!pack) {
    throw new TopUpError('UNKNOWN_PACK', `No pack has the key ${settings.packKey}`, 'packKey');
  }
  const currency = await orgCurrency(orgId, charging);
  const price = pack.prices[currency];
  if (!price) {
    throw new TopUpError(
      'NOT_PURCHASABLE',
      `The ${pack.label} pack has no price in ${currency.toUpperCase()}, the currency this organisation is billed in.`
    );
  }
  if (settings.monthlyMaximumMinor > MAX_STORED_MINOR) {
    throw new TopUpError('INVALID', 'The monthly maximum is too large.', 'monthlyMaximumMinor');
  }
  // With the maximum counting tax and the price excluding it, one top-up
  // counts its price and its estimated tax (review round 2).
  const withTax =
    charging.topUpMaximumIncludesTax && !price.taxInclusive
      ? price.priceMinor +
        estimatedTaxMinor(
          price.priceMinor,
          await runAsOrg(orgId, () => lastPaidTaxRate(prisma, orgId))
        )
      : price.priceMinor;
  if (settings.monthlyMaximumMinor < withTax) {
    throw new TopUpError(
      'INVALID',
      withTax > price.priceMinor
        ? `The monthly maximum must be at least the ${pack.label} pack's price with its tax, or no top-up could ever be made.`
        : `The monthly maximum must be at least the ${pack.label} pack's price, or no top-up could ever be made.`,
      'monthlyMaximumMinor'
    );
  }
  return {
    charging,
    priced: {
      packKey: pack.key,
      packLabel: pack.label,
      currency,
      priceMinor: price.priceMinor,
      taxInclusive: price.taxInclusive,
      priceBookVersionId: pricing.version.id,
    },
  };
}

/**
 * Billing is on, the app charges for AI use, and the provider can
 * charge without the customer; else the refusal, with a sentence.
 */
async function assertMayTopUp(): Promise<AiCharging> {
  const provider = await billingProvider();
  if (!provider) throw new TopUpError('BILLING_OFF', 'Billing is not switched on');
  const charging = prepaidCharging();
  if (!charging) {
    throw new TopUpError('AI_CHARGING_OFF', 'AI charging is off: there is no balance to top up.');
  }
  if (!chargesWithoutCustomer(provider)) {
    throw new TopUpError('PROVIDER_CANNOT', topUpProviderCannotMessage(provider.key));
  }
  return charging;
}

// ─── Turning it on, changing it, turning it off ─────────────────────────────

const SETTINGS_TRANSACTION = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 10_000,
  timeout: 10_000,
} as const;

/** What turning top-up on or changing it did. */
export interface TopUpSet {
  consentId: string;
  /** The consent it ended, if any. */
  endedConsentId: string | null;
  /**
   * The provider holds no card saved for top-ups: top-up is on and waits,
   * paused, until a pack bought through checkout saves one (`POST
   * …/billing/packs/checkout`, which saves the card while top-up is on).
   */
  cardNeeded: boolean;
}

/**
 * Whether the org has a card saved for top-ups at `providerKey`: a paid pack
 * whose checkout saved it, or a paid top-up. The provider is the last word
 * (`no_payment_method` pauses top-up), so this only decides whether to ask
 * for a card first.
 */
async function hasSavedCard(
  tx: Prisma.TransactionClient,
  orgId: string,
  providerKey: string
): Promise<boolean> {
  const saved = await tx.billingPayment.findFirst({
    where: {
      orgId,
      provider: providerKey,
      status: { in: ['PAID', 'REFUNDED'] },
      OR: [{ savesPaymentMethod: true }, { topUp: true }],
    },
    select: { id: true },
  });
  return saved !== null;
}

/**
 * Turn top-up on, or change its settings, as `userId` agreeing to the terms
 * whose digest is `agreedDigest`. The terms are rendered again here, in
 * `locale`, and must be the ones agreed to: a price that changed since they
 * were shown is `TERMS_CHANGED`, and the owner is shown the new ones.
 *
 * @throws {TopUpError}
 */
export async function setTopUp(input: {
  orgId: string;
  userId: string;
  settings: TopUpSettingsInput;
  locale: string;
  agreedDigest: string;
  now?: Date;
}): Promise<TopUpSet> {
  const now = input.now ?? new Date();
  const terms = await topUpTerms(input.orgId, input.settings, input.locale, now);
  if (terms.digest !== input.agreedDigest) {
    throw new TopUpError(
      'TERMS_CHANGED',
      'The terms for these settings have changed since they were shown (a price may have changed). Read them again and agree to the new ones.'
    );
  }
  const provider = await billingProvider();
  const providerKey = provider?.key ?? '';
  return runAsOrg(input.orgId, () =>
    prisma.$transaction(async (tx) => {
      if (!(await lockOrgBilling(tx, input.orgId))) {
        throw new TopUpError('ORG_NOT_FOUND', 'Organisation not found');
      }
      // Makes the account on first need, and holds it while it changes.
      const account = await lockAccount(tx, input.orgId, now);
      const current = await tx.orgBillingAccount.findUnique({
        where: { orgId: input.orgId },
        select: { topUpPausedAt: true, topUpMonthlyMaximumMinor: true, topUpPriceRoseAt: true },
      });
      const open = await tx.topUpConsent.findFirst({
        where: { orgId: input.orgId, endedAt: null },
        select: { id: true },
      });
      // The newest consent, open or ended (turned off keeps the maximum and
      // its notice): the currency the account's maximum was agreed in.
      const last = await tx.topUpConsent.findFirst({
        where: { orgId: input.orgId },
        orderBy: { agreedAt: 'desc' },
        select: { currency: true },
      });
      if (open) {
        await tx.topUpConsent.update({ where: { id: open.id }, data: { endedAt: now } });
      }
      const consent = await tx.topUpConsent.create({
        data: {
          orgId: input.orgId,
          userId: input.userId,
          text: terms.text,
          locale: terms.locale,
          thresholdMicros: input.settings.thresholdMicros,
          packKey: terms.packKey,
          currency: terms.currency,
          priceMinor: terms.priceMinor,
          monthlyMaximumMinor: input.settings.monthlyMaximumMinor,
          maximumIncludesTax: terms.maximumIncludesTax,
          priceBookVersionId: terms.priceBookVersionId,
          agreedAt: now,
        },
        select: { id: true },
      });
      const cardNeeded = !(await hasSavedCard(tx, input.orgId, providerKey));
      // Already paused stays paused, even across turning it off and on: a
      // declined charge is lifted only by a pack bought with the card saved,
      // never by changing a setting (review round 2). A price-rise pause is
      // the one agreeing lifts (t-1229): its own column, cleared below.
      const pausedAt = current?.topUpPausedAt ?? (cardNeeded ? now : null);
      // A higher maximum may leave room this month, so the owners may be
      // told again; any other change keeps this month's notice (round 2).
      // A maximum in another currency is a new count (t-1246): the month's
      // top-ups are counted again in it, so this month's notice is cleared
      // too, and minor units of two currencies are never compared.
      const previousMaximum = current?.topUpMonthlyMaximumMinor ?? null;
      const raised =
        previousMaximum === null ||
        (last !== null && last.currency !== terms.currency) ||
        input.settings.monthlyMaximumMinor > previousMaximum;
      await tx.orgBillingAccount.update({
        where: { id: account.id },
        data: {
          topUpEnabled: true,
          topUpThresholdMicros: input.settings.thresholdMicros,
          topUpPackKey: terms.packKey,
          topUpMonthlyMaximumMinor: input.settings.monthlyMaximumMinor,
          topUpPausedAt: pausedAt,
          topUpPriceRoseAt: null,
          // The job decides afresh against the new threshold.
          topUpDueAt: null,
          ...(raised ? { topUpMaximumNotifiedAt: null } : {}),
        },
      });
      return { consentId: consent.id, endedConsentId: open?.id ?? null, cardNeeded };
    }, SETTINGS_TRANSACTION)
  );
}

/**
 * Turn top-up off: the consent ends now and the settings are cleared of
 * their pause and mark. A charge already sent is not recalled; the job still
 * follows it to its end. Asks for nothing, and is allowed whatever the
 * provider can do, so an org can always stop being charged.
 */
export async function turnOffTopUp(
  orgId: string,
  now: Date = new Date()
): Promise<{ endedConsentId: string | null; wasOn: boolean }> {
  return runAsOrg(orgId, () =>
    prisma.$transaction(async (tx) => {
      if (!(await lockOrgBilling(tx, orgId))) {
        throw new TopUpError('ORG_NOT_FOUND', 'Organisation not found');
      }
      return endTopUp(tx, orgId, now);
    }, SETTINGS_TRANSACTION)
  );
}

/** Top-up off and its consent ended, inside a transaction that holds the billing lock. */
export async function endTopUp(
  tx: Prisma.TransactionClient,
  orgId: string,
  now: Date
): Promise<{ endedConsentId: string | null; wasOn: boolean }> {
  const open = await tx.topUpConsent.findFirst({
    where: { orgId, endedAt: null },
    select: { id: true },
  });
  if (open) await tx.topUpConsent.update({ where: { id: open.id }, data: { endedAt: now } });
  const off = await tx.orgBillingAccount.updateMany({
    where: { orgId, topUpEnabled: true },
    // The pause is kept: turning top-up off and on again does not lift a
    // declined charge's pause (review round 2).
    data: { topUpEnabled: false, topUpDueAt: null },
  });
  return { endedConsentId: open?.id ?? null, wasOn: off.count > 0 };
}

/**
 * Before an org's erasure cancels its subscriptions
 * (`prepaid-balances.md#privacy-export-and-erasure`): top-up off, its
 * consent ended, and any top-up in flight failed, so the job charges nothing
 * more for it. A payment the provider later reports paid is still credited
 * by the webhook while the org exists. Whether anything was stopped.
 */
export async function stopTopUpForErasure(orgId: string, now: Date = new Date()): Promise<boolean> {
  return runAsOrg(orgId, () =>
    prisma.$transaction(async (tx) => {
      if (!(await lockOrgBilling(tx, orgId))) return false;
      const ended = await endTopUp(tx, orgId, now);
      const failed = await tx.billingPayment.updateMany({
        where: { orgId, topUp: true, status: { in: [...TOP_UP_IN_FLIGHT] }, lot: null },
        data: { status: 'FAILED' },
      });
      return ended.wasOn || ended.endedConsentId !== null || failed.count > 0;
    }, SETTINGS_TRANSACTION)
  );
}

// ─── What the owner sees ────────────────────────────────────────────────────

// ─── The pack's price against the consent's (t-1229, t-1241) ────────────────

/**
 * Why the pack cannot be charged at all, whatever the app's rule for a rise
 * (t-1241): it has left the price list in force (`withdrawn`), or it is still
 * listed with no price in the consent's currency (`no_price`). `null` while
 * it is on sale in that currency.
 */
export type PackGone = 'withdrawn' | 'no_price';

/** The pack's state in a price list version, for a consent in `currency`. */
export function packGone(
  version: PublishedPriceBookVersion | null,
  packKey: string,
  currency: string
): PackGone | null {
  const pack = version?.content.packs.find((p) => p.key === packKey);
  if (!pack) return 'withdrawn';
  return pack.prices[currency] ? null : 'no_price';
}

/**
 * The pack as the consent agreed to it (t-1241): its label, and whether its
 * price included tax. The consent stores the price as shown and the published
 * version it was read from, which can never change, so both are read from
 * that version: the pack, and its price in the consent's currency. `null`
 * fields when that version does not hold them (it cannot happen through the
 * API, which renders the terms from it); then only the listed amounts are
 * compared, as before t-1241, and the pack is named by its key.
 */
export async function agreedPack(consent: {
  priceBookVersionId: string;
  packKey: string;
  currency: string;
}): Promise<{ label: string | null; taxInclusive: boolean | null }> {
  const version = await publishedPriceBookVersion(consent.priceBookVersionId);
  const pack = version?.content.packs.find((p) => p.key === consent.packKey);
  const price = pack?.prices[consent.currency];
  return { label: pack?.label ?? null, taxInclusive: price ? price.taxInclusive : null };
}

/** Whether the consent's price included tax (t-1241); `null` when its version cannot say. */
export async function consentTaxInclusive(consent: {
  priceBookVersionId: string;
  packKey: string;
  currency: string;
}): Promise<boolean | null> {
  return (await agreedPack(consent)).taxInclusive;
}

/**
 * The currency a withdrawn pack's price is looked for in (t-1241, review
 * round 1): under `pause` the consent's, the only one its price can be shown
 * not to have risen in; under `charge` the one the job charges, the
 * account's, else the consent's. An account currency other than the
 * consent's pauses top-up before the pack is looked at (t-1245), so where
 * the pack's state decides anything the two are the same.
 */
export function packCurrency(
  charging: AiCharging | null,
  account: { currency: string | null },
  consent: { currency: string }
): string {
  return charging && topUpPriceRiseOf(charging) === 'charge'
    ? (account.currency ?? consent.currency)
    : consent.currency;
}

/**
 * Whether the pack's listed price now is a rise over the price agreed, and
 * why (t-1229, t-1241). Listed prices are compared, in the consent's currency;
 * no tax is estimated:
 *
 * - `tax`: the price agreed included tax and the price now has tax added, at
 *   the same or a higher listed amount (£40 including tax becoming £40 plus
 *   tax costs the org more);
 * - `price`: a higher listed amount, with no such switch;
 * - `null`: the same or a lower amount, including a switch the other way
 *   (plus tax becoming including tax), which costs the org no more.
 */
export function priceRise(
  agreed: { priceMinor: bigint; taxInclusive: boolean | null },
  now: { priceMinor: bigint; taxInclusive: boolean }
): 'price' | 'tax' | null {
  if (agreed.taxInclusive === true && !now.taxInclusive && now.priceMinor >= agreed.priceMinor) {
    return 'tax';
  }
  return now.priceMinor > agreed.priceMinor ? 'price' : null;
}

/** Where top-up stands, as a screen shows it. */
export type TopUpState =
  /** Off: no consent. */
  | 'off'
  /** On, waiting for the balance to fall below the threshold. */
  | 'on'
  /** A charge is with the provider. */
  | 'in_flight'
  /** The bank wants the cardholder: the OWNERs were emailed a link. */
  | 'needs_customer'
  /** On, but no card is saved for it: buy a pack through checkout to save one. */
  | 'card_needed'
  /** A charge was declined, or no card was found: buy a pack to resume. */
  | 'paused'
  /** The pack's price rose above the price agreed (t-1229): agree to the terms again to resume. */
  | 'price_rose'
  /** This month's top-ups have reached the monthly maximum. */
  | 'at_maximum';

/** A pack an owner may choose, in the org's currency. */
export interface TopUpPackChoice {
  key: string;
  label: string;
  currency: string;
  priceMinor: bigint;
  taxInclusive: boolean;
  micros: bigint;
}

/** What `GET …/billing/top-up` answers. */
export interface TopUpView {
  /** Whether top-up can be set here; when not, why (as the refusal would say). */
  available: boolean;
  unavailable: { reason: string; message: string } | null;
  state: TopUpState;
  settings: {
    enabled: boolean;
    thresholdMicros: bigint | null;
    packKey: string | null;
    monthlyMaximumMinor: bigint | null;
    maximumIncludesTax: boolean;
    pausedAt: Date | null;
    dueAt: Date | null;
  };
  /** The top-up the provider has not finished with, if any. */
  inFlight: { paymentId: string; status: BillingPaymentStatus; createdAt: Date } | null;
  /**
   * This UTC month's top-ups against the maximum: only those in the open
   * consent's currency (else the org's), which the maximum is in (t-1246).
   */
  month: {
    from: Date;
    to: Date;
    chargedMinor: bigint;
    maximumMinor: bigint | null;
    /**
     * The currency the maximum and `chargedMinor` are in: the open
     * consent's, else the org's (t-1246); `null` with neither. It differs
     * from the view's `currency` while the org's has changed since.
     */
    currency: string | null;
  };
  /** The consent in force, as agreed. */
  consent: {
    id: string;
    agreedAt: Date;
    userId: string | null;
    text: string;
    locale: string;
  } | null;
  /** The packs on sale in the org's currency. */
  packs: TopUpPackChoice[];
  currency: string | null;
  /**
   * While top-up is paused for a price rise (t-1229), or because its pack is
   * no longer sold in the consent's currency (t-1241): when, the price the
   * consent in force agreed, and the pack's price now in the consent's
   * currency (`null` when the pack is no longer on sale in it). Else `null`.
   * Also while the org's billing currency is not the consent's, before the
   * job has written the pause (t-1246): the job will charge nothing.
   */
  priceRise: {
    /**
     * When the job paused top-up. `null` only for the `currency` cause before
     * the job has written the pause (t-1246): no date is known yet.
     */
    pausedAt: Date | null;
    currency: string;
    agreedMinor: bigint;
    currentMinor: bigint | null;
    /**
     * Why (t-1241): `price`, a higher listed price (with `currentMinor`
     * null, no price to show in the consent's currency); `tax`, the price agreed included tax and
     * the price now adds it; `withdrawn`, the pack has left the price list;
     * `no_price`, it is listed with no price in the currency it is looked for
     * in (the consent's, or under `charge` the one charged), which `currency`
     * then names; `currency` (t-1245), the org's billing currency is no longer
     * the consent's, so the maximum agreed cannot bound a charge (`currency`
     * names the consent's, and the view's own `currency` the org's now).
     */
    cause: 'price' | 'tax' | 'withdrawn' | 'no_price' | 'currency';
    /** The pack's name: as the list in force has it, else as the consent's version did. */
    packLabel: string;
  } | null;
}

/**
 * The org's top-up settings, state and consent, as an OWNER's screen shows
 * them. Read as the org; nothing is written.
 */
export async function topUpView(orgId: string, now: Date = new Date()): Promise<TopUpView> {
  let unavailable: TopUpView['unavailable'] = null;
  let charging: AiCharging | null = null;
  try {
    charging = await assertMayTopUp();
  } catch (error) {
    if (!(error instanceof TopUpError)) throw error;
    unavailable = { reason: error.code.toLowerCase(), message: error.message };
  }
  const appIncludesTax = (charging ?? prepaidCharging())?.topUpMaximumIncludesTax ?? true;
  const currency = charging ? await orgCurrency(orgId, charging) : null;
  const version = charging ? await resolveOrgPricing(orgId, now) : null;
  const packs: TopUpPackChoice[] =
    version && currency
      ? version.version.content.packs.flatMap((pack) => {
          const price = pack.prices[currency];
          return price
            ? [
                {
                  key: pack.key,
                  label: pack.label,
                  currency,
                  priceMinor: price.priceMinor,
                  taxInclusive: price.taxInclusive,
                  micros: price.micros,
                },
              ]
            : [];
        })
      : [];

  return runAsOrg(orgId, async () => {
    const [account, inFlight, consent] = await Promise.all([
      prisma.orgBillingAccount.findUnique({
        where: { orgId },
        select: {
          topUpEnabled: true,
          topUpThresholdMicros: true,
          topUpPackKey: true,
          topUpMonthlyMaximumMinor: true,
          topUpPausedAt: true,
          topUpDueAt: true,
          topUpMaximumNotifiedAt: true,
          topUpPriceRoseAt: true,
          currency: true,
        },
      }),
      prisma.billingPayment.findFirst({
        where: { orgId, topUp: true, status: { in: [...TOP_UP_IN_FLIGHT] } },
        select: { id: true, status: true, createdAt: true },
      }),
      prisma.topUpConsent.findFirst({
        where: { orgId, endedAt: null },
        select: {
          id: true,
          agreedAt: true,
          userId: true,
          text: true,
          locale: true,
          packKey: true,
          currency: true,
          priceMinor: true,
          priceBookVersionId: true,
          maximumIncludesTax: true,
        },
      }),
    ]);
    // Counted as the job counts it: never looser than the consent agreed (t-1243).
    const includesTax = appIncludesTax || consent?.maximumIncludesTax === true;
    // Counted in the consent's currency, as the job counts it (t-1246).
    const monthCurrency = consent?.currency ?? currency;
    const month = monthCurrency
      ? await monthTopUpsMinor(prisma, orgId, now, includesTax, monthCurrency)
      : { chargedMinor: 0n, rate: null };
    // The pack the job would charge, in the price list in force (t-1241): one
    // withdrawn, or with no price in the consent's currency, pauses top-up
    // whatever the app's rule for a rise, so it is shown under any rule.
    const packKey = account?.topUpPackKey ?? consent?.packKey ?? null;
    const goneIn = consent
      ? packCurrency(charging, { currency: account?.currency ?? null }, consent)
      : null;
    const gone = version && goneIn && packKey ? packGone(version.version, packKey, goneIn) : null;
    // The org's billing currency changed after the consent (t-1245): paused
    // whatever the app's rule for a rise, as the job pauses it, and shown so
    // at once, before the job has written the pause (t-1246): the job will
    // charge nothing under these terms. The page writes nothing.
    const moved = Boolean(consent && account?.currency && account.currency !== consent.currency);
    const enabled = account?.topUpEnabled === true;
    const { from, to } = utcMonthOf(now);
    const atMaximum =
      enabled &&
      account.topUpMaximumNotifiedAt !== null &&
      account.topUpMaximumNotifiedAt.getTime() >= from.getTime();
    let state: TopUpState = 'off';
    if (enabled) {
      if (inFlight) state = inFlight.status === 'NEEDS_CUSTOMER' ? 'needs_customer' : 'in_flight';
      // Only while the app's rule pauses: under `charge` the job charges it (review round 2).
      else if (
        moved ||
        (account.topUpPriceRoseAt &&
          (!charging || topUpPriceRiseOf(charging) === 'pause' || gone !== null))
      )
        state = 'price_rose';
      else if (account.topUpPausedAt) {
        const provider = await billingProvider();
        const saved = await hasSavedCard(prisma, orgId, provider?.key ?? '');
        state = saved ? 'paused' : 'card_needed';
      } else if (atMaximum) state = 'at_maximum';
      else state = 'on';
    }
    return {
      available: unavailable === null,
      unavailable,
      state,
      settings: {
        enabled,
        thresholdMicros: account?.topUpThresholdMicros ?? null,
        packKey: account?.topUpPackKey ?? null,
        monthlyMaximumMinor: account?.topUpMonthlyMaximumMinor ?? null,
        maximumIncludesTax: includesTax,
        pausedAt: account?.topUpPausedAt ?? null,
        dueAt: account?.topUpDueAt ?? null,
      },
      inFlight: inFlight
        ? { paymentId: inFlight.id, status: inFlight.status, createdAt: inFlight.createdAt }
        : null,
      month: {
        from,
        to,
        chargedMinor: month.chargedMinor,
        maximumMinor: account?.topUpMonthlyMaximumMinor ?? null,
        currency: monthCurrency,
      },
      consent: consent
        ? {
            id: consent.id,
            agreedAt: consent.agreedAt,
            userId: consent.userId,
            text: consent.text,
            locale: consent.locale,
          }
        : null,
      packs,
      currency,
      priceRise:
        state === 'price_rose' && account && consent && (moved || account.topUpPriceRoseAt)
          ? await pausedFor(
              account,
              consent,
              version?.version ?? null,
              moved ? 'currency' : gone,
              goneIn ?? consent.currency
            )
          : null,
    };
  });
}

/**
 * What the paused state shows (t-1229, t-1241): the price agreed, the pack's
 * price now in the consent's currency, and why. Derived as the job derives
 * it: the account's pack, in the consent's currency, and an account currency
 * that differs from the consent's is its own cause (t-1245), so the page says
 * what the job did.
 */
async function pausedFor(
  account: { topUpPriceRoseAt: Date | null; topUpPackKey: string | null },
  consent: { packKey: string; currency: string; priceMinor: bigint; priceBookVersionId: string },
  version: PublishedPriceBookVersion | null,
  gone: PackGone | 'currency' | null,
  goneIn: string
): Promise<NonNullable<TopUpView['priceRise']>> {
  const agreed = await agreedPack(consent);
  const packKey = account.topUpPackKey ?? consent.packKey;
  const base = {
    pausedAt: account.topUpPriceRoseAt,
    currency: consent.currency,
    agreedMinor: consent.priceMinor,
    // The pack's name as the list in force has it, else as agreed (review round 1).
    packLabel:
      version?.content.packs.find((p) => p.key === packKey)?.label ?? agreed.label ?? packKey,
  };
  // Before the pack's state: the job pauses for the currency first (t-1245).
  if (gone === 'currency') return { ...base, currentMinor: null, cause: 'currency' };
  if (gone) {
    return {
      ...base,
      // The currency it has no price in.
      currency: goneIn,
      currentMinor: null,
      cause: gone === 'no_price' ? 'no_price' : 'withdrawn',
    };
  }
  // The price the job would charge, in the consent's currency: a different
  // account currency is the `currency` cause above (t-1245).
  const listed = version?.content.packs.find((p) => p.key === packKey)?.prices[consent.currency];
  if (!listed) return { ...base, currentMinor: null, cause: 'price' };
  const rise = priceRise(
    { priceMinor: consent.priceMinor, taxInclusive: agreed.taxInclusive },
    listed
  );
  return { ...base, currentMinor: listed.priceMinor, cause: rise === 'tax' ? 'tax' : 'price' };
}

// ─── Config health ───────────────────────────────────────────────────────────

/**
 * `billing_top_up_unsupported`'s presence signal: `true` unless the current
 * price list sells a pack and the provider in use cannot charge without the
 * customer, so no org can turn top-up on.
 */
export async function topUpChargeable(): Promise<boolean> {
  if (billingProviderChargesWithoutCustomer()) return true;
  const version = await priceBookVersionAt(new Date());
  return version === null || version.content.packs.length === 0;
}
