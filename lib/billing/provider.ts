/**
 * The payment-provider adapter (§139 t-1094): the interface a provider
 * implements, and the registry an app adds its own provider to.
 *
 * Types are provider-neutral, so no Stripe type crosses this file: the
 * platform's checkout, portal, webhook and erasure code talks to
 * {@link BillingProvider} and never to an SDK. The Stripe adapter ships in core
 * (`lib/billing/providers/stripe.ts`) and is loaded only when
 * `BILLING_PROVIDER=stripe`; an app that needs another provider (a merchant
 * of record, say) registers it from `initAppBilling()` in
 * `lib/app/billing.ts` with {@link registerBillingProvider} and names its key
 * in `BILLING_PROVIDER`.
 *
 * The registry is rolled back with the app's plans: it is in the snapshot of
 * the billing init gate in `lib/billing/plans.ts`, so an init that throws
 * after registering a provider leaves none registered (`platform.seam-design`).
 * Which provider is in use, and building it, is `lib/billing/config.ts`.
 *
 * @see .context/billing/billing.md#the-adapter — the interface, and why it is shaped so
 */

import {
  BILLING_TAX_CAPABILITIES,
  isBillingTaxCapability,
  type BillingTaxCapability,
  type TaxInstruction,
} from '@/lib/billing/tax';

/** What the adapter says changed. It never carries state: the caller fetches that. */
export interface BillingEvent {
  /** The provider's event id: the ledger key. */
  id: string;
  kind:
    | 'subscription_changed'
    | 'checkout_completed'
    | 'payment_failed'
    /** A one-off payment changed: paid, failed, refunded, or a dispute moved (§144 t-1217). */
    | 'payment_changed'
    | 'ignored';
  /** The provider's own type (`customer.subscription.updated`), kept in the ledger. */
  providerType: string;
  customerRef: string | null;
  subscriptionRef: string | null;
  /**
   * `payment_changed`: the payment to fetch (§144 t-1217). Optional, so an
   * adapter written before it still compiles.
   */
  paymentRef?: string | null;
}

/**
 * A one-off payment as the provider holds it now (§144 t-1217): a pack
 * bought through checkout, or a top-up. Amounts are whole minor units of
 * `currency`, never converted.
 */
export interface ProviderPayment {
  ref: string;
  customerRef: string;
  /** The org id written into its metadata; `null` when there is none. */
  orgId: string | null;
  /** The platform's `BillingPayment` id written into its metadata; `null` when there is none. */
  purchaseId: string | null;
  status: 'pending' | 'paid' | 'failed';
  /** Lower-case ISO 4217. */
  currency: string;
  /** Paid, before tax. */
  amountMinor: bigint;
  taxMinor: bigint;
  /**
   * Of `amountMinor`: refunded so far, before tax. An adapter whose refunds
   * include tax scales them (`billing.md`, "What a payment record keeps").
   * A refund the provider reports failed or cancelled is not counted
   * (§144 t-1232): it is in {@link refundFailedMinor}.
   */
  refundedMinor: bigint;
  /**
   * Of `amountMinor`: refunds the provider reports failed or cancelled,
   * before tax, in total (§144 t-1232). Optional, so an adapter written
   * before it still compiles; left out, the platform still notices a refund
   * that no longer stands, from `refundedMinor` falling, and names no amount.
   */
  refundFailedMinor?: bigint;
  /**
   * The payment's refunds one by one (§144 t-1239), when the adapter can
   * list them: Sunrise keeps a record per refund, matched by `ref`, with its
   * reason and note. Optional, so an adapter written before it still
   * compiles; left out, Sunrise keeps one record per rise in
   * {@link refundedMinor}, with no reason or note.
   */
  refunds?: readonly ProviderRefund[];
  dispute: 'none' | 'open' | 'lost' | 'won';
  invoiceRef: string | null;
}

/** One refund of a payment, as {@link ProviderPayment.refunds} lists it (§144 t-1239). */
export interface ProviderRefund {
  /** The provider's own reference for the refund. */
  ref: string;
  /** Of the payment's `amountMinor`: before tax, as `refundedMinor` is. */
  amountMinor: bigint;
  /** `standing`: made, pending or succeeded. `failed`: failed or cancelled, so it never reached the customer. */
  status: 'standing' | 'failed';
  /** The provider's reason code, when it gave one. */
  reason: string | null;
  /** A free-text note it carried (Stripe: the refund's `sunrise_note` metadata), when it had one. */
  note: string | null;
}

/** What {@link BillingProvider.createPackCheckout} is given (§144 t-1217). */
export interface PackCheckoutInput {
  orgId: string;
  orgName: string;
  customerRef: string | null;
  /** The platform's `BillingPayment` id: written to the payment's metadata. */
  purchaseId: string;
  priceLookupKey: string;
  /** Lower-case ISO 4217. */
  currency: string;
  /**
   * When the page stops taking payment. The platform blocks a second pack
   * checkout until then, so a page left open cannot be paid beside a newer
   * one. At least 30 minutes ahead (Stripe's minimum).
   */
  expiresAt: Date;
  /** So a later charge can be made without the customer (t-1218's top-up). */
  savePaymentMethod: boolean;
  /** Left out: no tax. Passed only to an adapter whose `capabilities.tax` is `calculates`. */
  tax?: TaxInstruction;
  successUrl: string;
  cancelUrl: string;
}

/** What {@link BillingProvider.chargeForPack} is given (§144 t-1218). */
export interface ChargeForPackInput {
  orgId: string;
  customerRef: string;
  /** A merchant of record charges it to the subscription. */
  subscriptionRef: string | null;
  /** The platform's `BillingPayment` id: the idempotency key, and written to the payment's metadata. */
  purchaseId: string;
  priceLookupKey: string;
  /** Lower-case ISO 4217. */
  currency: string;
  /** Left out: no tax. Passed only to an adapter whose `capabilities.tax` is `calculates`. */
  tax?: TaxInstruction;
}

/**
 * What a charge without the customer answered (§144 t-1218). `paid` credits
 * nothing by itself: the lot arrives from the provider's event, or the
 * platform's own fetch of the payment.
 */
export type ChargeForPackAnswer =
  | { status: 'paid' | 'pending'; paymentRef: string }
  /** The bank wants the cardholder: `actionUrl` is where they confirm it. */
  | { status: 'needs_customer'; paymentRef: string; actionUrl: string }
  | { status: 'declined'; paymentRef: string | null; reason: string }
  | { status: 'no_payment_method' };

/**
 * A subscription as the provider holds it now.
 *
 * `status` is about access: `ended` means the org loses what the plan gave
 * it. `live` is about money: whether the provider could still charge for it.
 * An `unpaid` or `paused` Stripe subscription is `ended` and `live`.
 */
export interface ProviderSubscription {
  ref: string;
  customerRef: string;
  status: 'incomplete' | 'active' | 'past_due' | 'ended';
  /** The provider's own word for it (`unpaid`, `trialing`, ...). */
  providerStatus: string;
  priceLookupKeys: string[];
  periodStart: Date;
  periodEnd: Date;
  cancelAtPeriodEnd: boolean;
  /** When it ended at the provider; `null` while it has not. */
  endedAt: Date | null;
  /** Whether the provider can still charge or resume it. */
  live: boolean;
  /** The org id `createCheckout` wrote into its metadata; `null` when there is none. */
  orgId: string | null;
  /**
   * The subscription's currency, lower-case ISO 4217 (§144). The webhook
   * keeps it on the org's subscription row, and an org whose account has no
   * currency yet buys packs in it when the app sells in it (`orgCurrency()`).
   * Optional so an adapter written before it still compiles; left out, the
   * row keeps the currency it had.
   */
  currency?: string | null;
}

/**
 * What an adapter can do beyond subscriptions. Each field left out means it
 * cannot. t-1210 introduces it with `tax`; §144's later tasks add to it.
 */
export interface BillingCapabilities {
  /**
   * `calculates`: it honours a {@link TaxInstruction}. `own`: a merchant of
   * record, whose tax is its own. Left out: it cannot calculate tax, and
   * under the `provider` tax mode no checkout starts.
   */
  readonly tax?: BillingTaxCapability;
  /**
   * It sells a pack, paid once, through a hosted checkout, and implements
   * `createPackCheckout` and `fetchPayment` (§144 t-1217).
   */
  readonly oneOffCheckout?: boolean;
  /**
   * It reports refunds and disputes of a one-off payment as `payment_changed`
   * events, and `fetchPayment` reads them (§144 t-1217), including a refund
   * that later fails or is cancelled (t-1232).
   */
  readonly refundEvents?: boolean;
  /**
   * It charges a saved payment method without the customer, and implements
   * `chargeForPack` and `fetchPayment` (§144 t-1218's automatic top-up).
   */
  readonly chargeWithoutCustomer?: boolean;
}

/** The interface every payment provider implements. See the spec for each method's contract. */
export interface BillingProvider {
  /** The value of `BILLING_PROVIDER` that selects it: `'stripe'`. */
  readonly key: string;

  /**
   * What it can do beyond subscriptions (t-1210). Left out: none of it.
   * Must match what its registration declares, or it fails to build.
   */
  readonly capabilities?: BillingCapabilities;

  /**
   * A hosted checkout for one plan. Creates the org's customer on first use,
   * or when the provider no longer has the stored one (the answer's
   * `customerRef` is then the new one), and closes the customer's other open
   * checkout pages first,
   * and writes the org id into the metadata of the customer, the session and
   * the subscription, so a webhook can find the org before the customer
   * reference is stored.
   */
  createCheckout(input: {
    orgId: string;
    orgName: string;
    customerRef: string | null;
    priceLookupKey: string;
    successUrl: string;
    cancelUrl: string;
    /**
     * What to do about tax (t-1210). Left out: no tax, exactly as before. Passed
     * only to an adapter whose `capabilities.tax` is `calculates`.
     */
    tax?: TaxInstruction;
  }): Promise<{ url: string; customerRef: string }>;

  /**
   * The provider's own page for changing plan, card or cancelling. Throws
   * {@link BillingCustomerMissingError} when the provider no longer has the
   * customer.
   */
  openPortal(input: { customerRef: string; returnUrl: string }): Promise<{ url: string }>;

  /**
   * Close every checkout page of the customer that is still open, so none
   * can be paid after this. One completed in the meantime is left alone.
   * Called before a new checkout, and by org erasure. With `only:
   * 'subscription'`, a pack's page (paid once) is left open: a subscription
   * checkout must not close a pack checkout open in another tab (§144
   * t-1217). Optional, so an adapter written before it still compiles.
   */
  expireOpenCheckouts(customerRef: string, options?: { only?: 'subscription' }): Promise<void>;

  /**
   * Verify the signature over the raw body, then say what changed. Throws
   * {@link BillingSignatureError} on a bad or stale signature, before anything
   * is parsed.
   */
  parseWebhook(input: { rawBody: string; headers: Headers }): Promise<BillingEvent>;

  /** The subscription as the provider holds it now; `null` if it does not exist. */
  fetchSubscription(subscriptionRef: string): Promise<ProviderSubscription | null>;

  /** Every subscription of the customer that is `live`. */
  listLiveSubscriptions(customerRef: string): Promise<ProviderSubscription[]>;

  /** Every customer whose metadata names the org. Can lag a new customer. */
  findCustomerRefs(orgId: string): Promise<string[]>;

  /**
   * A period's quantity for one metered item; a later report for the same
   * meter and period replaces an earlier one (t-1097 sends them).
   */
  reportUsage(input: {
    customerRef: string;
    subscriptionRef: string;
    providerMeter: string;
    quantity: number;
    periodStart: Date;
    periodEnd: Date;
    final: boolean;
    at: Date;
    identifier: string;
  }): Promise<void>;

  /**
   * End it now, invoicing what is owed so far. One that has already ended,
   * or that the provider does not have, counts as success.
   */
  cancelSubscription(subscriptionRef: string): Promise<void>;

  /**
   * A hosted checkout for one pack, paid once (§144 t-1217). Creates the
   * org's customer as `createCheckout` does, and writes the org id and
   * `purchaseId` into the payment's metadata. Throws
   * {@link BillingPriceMissingError} when the provider has no active price
   * with the lookup key. Implemented when `capabilities.oneOffCheckout`.
   */
  createPackCheckout?(input: PackCheckoutInput): Promise<{ url: string; customerRef: string }>;

  /** The payment as the provider holds it now; `null` if it does not exist (§144 t-1217). */
  fetchPayment?(paymentRef: string): Promise<ProviderPayment | null>;

  /**
   * Charge this customer for this pack, without them present (§144 t-1218).
   * Idempotent on `purchaseId`: a repeat answers what the first did. Writes
   * the org id and `purchaseId` where {@link fetchPayment} reads them, so
   * the webhook can reconcile the payment. Throws
   * {@link BillingPriceMissingError} when the provider has no active price
   * with the lookup key; any other throw is a charge with no answer, asked
   * again with the same `purchaseId`. Implemented when
   * `capabilities.chargeWithoutCustomer`.
   */
  chargeForPack?(input: ChargeForPackInput): Promise<ChargeForPackAnswer>;
}

/**
 * A webhook whose signature did not verify: wrong secret, a body changed in
 * transit, a stale timestamp, or no signature at all. The route answers 400
 * and reads nothing else.
 */
export class BillingSignatureError extends Error {
  constructor(message = 'The webhook signature did not verify') {
    super(message);
    this.name = 'BillingSignatureError';
  }
}

/**
 * The provider has no active price with the plan's lookup key: the operator
 * has not set it up, or set it in the other mode (test or live). Checkout
 * answers that the plan cannot be bought yet; nothing was created.
 */
export class BillingPriceMissingError extends Error {
  constructor(readonly priceLookupKey: string) {
    super(`The payment provider has no active price with the lookup key "${priceLookupKey}"`);
    this.name = 'BillingPriceMissingError';
  }
}

/**
 * The provider no longer has the customer the org's record names (deleted
 * in the provider's dashboard, say). The portal answers that the org has no
 * billing account; a checkout makes a new customer.
 */
export class BillingCustomerMissingError extends Error {
  constructor(readonly customerRef: string) {
    super(`The payment provider has no customer "${customerRef}"`);
    this.name = 'BillingCustomerMissingError';
  }
}

/** The key of the provider that ships in core. An app cannot register it. */
export const STRIPE_PROVIDER_KEY = 'stripe';

/**
 * A provider an app registers. `create` runs once, when the provider is first
 * used with `BILLING_PROVIDER` naming it, so an SDK it imports is loaded only
 * then. Read the provider's own secrets inside it, from `lib/app/env.ts`.
 */
export interface BillingProviderRegistration {
  /** What `BILLING_PROVIDER` is set to: lower-case letters, digits, `_` and `-`. */
  key: string;
  create: () => BillingProvider | Promise<BillingProvider>;
  /**
   * Whether the secrets it needs are set, so config health can say so and
   * billing stays off rather than failing at the first checkout. Presence
   * only, never a value. Left out, it counts as configured.
   */
  configured?: () => boolean;
  /**
   * What the adapter `create()` builds declares as `capabilities.tax`, so
   * config health can say whether it can calculate tax without loading its
   * SDK (t-1210). Left out: it cannot. A built adapter whose
   * `capabilities.tax` differs fails to build.
   */
  tax?: BillingTaxCapability;
  /**
   * What the adapter declares as `capabilities.oneOffCheckout`, so config
   * health can say whether packs can be sold without loading its SDK
   * (§144 t-1217). Left out: it cannot. A built adapter that differs fails
   * to build.
   */
  oneOffCheckout?: boolean;
  /**
   * What the adapter declares as `capabilities.chargeWithoutCustomer`, so
   * config health can say whether automatic top-up can charge without
   * loading its SDK (§144 t-1218). Left out: it cannot. A built adapter that
   * differs fails to build.
   */
  chargeWithoutCustomer?: boolean;
}

/** The Stripe adapter's tax capability, known without building it. */
export const STRIPE_TAX_CAPABILITY: BillingTaxCapability = 'calculates';

/** Whether the Stripe adapter sells packs, known without building it (§144 t-1217). */
export const STRIPE_ONE_OFF_CHECKOUT = true;

/** Whether the Stripe adapter charges a saved card without the customer, known without building it (§144 t-1218). */
export const STRIPE_CHARGE_WITHOUT_CUSTOMER = true;

const PROVIDER_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/;

const providers = new Map<string, BillingProviderRegistration>();

/**
 * Register a payment provider. Call from `initAppBilling()` in
 * `lib/app/billing.ts`. Re-registering a key replaces it. A key that is not
 * a key, `stripe` (core's own), or a registration with no `create` throws,
 * which rolls back every plan and provider the init registered.
 */
export function registerBillingProvider(registration: BillingProviderRegistration): void {
  const key: unknown = registration.key;
  if (typeof key !== 'string' || !PROVIDER_KEY_PATTERN.test(key)) {
    throw new Error(
      `Billing provider key "${String(key)}" must be lower-case letters, digits, _ and -, starting with a letter, at most 40 characters`
    );
  }
  if (key === STRIPE_PROVIDER_KEY) {
    throw new Error(
      'The "stripe" billing provider ships in core; register yours under another key'
    );
  }
  if (typeof registration.create !== 'function') {
    throw new Error(`Billing provider "${key}" needs a create() function`);
  }
  const tax: unknown = registration.tax;
  if (tax !== undefined && !isBillingTaxCapability(tax)) {
    throw new Error(
      `Billing provider "${key}" declares tax ${JSON.stringify(tax)}; it must be ${BILLING_TAX_CAPABILITIES.join(' or ')}, or left out`
    );
  }
  const oneOff: unknown = registration.oneOffCheckout;
  if (oneOff !== undefined && typeof oneOff !== 'boolean') {
    throw new Error(
      `Billing provider "${key}" declares oneOffCheckout ${JSON.stringify(oneOff)}; it must be true, false, or left out`
    );
  }
  const charges: unknown = registration.chargeWithoutCustomer;
  if (charges !== undefined && typeof charges !== 'boolean') {
    throw new Error(
      `Billing provider "${key}" declares chargeWithoutCustomer ${JSON.stringify(charges)}; it must be true, false, or left out`
    );
  }
  providers.set(key, Object.freeze({ ...registration }));
}

/**
 * The app's registered providers, as a map the billing init gate snapshots
 * and restores. Not for reading which provider is in use: that is
 * `billingProvider()` in `lib/billing/config.ts`, which runs the init first.
 */
export function billingProviderRegistry(): Map<string, BillingProviderRegistration> {
  return providers;
}
