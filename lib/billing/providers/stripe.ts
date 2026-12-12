/**
 * The Stripe adapter (§139 t-1094): {@link BillingProvider} over the `stripe`
 * SDK.
 *
 * **Loaded only when chosen.** `lib/billing/config.ts` imports this module
 * with a dynamic `import()` when `BILLING_PROVIDER=stripe`, and nothing else
 * imports it, so the SDK is never loaded on an install that does not bill
 * (`tests/unit/lib/billing/config.test.ts` holds that). Do not import it
 * statically.
 *
 * **The API version is pinned here** ({@link STRIPE_API_VERSION}), so an SDK
 * upgrade does not move it silently. The webhook reads only each event's id,
 * type and object references and fetches the subscription itself, so the
 * version the endpoint is registered with in the Dashboard matters less than
 * it would if event snapshots were applied.
 *
 * No Stripe type leaves this file. The mapping from Stripe's statuses to the
 * neutral ones is {@link toProviderSubscription}, and from events to
 * {@link BillingEvent} is {@link toBillingEvent}; both are pure, and tested
 * on their own.
 *
 * @see .context/billing/billing.md#the-adapter
 */

import Stripe from 'stripe';

import {
  BillingCustomerMissingError,
  BillingPriceMissingError,
  BillingSignatureError,
  STRIPE_PROVIDER_KEY,
  STRIPE_TAX_CAPABILITY,
  STRIPE_ONE_OFF_CHECKOUT,
  STRIPE_CHARGE_WITHOUT_CUSTOMER,
  type BillingEvent,
  type BillingProvider,
  type ChargeForPackAnswer,
  type ChargeForPackInput,
  type PackCheckoutInput,
  type ProviderPayment,
  type ProviderRefund,
  type ProviderSubscription,
} from '@/lib/billing/provider';
import type { TaxInstruction } from '@/lib/billing/tax';

/** The Stripe API version every request is made at. Move it deliberately. */
export const STRIPE_API_VERSION = '2026-10-28.endive';

/** The metadata key that names the org on a customer, session and subscription. */
export const STRIPE_ORG_METADATA_KEY = 'sunrise_org_id';

/** The metadata key that names the platform's `BillingPayment` on a pack's session and payment. */
export const STRIPE_PURCHASE_METADATA_KEY = 'sunrise_purchase_id';

/**
 * The metadata key on a refund whose value reaches the app's refund rule as
 * its note (§144 t-1239): a fork's own refund button sets it when it makes
 * the refund, so its reason reaches the rule.
 */
export const STRIPE_REFUND_NOTE_METADATA_KEY = 'sunrise_note';

/** The earliest a pack's page may expire: Stripe's 30 minutes, and a minute's margin. */
const STRIPE_MIN_PAGE_MS = 31 * 60 * 1000;

/** What an org id must look like to go into a customer search query. */
const SEARCHABLE_ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface StripeProviderOptions {
  secretKey: string;
  webhookSecret: string;
  /** Where the API is; tests point it at `stripe-mock`. Default: Stripe. */
  api?: { host: string; port: number; protocol: 'http' | 'https' };
}

type StripeId = string | { id: string } | null | undefined;

function refOf(value: StripeId): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : value.id;
}

function dateOf(seconds: number): Date {
  return new Date(seconds * 1000);
}

/** Whether Stripe could still charge for or resume a subscription in this status. */
function isLive(status: string): boolean {
  return status !== 'canceled' && status !== 'incomplete_expired';
}

/** Stripe's status, as it bears on access (the spec's mapping table). */
function neutralStatus(status: string): ProviderSubscription['status'] {
  switch (status) {
    case 'trialing':
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'incomplete':
      return 'incomplete';
    default:
      // canceled, unpaid, incomplete_expired, paused, and any status a later
      // API version adds: access stops until it is understood.
      return 'ended';
  }
}

/** A Stripe subscription in the neutral shape. */
export function toProviderSubscription(subscription: Stripe.Subscription): ProviderSubscription {
  const items = subscription.items.data;
  // Since 2025-03-31.basil the period is on each item, not the subscription.
  // Items on one subscription share a period; the widest is taken in case
  // they do not.
  const starts = items.map((item) => item.current_period_start);
  const ends = items.map((item) => item.current_period_end);
  const periodStart = starts.length > 0 ? Math.min(...starts) : subscription.start_date;
  const periodEnd = ends.length > 0 ? Math.max(...ends) : subscription.start_date;
  const lookupKeys = items
    .map((item) => item.price.lookup_key)
    .filter((key): key is string => typeof key === 'string' && key.length > 0);
  const orgId = subscription.metadata[STRIPE_ORG_METADATA_KEY];
  return {
    ref: subscription.id,
    customerRef: refOf(subscription.customer) ?? '',
    status: neutralStatus(subscription.status),
    providerStatus: subscription.status,
    priceLookupKeys: [...new Set(lookupKeys)],
    periodStart: dateOf(periodStart),
    periodEnd: dateOf(periodEnd),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    endedAt: subscription.ended_at === null ? null : dateOf(subscription.ended_at),
    live: isLive(subscription.status),
    orgId: typeof orgId === 'string' && orgId.length > 0 ? orgId : null,
    // Stripe answers its three-letter code in lower case already.
    currency:
      typeof subscription.currency === 'string' && subscription.currency.length > 0
        ? subscription.currency.toLowerCase()
        : null,
  };
}

/** The events the webhook acts on. Every other type is answered and ignored. */
export const STRIPE_WEBHOOK_EVENTS = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'checkout.session.completed',
  'invoice.payment_failed',
  // A pack's payment (§144 t-1217): paid, failed, refunded, disputed.
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
  // A pack's refund that failed or was cancelled after it was made (§144 t-1232).
  'charge.refund.updated',
  'refund.failed',
] as const satisfies readonly Stripe.Event.Type[];

/** A `payment_changed` event, or `ignored` when it names no payment to fetch. */
function paymentChanged(
  base: { id: string; providerType: string },
  customer: StripeId,
  paymentIntent: StripeId
): BillingEvent {
  const paymentRef = refOf(paymentIntent);
  if (paymentRef === null) {
    return { ...base, kind: 'ignored', customerRef: null, subscriptionRef: null };
  }
  return {
    ...base,
    kind: 'payment_changed',
    customerRef: refOf(customer),
    subscriptionRef: null,
    paymentRef,
  };
}

/** What a verified Stripe event says changed. */
export function toBillingEvent(event: Stripe.Event): BillingEvent {
  const base = { id: event.id, providerType: event.type };
  switch (event.type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed': {
      const subscription = event.data.object;
      return {
        ...base,
        kind: 'subscription_changed',
        customerRef: refOf(subscription.customer),
        subscriptionRef: subscription.id,
      };
    }
    case 'checkout.session.completed': {
      const session = event.data.object;
      // A pack's checkout is paid once: the payment changed (§144 t-1217).
      if (session.mode === 'payment') {
        return paymentChanged(base, session.customer, session.payment_intent);
      }
      if (session.mode !== 'subscription') {
        return { ...base, kind: 'ignored', customerRef: null, subscriptionRef: null };
      }
      return {
        ...base,
        kind: 'checkout_completed',
        customerRef: refOf(session.customer),
        subscriptionRef: refOf(session.subscription),
      };
    }
    case 'invoice.payment_failed': {
      const invoice = event.data.object;
      return {
        ...base,
        kind: 'payment_failed',
        customerRef: refOf(invoice.customer),
        subscriptionRef: refOf(invoice.parent?.subscription_details?.subscription),
      };
    }
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.async_payment_failed': {
      const session = event.data.object;
      if (session.mode !== 'payment') {
        return { ...base, kind: 'ignored', customerRef: null, subscriptionRef: null };
      }
      return paymentChanged(base, session.customer, session.payment_intent);
    }
    case 'payment_intent.succeeded':
    case 'payment_intent.payment_failed': {
      const intent = event.data.object;
      return paymentChanged(base, intent.customer, intent.id);
    }
    case 'charge.refunded': {
      const charge = event.data.object;
      return paymentChanged(base, charge.customer, charge.payment_intent);
    }
    case 'charge.refund.updated':
    case 'refund.failed': {
      // A refund names no customer: the webhook finds the org from the
      // payment's metadata, as for a dispute (t-1232).
      const refund = event.data.object;
      return paymentChanged(base, null, refund.payment_intent);
    }
    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      // A dispute names no customer: the webhook finds the org from the
      // payment's metadata.
      const dispute = event.data.object;
      return paymentChanged(base, null, dispute.payment_intent);
    }
    default:
      return { ...base, kind: 'ignored', customerRef: null, subscriptionRef: null };
  }
}

/** `numerator ÷ denominator`, both zero or more, rounded half up. */
function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/**
 * Stripe's refunded amount includes the tax refunded; the platform counts a
 * refund before tax (`billing.md`, "What a payment record keeps"):
 * `refunded × amount ÷ (amount + tax)`, rounded half up, and never more
 * than `amount`.
 */
export function refundedBeforeTax(refunded: bigint, amount: bigint, tax: bigint): bigint {
  const gross = amount + tax;
  if (refunded <= 0n || gross <= 0n) return 0n;
  if (refunded >= gross) return amount;
  return divideHalfUp(refunded * amount, gross);
}

/** Stripe's dispute statuses, as the platform reads them; the worst wins. */
function disputeOf(
  disputes: readonly Pick<Stripe.Dispute, 'status'>[]
): ProviderPayment['dispute'] {
  const statuses = disputes.map((d) => d.status);
  if (statuses.includes('lost')) return 'lost';
  const settled = new Set<string>(['won', 'warning_closed', 'prevented']);
  if (statuses.some((status) => !settled.has(status))) return 'open';
  return statuses.length > 0 ? 'won' : 'none';
}

function metadataValue(
  key: string,
  ...sources: (Stripe.Metadata | null | undefined)[]
): string | null {
  for (const source of sources) {
    const value = source?.[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

/** What {@link toProviderPayment} reads: the payment, and what Stripe holds beside it. */
export interface StripePaymentParts {
  intent: Stripe.PaymentIntent;
  session: Stripe.Checkout.Session | null;
  invoice: Stripe.Invoice | null;
  disputes: readonly Pick<Stripe.Dispute, 'status'>[];
  /**
   * The payment's refunds (t-1232). Left out or empty, the latest charge's
   * `amount_refunded` is the refunded amount, as before.
   */
  refunds?: readonly StripeRefundPart[];
}

/** What {@link toProviderPayment} reads of a refund: its amount and status, and (t-1239) its id, reason and metadata. */
export type StripeRefundPart = Pick<Stripe.Refund, 'amount' | 'status'> &
  Partial<Pick<Stripe.Refund, 'id' | 'reason' | 'metadata'>>;

/** A refund's statuses that mean it did not reach the customer (t-1232). */
const REFUND_DID_NOT_REACH: ReadonlySet<string> = new Set(['failed', 'canceled']);

/**
 * What the payment's refunds come to, tax included as Stripe holds them:
 * those that stand (pending, needing action, or succeeded) and those that
 * failed or were cancelled (t-1232). With no refunds listed, the latest
 * charge's `amount_refunded` stands and nothing failed.
 */
export function refundTotals(
  refunds: readonly StripeRefundPart[],
  chargeRefunded: bigint
): { standing: bigint; failed: bigint } {
  if (refunds.length === 0) return { standing: chargeRefunded, failed: 0n };
  let standing = 0n;
  let failed = 0n;
  for (const refund of refunds) {
    if (refund.status !== null && REFUND_DID_NOT_REACH.has(refund.status)) {
      failed += BigInt(refund.amount);
    } else {
      standing += BigInt(refund.amount);
    }
  }
  return { standing, failed };
}

/**
 * The payment's refunds one by one (§144 t-1239): each listed refund that has
 * an id, its amount before tax, whether it stands, Stripe's reason code and
 * the note a fork's refund button put in its `sunrise_note` metadata. Left
 * out (undefined) when Stripe listed none, so the platform reads the running
 * total instead.
 */
export function providerRefunds(
  refunds: readonly StripeRefundPart[],
  amount: bigint,
  tax: bigint
): ProviderRefund[] | undefined {
  const listed = refunds.filter(
    (refund): refund is StripeRefundPart & { id: string } =>
      typeof refund.id === 'string' && refund.id.length > 0
  );
  if (listed.length === 0) return undefined;
  return listed.map((refund) => {
    const note = refund.metadata?.[STRIPE_REFUND_NOTE_METADATA_KEY];
    return {
      ref: refund.id,
      amountMinor: refundedBeforeTax(BigInt(refund.amount), amount, tax),
      status:
        refund.status !== null && REFUND_DID_NOT_REACH.has(refund.status) ? 'failed' : 'standing',
      reason: typeof refund.reason === 'string' && refund.reason.length > 0 ? refund.reason : null,
      note: typeof note === 'string' && note.length > 0 ? note : null,
    };
  });
}

/**
 * A Stripe payment in the neutral shape (the spec's mapping table). Amounts
 * come from the invoice when there is one (`total_excluding_tax`, and the
 * sum of `total_taxes`), else from the Checkout Session's totals, else from
 * the PaymentIntent with no tax. The refunded amount is the payment's
 * refunds that stand, and the failed amount those that failed or were
 * cancelled (t-1232), each before tax; with no refunds listed, the latest
 * charge's `amount_refunded`. A failed async payment, a cancelled intent, or an expired
 * session that was never paid reads as `failed`.
 */
export function toProviderPayment(parts: StripePaymentParts): ProviderPayment {
  const { intent, session, invoice } = parts;
  let amount: bigint;
  let tax: bigint;
  if (invoice !== null && invoice.total_excluding_tax !== null) {
    amount = BigInt(invoice.total_excluding_tax);
    tax = (invoice.total_taxes ?? []).reduce((sum, t) => sum + BigInt(t.amount), 0n);
  } else if (session !== null && session.amount_total !== null) {
    tax = BigInt(session.total_details?.amount_tax ?? 0);
    amount = BigInt(session.amount_total) - tax;
  } else {
    amount = BigInt(intent.amount_received > 0 ? intent.amount_received : intent.amount);
    tax = 0n;
  }
  const charge =
    typeof intent.latest_charge === 'object' && intent.latest_charge !== null
      ? intent.latest_charge
      : null;
  const refunded = refundTotals(parts.refunds ?? [], BigInt(charge?.amount_refunded ?? 0));
  const refunds = providerRefunds(parts.refunds ?? [], amount, tax);

  let status: ProviderPayment['status'] = 'pending';
  if (intent.status === 'succeeded') status = 'paid';
  else if (
    intent.status === 'canceled' ||
    // A declined card on a page still open is not a failure: the customer
    // can try another card until the page expires (review round 1).
    (intent.status === 'requires_payment_method' &&
      intent.last_payment_error !== null &&
      session?.status !== 'open') ||
    session?.status === 'expired'
  ) {
    status = 'failed';
  }

  return {
    ref: intent.id,
    customerRef: refOf(intent.customer) ?? refOf(session?.customer) ?? '',
    // A top-up's payment is made by its invoice, which carries the metadata (t-1218).
    orgId: metadataValue(
      STRIPE_ORG_METADATA_KEY,
      intent.metadata,
      session?.metadata,
      invoice?.metadata
    ),
    purchaseId: metadataValue(
      STRIPE_PURCHASE_METADATA_KEY,
      intent.metadata,
      session?.metadata,
      invoice?.metadata
    ),
    status,
    currency: intent.currency.toLowerCase(),
    amountMinor: amount,
    taxMinor: tax,
    refundedMinor: refundedBeforeTax(refunded.standing, amount, tax),
    refundFailedMinor: refundedBeforeTax(refunded.failed, amount, tax),
    ...(refunds ? { refunds } : {}),
    dispute: disputeOf(parts.disputes),
    invoiceRef: invoice?.id ?? null,
  };
}

/**
 * The Checkout Session a pack is bought through (the spec's mapping table):
 * payment mode, the price by its id, the currency, an invoice, the org and
 * the purchase in the metadata of the session, the payment and the invoice,
 * the card saved for later only when asked, and the tax instruction.
 */
export function stripePackSessionParams(
  input: PackCheckoutInput,
  priceId: string,
  customerRef: string
): Stripe.Checkout.SessionCreateParams {
  const metadata = {
    [STRIPE_ORG_METADATA_KEY]: input.orgId,
    [STRIPE_PURCHASE_METADATA_KEY]: input.purchaseId,
  };
  return {
    mode: 'payment',
    customer: customerRef,
    client_reference_id: input.orgId,
    line_items: [{ price: priceId, quantity: 1 }],
    currency: input.currency,
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    expires_at: Math.floor(input.expiresAt.getTime() / 1000),
    metadata,
    payment_intent_data: {
      metadata,
      ...(input.savePaymentMethod ? { setup_future_usage: 'off_session' as const } : {}),
    },
    invoice_creation: { enabled: true, invoice_data: { metadata } },
    ...stripeTaxParams(input.tax),
  };
}

/**
 * The card error codes that mean the bank wants the cardholder (the spec's
 * mapping): `authentication_required` on a payment, and
 * `invoice_payment_intent_requires_action` when an invoice's payment needs
 * it. Both are in the `stripe` package's error codes (23.1.0).
 */
const NEEDS_CUSTOMER_CODES = new Set([
  'authentication_required',
  'invoice_payment_intent_requires_action',
]);

/** The idempotency key of one step of a top-up's charge: the purchase, and the step. */
export function stripeTopUpIdempotencyKey(
  purchaseId: string,
  step: 'invoice' | 'item' | 'finalize' | 'pay'
): string {
  return `sunrise-top-up:${purchaseId}:${step}`;
}

/**
 * The invoice a top-up is charged through (t-1218's call, the spec's mapping
 * table): charged automatically, never advanced or retried by Stripe on its
 * own, holding only the pack's line, with the org and the purchase in its
 * metadata, and automatic tax when the instruction calculates it. An
 * invoice, not a bare PaymentIntent, because a PaymentIntent carries no tax:
 * Stripe Tax calculates on the invoice, which also records the tax the
 * payment's `fetchPayment` reads.
 */
export function stripeTopUpInvoiceParams(input: ChargeForPackInput): Stripe.InvoiceCreateParams {
  return {
    customer: input.customerRef,
    currency: input.currency,
    collection_method: 'charge_automatically',
    auto_advance: false,
    pending_invoice_items_behavior: 'exclude',
    metadata: {
      [STRIPE_ORG_METADATA_KEY]: input.orgId,
      [STRIPE_PURCHASE_METADATA_KEY]: input.purchaseId,
    },
    ...(input.tax?.calculate ? { automatic_tax: { enabled: true } } : {}),
  };
}

/** The Checkout Session parameters that carry a tax instruction. */
type StripeTaxParams = Pick<
  Stripe.Checkout.SessionCreateParams,
  'automatic_tax' | 'tax_id_collection' | 'billing_address_collection' | 'customer_update'
>;

/**
 * A neutral {@link TaxInstruction} as Checkout Session parameters (the
 * spec's mapping table). Left out, or all three false: none of the keys, so
 * the session is today's call.
 *
 * The adapter always passes an existing customer, so Stripe keeps what
 * Checkout collected only when `customer_update` says so: the address on
 * any of the three, and the name only with tax ID collection, which
 * requires it. `name: 'auto'` saves the name entered at checkout onto
 * `customer.name`, replacing the org's name there, so it is not sent when
 * nothing needs it (t-1210's call).
 */
export function stripeTaxParams(tax: TaxInstruction | undefined): StripeTaxParams {
  if (!tax || (!tax.calculate && !tax.collectTaxId && !tax.collectBillingAddress)) return {};
  return {
    ...(tax.calculate ? { automatic_tax: { enabled: true } } : {}),
    ...(tax.collectTaxId ? { tax_id_collection: { enabled: true } } : {}),
    ...(tax.collectBillingAddress ? { billing_address_collection: 'required' as const } : {}),
    customer_update: tax.collectTaxId ? { address: 'auto', name: 'auto' } : { address: 'auto' },
  };
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Stripe.errors.StripeInvalidRequestError && error.code === 'resource_missing'
  );
}

/** Build the adapter. Called once, by `lib/billing/config.ts`. */
export function createStripeProvider(options: StripeProviderOptions): BillingProvider {
  const stripe = new Stripe(options.secretKey, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
    timeout: 20_000,
    appInfo: { name: 'Sunrise billing' },
    ...(options.api ?? {}),
  });

  async function fetchSubscription(subscriptionRef: string): Promise<ProviderSubscription | null> {
    try {
      return toProviderSubscription(await stripe.subscriptions.retrieve(subscriptionRef));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /** Whether Stripe still has the customer: a deleted one reads back marked `deleted`. */
  async function customerExists(customerRef: string): Promise<boolean> {
    try {
      const customer = await stripe.customers.retrieve(customerRef);
      return !('deleted' in customer && customer.deleted === true);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * The org's customer: the stored one while Stripe still has it, else a new
   * one with the org in its metadata. A stored customer deleted at Stripe is
   * replaced, rather than every checkout failing on it; the caller stores
   * the new reference.
   */
  async function ensureCustomer(input: {
    orgId: string;
    orgName: string;
    customerRef: string | null;
  }): Promise<{ customerRef: string; stored: boolean }> {
    const stored = input.customerRef === null ? false : await customerExists(input.customerRef);
    if (stored && input.customerRef !== null) return { customerRef: input.customerRef, stored };
    const created = await stripe.customers.create({
      name: input.orgName,
      metadata: { [STRIPE_ORG_METADATA_KEY]: input.orgId },
    });
    return { customerRef: created.id, stored: false };
  }

  /** The active price with the lookup key, or {@link BillingPriceMissingError}. */
  async function priceByLookupKey(lookupKey: string): Promise<Stripe.Price> {
    const prices = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
    const price = prices.data[0];
    if (!price) throw new BillingPriceMissingError(lookupKey);
    return price;
  }

  async function expireOpenCheckouts(
    customerRef: string,
    options: { only?: 'subscription' } = {}
  ): Promise<void> {
    try {
      for await (const open of stripe.checkout.sessions.list({
        customer: customerRef,
        status: 'open',
        limit: 100,
      })) {
        // A pack's page is left to a subscription checkout (t-1217).
        if (options.only === 'subscription' && open.mode !== 'subscription') continue;
        // One completed since the list can no longer be expired, and is the
        // webhook's to record.
        await stripe.checkout.sessions.expire(open.id).catch((error: unknown) => {
          if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
        });
      }
    } catch (error) {
      // A customer Stripe no longer has has no open checkouts.
      if (isMissing(error)) return;
      throw error;
    }
  }

  /** The customer's most recently saved card, or `null` (none, or no such customer). */
  async function savedCard(customerRef: string): Promise<string | null> {
    try {
      const cards = await stripe.customers.listPaymentMethods(customerRef, {
        type: 'card',
        limit: 1,
      });
      return cards.data[0]?.id ?? null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /** The PaymentIntent that paid, or is paying, an invoice. */
  async function invoicePaymentRef(invoiceRef: string): Promise<string | null> {
    const payments = await stripe.invoicePayments.list({ invoice: invoiceRef, limit: 1 });
    return refOf(payments.data[0]?.payment.payment_intent);
  }

  /**
   * Charge a top-up: an invoice for the pack's price, finalised and paid
   * off-session with the customer's saved card. Every step carries an
   * idempotency key from the purchase, so a repeat after a lost answer
   * replays what Stripe answered the first time (within Stripe's 24 hours,
   * the most a top-up waits before the platform fails it).
   */
  async function chargeForPack(input: ChargeForPackInput): Promise<ChargeForPackAnswer> {
    const price = await priceByLookupKey(input.priceLookupKey);
    const card = await savedCard(input.customerRef);
    if (card === null) return { status: 'no_payment_method' };
    const key = (step: Parameters<typeof stripeTopUpIdempotencyKey>[1]) => ({
      idempotencyKey: stripeTopUpIdempotencyKey(input.purchaseId, step),
    });
    const invoice = await stripe.invoices.create(stripeTopUpInvoiceParams(input), key('invoice'));
    await stripe.invoiceItems.create(
      {
        customer: input.customerRef,
        invoice: invoice.id,
        pricing: { price: price.id },
        metadata: { [STRIPE_PURCHASE_METADATA_KEY]: input.purchaseId },
      },
      key('item')
    );
    const finalized = await stripe.invoices.finalizeInvoice(
      invoice.id,
      { auto_advance: false },
      key('finalize')
    );
    try {
      const paid = await stripe.invoices.pay(
        invoice.id,
        { off_session: true, payment_method: card },
        key('pay')
      );
      const paymentRef = await invoicePaymentRef(invoice.id);
      // No payment to name is no answer: asked again with the same purchase.
      if (paymentRef === null) throw new Error(`Stripe invoice ${invoice.id} has no payment`);
      return { status: paid.status === 'paid' ? 'paid' : 'pending', paymentRef };
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeError)) throw error;
      const code = error.code ?? '';
      if (NEEDS_CUSTOMER_CODES.has(code)) {
        const paymentRef = error.payment_intent?.id ?? (await invoicePaymentRef(invoice.id));
        const actionUrl = finalized.hosted_invoice_url ?? null;
        if (paymentRef !== null && actionUrl !== null) {
          // The invoice's own page: the cardholder confirms the same payment,
          // with the same tax, under the same purchase.
          return { status: 'needs_customer', paymentRef, actionUrl };
        }
      }
      if (!(error instanceof Stripe.errors.StripeCardError)) throw error;
      const paymentRef = error.payment_intent?.id ?? (await invoicePaymentRef(invoice.id));
      // Nothing more is collected on a declined top-up: the invoice is voided,
      // so it cannot be paid later beside the pack the owner is asked to buy.
      await stripe.invoices.voidInvoice(invoice.id).catch((voidError: unknown) => {
        if (!(voidError instanceof Stripe.errors.StripeInvalidRequestError)) throw voidError;
      });
      return {
        status: 'declined',
        paymentRef,
        reason: error.decline_code ?? (code || 'card_declined'),
      };
    }
  }

  return {
    key: STRIPE_PROVIDER_KEY,
    capabilities: {
      tax: STRIPE_TAX_CAPABILITY,
      oneOffCheckout: STRIPE_ONE_OFF_CHECKOUT,
      refundEvents: true,
      chargeWithoutCustomer: STRIPE_CHARGE_WITHOUT_CUSTOMER,
    },

    chargeForPack,

    async createCheckout(input) {
      const price = await priceByLookupKey(input.priceLookupKey);

      const metadata = { [STRIPE_ORG_METADATA_KEY]: input.orgId };
      const { customerRef, stored } = await ensureCustomer(input);

      // One open checkout per customer: a page left open in another tab and
      // paid after this one would start a second subscription.
      if (stored) await expireOpenCheckouts(customerRef, { only: 'subscription' });

      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: customerRef,
        client_reference_id: input.orgId,
        line_items: [{ price: price.id, quantity: 1 }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        metadata,
        subscription_data: { metadata },
        // Nothing without an instruction: today's call (t-1210).
        ...stripeTaxParams(input.tax),
      });
      if (!session.url) throw new Error('Stripe returned a checkout session with no URL');
      return { url: session.url, customerRef };
    },

    async openPortal(input) {
      try {
        const session = await stripe.billingPortal.sessions.create({
          customer: input.customerRef,
          return_url: input.returnUrl,
        });
        return { url: session.url };
      } catch (error) {
        if (isMissing(error)) throw new BillingCustomerMissingError(input.customerRef);
        throw error;
      }
    },

    expireOpenCheckouts,

    parseWebhook(input) {
      const signature = input.headers.get('stripe-signature');
      if (!signature) {
        return Promise.reject(
          new BillingSignatureError('The webhook has no Stripe-Signature header')
        );
      }
      let event: Stripe.Event;
      try {
        // Verifies the HMAC over the raw bytes and refuses a timestamp older
        // than five minutes, before anything is parsed.
        event = stripe.webhooks.constructEvent(input.rawBody, signature, options.webhookSecret);
      } catch (error) {
        if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
          return Promise.reject(new BillingSignatureError());
        }
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return Promise.resolve(toBillingEvent(event));
    },

    fetchSubscription,

    async listLiveSubscriptions(customerRef) {
      const live: ProviderSubscription[] = [];
      try {
        for await (const subscription of stripe.subscriptions.list({
          customer: customerRef,
          status: 'all',
          limit: 100,
        })) {
          if (isLive(subscription.status)) live.push(toProviderSubscription(subscription));
        }
      } catch (error) {
        // A customer deleted at Stripe has no subscriptions: deleting it
        // cancels them. Read as none, so erasure is not stuck retrying.
        if (isMissing(error)) return [];
        throw error;
      }
      return live;
    },

    async findCustomerRefs(orgId) {
      // The org id goes into a query string, so only an id that cannot
      // change the query's meaning is searched for.
      if (!SEARCHABLE_ORG_ID.test(orgId)) return [];
      const refs: string[] = [];
      for await (const customer of stripe.customers.search({
        query: `metadata['${STRIPE_ORG_METADATA_KEY}']:'${orgId}'`,
        limit: 100,
      })) {
        refs.push(customer.id);
      }
      return refs;
    },

    async reportUsage(input) {
      await stripe.billing.meterEvents.create({
        event_name: input.providerMeter,
        identifier: input.identifier,
        timestamp: Math.floor(input.at.getTime() / 1000),
        payload: {
          stripe_customer_id: input.customerRef,
          value: String(Math.trunc(input.quantity)),
        },
      });
    },

    async createPackCheckout(input) {
      const price = await priceByLookupKey(input.priceLookupKey);
      const { customerRef } = await ensureCustomer(input);
      // The customer's other open pages are left alone: a subscription
      // checkout may be open in another tab (t-1217's call).
      // Stripe refuses an expiry under 30 minutes from the session's creation:
      // the price and customer calls before it may have taken a while, so the
      // page's expiry is at least 31 minutes from now (review round 3).
      const earliest = new Date(Date.now() + STRIPE_MIN_PAGE_MS);
      const expiresAt = input.expiresAt > earliest ? input.expiresAt : earliest;
      const session = await stripe.checkout.sessions.create(
        stripePackSessionParams({ ...input, expiresAt }, price.id, customerRef)
      );
      if (!session.url) throw new Error('Stripe returned a checkout session with no URL');
      return { url: session.url, customerRef };
    },

    async fetchPayment(paymentRef) {
      let intent: Stripe.PaymentIntent;
      try {
        intent = await stripe.paymentIntents.retrieve(paymentRef, { expand: ['latest_charge'] });
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      // A PaymentIntent carries no invoice at this API version: a pack's is on
      // its Checkout Session, and an invoice-charged payment's (t-1218) is
      // listed by the payment.
      const sessions = await stripe.checkout.sessions.list({
        payment_intent: paymentRef,
        limit: 1,
      });
      const session = sessions.data[0] ?? null;
      let invoiceRef = refOf(session?.invoice);
      if (invoiceRef === null) {
        const payments = await stripe.invoicePayments.list({
          payment: { type: 'payment_intent', payment_intent: paymentRef },
          limit: 1,
        });
        invoiceRef = refOf(payments.data[0]?.invoice);
      }
      const invoice = invoiceRef === null ? null : await stripe.invoices.retrieve(invoiceRef);
      // Every refund with its status, so one that failed after it was made
      // is told apart from one that stands (t-1232); read beside the disputes.
      const [disputes, refunds] = await Promise.all([
        stripe.disputes.list({ payment_intent: paymentRef, limit: 10 }),
        stripe.refunds.list({ payment_intent: paymentRef, limit: 100 }),
      ]);
      return toProviderPayment({
        intent,
        session,
        invoice,
        disputes: disputes.data,
        refunds: refunds.data,
      });
    },

    async cancelSubscription(subscriptionRef) {
      const current = await fetchSubscription(subscriptionRef);
      if (!current?.live) return;
      try {
        await stripe.subscriptions.cancel(subscriptionRef, { invoice_now: true, prorate: false });
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
    },
  };
}
