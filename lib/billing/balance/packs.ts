/**
 * Buying a pack (§144 t-1217,
 * `.context/billing/prepaid-balances.md#buying-a-pack`).
 *
 * `POST /api/v1/orgs/[id]/billing/packs/checkout` calls
 * {@link startPackCheckout}. Before anything is created at the provider it
 * asks, in order: is billing on; does the app sell from a prepaid balance;
 * can the provider take a one-off payment (`provider_cannot` otherwise, with
 * a sentence); does the price list hold the pack in the org's currency; and
 * what is the tax instruction (`tax_unsupported` when the provider cannot
 * honour it). Then the three steps:
 *
 * 1. under the org's billing lock, refuse if the org has an open pack
 *    checkout (a `PENDING` payment that is not a top-up, opened in the last
 *    {@link OPEN_PACK_CHECKOUT_MS}). An older one is failed as abandoned (its
 *    page has expired); the webhook lifts it back if the provider later
 *    reports it paid;
 * 2. in the same transaction, insert the `BillingPayment` (`PENDING`), with
 *    the pack, the version it was read from, the currency and the price
 *    expected, and commit;
 * 3. call `createPackCheckout` with the payment's id as `purchaseId`, outside
 *    the lock (review round 2: a page handed out always has its row). A
 *    throw from the provider fails the row; then the customer is linked.
 *
 * The lot arrives by the webhook (`reconcilePayment`), never here.
 *
 * Who may call it is the route's business: whoever may buy for the org, acting in it.
 */

import { Prisma } from '@prisma/client';

import { getPublicUrl } from '@/lib/api/server-fetch';
import type { AiCharging } from '@/lib/billing/ai-charging';
import { prepaidCharging } from '@/lib/billing/balance/gate';
import { billingProvider, billingProviderOneOffCheckout } from '@/lib/billing/config';
import { aiCharging, billingTaxMode } from '@/lib/billing/plans';
import { priceBookVersionAt, resolveOrgPricing } from '@/lib/billing/price-book';
import { BillingPriceMissingError, type BillingProvider } from '@/lib/billing/provider';
import { lockOrgBilling } from '@/lib/billing/subscriptions';
import {
  BillingTaxUnsupportedError,
  checkoutTaxInstruction,
  type BillingTaxCapability,
  type BillingTaxMode,
  type TaxInstruction,
} from '@/lib/billing/tax';
import { ORG_BILLING_PAGE_PATH } from '@/lib/billing/upgrade-url';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { runAsOrg } from '@/lib/tenancy/context';

/**
 * How long a pack's page at the provider takes payment: Stripe's minimum of
 * thirty minutes, and a minute for the request to reach it.
 */
export const PACK_PAGE_MS = 31 * 60 * 1000;

/**
 * How long an unpaid pack checkout blocks the next one: the spec's thirty
 * minutes, held until its page has expired at the provider, so a page left
 * open can never be paid beside a newer one (review round 1). The page is
 * made after the row, and an adapter may push its expiry later to meet the
 * provider's minimum (round 3), so the guard keeps four minutes in hand.
 */
export const OPEN_PACK_CHECKOUT_MS = PACK_PAGE_MS + 4 * 60 * 1000;

/** Why a pack checkout was refused. Nothing was created at the provider. */
export type PackCheckoutErrorCode =
  | 'BILLING_OFF'
  /** The app chose no way to charge for AI use. */
  | 'AI_CHARGING_OFF'
  /** The app bills AI use after the period: there is no balance to buy. */
  | 'NOT_PREPAID'
  /** The provider in use cannot take a one-off payment. */
  | 'PROVIDER_CANNOT'
  | 'ORG_NOT_FOUND'
  | 'UNKNOWN_PACK'
  /** No price list is published, or the pack has no price in the org's currency. */
  | 'NOT_PURCHASABLE'
  | 'PRICE_MISSING'
  | 'TAX_UNSUPPORTED'
  /** A pack checkout of the org's is still open. */
  | 'CHECKOUT_OPEN';

export class PackCheckoutError extends Error {
  constructor(
    readonly code: PackCheckoutErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'PackCheckoutError';
  }
}

/** What a started pack checkout answers. */
export interface PackCheckout {
  url: string;
  paymentId: string;
  currency: string;
  /** The price expected, in minor units of `currency`, as the price list has it. */
  priceMinor: bigint;
}

/**
 * The two short transactions under the billing lock (reserve, then link).
 * The provider is called between them, never inside, so neither holds the
 * lock for long (review round 3).
 */
const CHECKOUT_TRANSACTION = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 10_000,
  timeout: 10_000,
} as const;

/** The sentence a buyer reads when the provider cannot sell a pack. */
export function providerCannotMessage(providerKey: string): string {
  return `This app's payment provider ("${providerKey}") cannot take a one-off payment, so packs cannot be bought. Ask platform staff to fix the billing setup.`;
}

/** The sentence for a pack taxed when spent, sold through a merchant of record. */
export function spendTaxUnsupportedMessage(providerKey: string): string {
  return `This pack's tax is charged when its balance is spent, and the payment provider ("${providerKey}") charges its own tax at purchase, so it cannot be sold without charging tax twice. Nothing was charged. Ask platform staff to fix the billing setup.`;
}

/** An adapter that sells packs: the capability, and both methods. */
export type PackSeller = BillingProvider &
  Required<Pick<BillingProvider, 'createPackCheckout' | 'fetchPayment'>>;

/** Whether an adapter can sell a pack: the capability, and both methods. */
export function sellsPacks(provider: BillingProvider): provider is PackSeller {
  return (
    provider.capabilities?.oneOffCheckout === true &&
    typeof provider.createPackCheckout === 'function' &&
    typeof provider.fetchPayment === 'function'
  );
}

/**
 * The tax instruction a pack's checkout passes (`billing.md`, "Tax at
 * checkout"): tax calculated when the pack is taxed at purchase, and the tax
 * ID and billing address collected either way. Under `none`, `undefined`.
 *
 * @throws {BillingTaxUnsupportedError} under `provider`, when the adapter
 *   cannot calculate tax, or charges its own (`own`) and the pack is taxed
 *   when spent.
 */
export function packTaxInstruction(input: {
  mode: BillingTaxMode;
  providerKey: string;
  capability: BillingTaxCapability | undefined;
  taxAt: 'purchase' | 'spend';
}): TaxInstruction | undefined {
  if (input.mode === 'provider' && input.capability === 'own' && input.taxAt === 'spend') {
    throw new BillingTaxUnsupportedError(input.providerKey);
  }
  return checkoutTaxInstruction({
    mode: input.mode,
    providerKey: input.providerKey,
    capability: input.capability,
    instruction: {
      calculate: input.taxAt === 'purchase',
      collectTaxId: true,
      collectBillingAddress: true,
    },
  });
}

/**
 * The currency the org buys in: its account's, else its subscription's if
 * the app bills in it, else the app's first. Automatic top-up buys in it too.
 */
export async function orgCurrency(orgId: string, charging: AiCharging): Promise<string> {
  const [account, subscription] = await runAsOrg(orgId, () =>
    Promise.all([
      prisma.orgBillingAccount.findUnique({ where: { orgId }, select: { currency: true } }),
      prisma.orgBillingSubscription.findUnique({ where: { orgId }, select: { currency: true } }),
    ])
  );
  if (account?.currency) return account.currency;
  const fromSubscription = subscription?.currency ?? null;
  if (fromSubscription !== null && charging.currencies.includes(fromSubscription)) {
    return fromSubscription;
  }
  return charging.currencies[0];
}

function billingPage(query: string): string {
  return `${getPublicUrl().replace(/\/+$/, '')}${ORG_BILLING_PAGE_PATH}${query}`;
}

/**
 * Start a hosted checkout for one pack, in the org's currency.
 *
 * @throws {PackCheckoutError}
 */
export async function startPackCheckout(orgId: string, packKey: string): Promise<PackCheckout> {
  const provider = await billingProvider();
  if (!provider) throw new PackCheckoutError('BILLING_OFF', 'Billing is not switched on');
  const charging = prepaidCharging();
  if (!charging) {
    throw aiCharging()
      ? new PackCheckoutError(
          'NOT_PREPAID',
          'This app bills AI use after the period, so there is no balance to buy packs for.'
        )
      : new PackCheckoutError('AI_CHARGING_OFF', 'AI charging is off: the app sells no packs.');
  }
  const seller = provider;
  if (!sellsPacks(seller)) {
    logger.error('billing: a pack checkout was asked of a provider that cannot sell one', {
      provider: provider.key,
      orgId,
    });
    throw new PackCheckoutError('PROVIDER_CANNOT', providerCannotMessage(provider.key));
  }

  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { name: true } });
  if (!org) throw new PackCheckoutError('ORG_NOT_FOUND', 'Organisation not found');

  const now = new Date();
  const pricing = await resolveOrgPricing(orgId, now);
  if (!pricing) {
    throw new PackCheckoutError(
      'NOT_PURCHASABLE',
      'No price list has been published, so no pack can be bought yet.'
    );
  }
  const pack = pricing.version.content.packs.find((p) => p.key === packKey);
  if (!pack) throw new PackCheckoutError('UNKNOWN_PACK', `No pack has the key ${packKey}`);
  const currency = await orgCurrency(orgId, charging);
  const price = pack.prices[currency];
  if (!price) {
    throw new PackCheckoutError(
      'NOT_PURCHASABLE',
      `The ${pack.label} pack has no price in ${currency.toUpperCase()}, the currency this organisation is billed in.`
    );
  }

  // Asked before anything is created at the provider: nothing is sold untaxed.
  let tax: TaxInstruction | undefined;
  try {
    tax = packTaxInstruction({
      mode: billingTaxMode(),
      providerKey: provider.key,
      capability: provider.capabilities?.tax,
      taxAt: price.taxAt,
    });
  } catch (error) {
    if (!(error instanceof BillingTaxUnsupportedError)) throw error;
    const own = provider.capabilities?.tax === 'own';
    logger.error('billing: a pack cannot be sold with the tax the app chose', {
      provider: provider.key,
      orgId,
      packKey,
      taxAt: price.taxAt,
    });
    throw new PackCheckoutError(
      'TAX_UNSUPPORTED',
      own ? spendTaxUnsupportedMessage(provider.key) : error.message
    );
  }

  // Steps 1 and 2 commit before the provider is called (review round 2): a
  // page handed out always has its payment row, so the webhook can credit it
  // however the rest of this request goes, and the committed PENDING row is
  // what refuses a second checkout meanwhile.
  const reserved = await runAsOrg(orgId, () =>
    prisma.$transaction(async (tx) => {
      if (!(await lockOrgBilling(tx, orgId))) {
        throw new PackCheckoutError('ORG_NOT_FOUND', 'Organisation not found');
      }
      const openSince = new Date(now.getTime() - OPEN_PACK_CHECKOUT_MS);
      const open = await tx.billingPayment.findFirst({
        where: { orgId, status: 'PENDING', topUp: false, createdAt: { gt: openSince } },
        select: { id: true },
      });
      if (open) {
        throw new PackCheckoutError(
          'CHECKOUT_OPEN',
          'A pack checkout for this organisation is already open. Finish paying for it, or try again in about 35 minutes.'
        );
      }
      // Abandoned: older than the guard, so its page has expired at the
      // provider. The webhook lifts one back if the provider later reports it
      // paid (an async payment still settling, say).
      await tx.billingPayment.updateMany({
        where: { orgId, status: 'PENDING', topUp: false, createdAt: { lte: openSince } },
        data: { status: 'FAILED' },
      });

      const record = await tx.orgBillingSubscription.findUnique({
        where: { orgId },
        select: { provider: true, customerRef: true },
      });
      // With automatic top-up on, the card is saved for it (t-1218): the
      // owner agreed to charges "to the card saved at their last purchase".
      const account = await tx.orgBillingAccount.findUnique({
        where: { orgId },
        select: { topUpEnabled: true },
      });
      const savesPaymentMethod = account?.topUpEnabled === true;
      const payment = await tx.billingPayment.create({
        data: {
          orgId,
          provider: provider.key,
          packKey: pack.key,
          priceBookVersionId: pricing.version.id,
          currency,
          expectedMinor: price.priceMinor,
          taxInclusive: price.taxInclusive,
          savesPaymentMethod,
        },
        select: { id: true },
      });
      return {
        paymentId: payment.id,
        customerRef: record?.provider === provider.key ? record.customerRef : null,
        savesPaymentMethod,
      };
    }, CHECKOUT_TRANSACTION)
  );

  // Step 3, outside the lock: no transaction waits on the provider.
  let checkout: { url: string; customerRef: string };
  try {
    checkout = await seller.createPackCheckout({
      orgId,
      orgName: org.name,
      customerRef: reserved.customerRef,
      purchaseId: reserved.paymentId,
      priceLookupKey: pack.priceLookupKey,
      currency,
      expiresAt: new Date(Date.now() + PACK_PAGE_MS),
      savePaymentMethod: reserved.savesPaymentMethod,
      ...(tax ? { tax } : {}),
      successUrl: billingPage('?pack=success'),
      cancelUrl: billingPage('?pack=cancelled'),
    });
  } catch (error) {
    // No page was handed out, so nothing can be paid: the row must not block.
    await runAsOrg(orgId, () =>
      prisma.billingPayment.updateMany({
        where: { id: reserved.paymentId, status: 'PENDING' },
        data: { status: 'FAILED' },
      })
    );
    if (error instanceof BillingPriceMissingError) {
      logger.error('billing: the pack’s price is not set up at the provider', {
        provider: provider.key,
        packKey,
        priceLookupKey: pack.priceLookupKey,
        currency,
      });
      throw new PackCheckoutError(
        'PRICE_MISSING',
        `The ${pack.label} pack cannot be bought yet: its price is not set up at the payment provider. Ask platform staff to set it up.`
      );
    }
    throw error;
  }

  try {
    await linkCustomer(orgId, provider.key, reserved.customerRef, checkout.customerRef);
  } catch (error) {
    // The page is out and its payment row committed: the webhook finds the
    // org from the payment's metadata, so the owner still gets the page.
    logger.error('billing: a pack checkout’s customer could not be linked to the org', {
      orgId,
      provider: provider.key,
      customerRef: checkout.customerRef,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    url: checkout.url,
    paymentId: reserved.paymentId,
    currency,
    priceMinor: price.priceMinor,
  };
}

/**
 * Link the customer a pack checkout used to the org, under the billing
 * lock, so the webhook finds the org by it, as a subscription checkout does.
 * A record at another provider that still holds a subscription is left
 * alone: the webhook finds the org from the payment's metadata instead. A new
 * customer holds none of the old one's subscription, so its fields are
 * cleared. A customer of this provider that another checkout stored while
 * the provider was called (one that is not `expected`, the customer read
 * when the payment was reserved) is never replaced (review round 3).
 */
async function linkCustomer(
  orgId: string,
  providerKey: string,
  expected: string | null,
  customerRef: string
) {
  await runAsOrg(orgId, () =>
    prisma.$transaction(async (tx) => {
      if (!(await lockOrgBilling(tx, orgId))) return;
      const record = await tx.orgBillingSubscription.findUnique({
        where: { orgId },
        select: { provider: true, customerRef: true, subscriptionRef: true },
      });
      if (record?.provider && record.provider !== providerKey && record.subscriptionRef !== null) {
        return;
      }
      if (record?.provider === providerKey && record.customerRef === customerRef) return;
      if (
        record?.provider === providerKey &&
        record.customerRef !== null &&
        record.customerRef !== expected
      ) {
        logger.warn('billing: another checkout linked a customer meanwhile; the pack’s is not', {
          orgId,
          stored: record.customerRef,
          pack: customerRef,
        });
        return;
      }
      if (record?.customerRef) {
        logger.warn('billing: the organisation’s customer reference is replaced', {
          orgId,
          from: { provider: record.provider, customerRef: record.customerRef },
          to: { provider: providerKey, customerRef },
        });
      }
      const link = {
        provider: providerKey,
        customerRef,
        subscriptionRef: null,
        providerStatus: null,
        providerLive: false,
        cancelAtPeriodEnd: false,
        periodStart: null,
        periodEnd: null,
      };
      await tx.orgBillingSubscription.upsert({
        where: { orgId },
        create: { orgId, ...link },
        update: link,
      });
    }, CHECKOUT_TRANSACTION)
  );
}

// ─── Config health ───────────────────────────────────────────────────────────

/** The price list version in force now sells at least one pack. */
async function currentPacks(): Promise<{ taxAt: 'purchase' | 'spend'; key: string }[] | null> {
  const version = await priceBookVersionAt(new Date());
  if (!version) return null;
  return version.content.packs.flatMap((pack) =>
    Object.values(pack.prices).map((price) => ({ key: pack.key, taxAt: price.taxAt }))
  );
}

/**
 * `billing_packs_unsupported`'s presence signal: `true` unless the current
 * price list sells a pack and the provider in use cannot take a one-off
 * payment.
 */
export async function packsSellable(): Promise<boolean> {
  if (billingProviderOneOffCheckout()) return true;
  const packs = await currentPacks();
  return packs === null || packs.length === 0;
}

/**
 * Whether a pack taxed when spent is on sale through a provider that charges
 * its own tax (`own`) under the `provider` tax mode: such a pack's checkout
 * is refused, and `billing_tax_unsupported` lists it.
 */
export async function spendTaxedPackThroughOwnTax(
  capability: BillingTaxCapability | undefined
): Promise<boolean> {
  if (capability !== 'own' || billingTaxMode() !== 'provider' || !prepaidCharging()) return false;
  const packs = await currentPacks();
  return packs !== null && packs.some((pack) => pack.taxAt === 'spend');
}
