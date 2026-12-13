/**
 * Unit Tests: the Stripe adapter's pack methods (§144 t-1217)
 *
 * The `stripe` SDK is replaced by a recorder, so these pin what the adapter
 * asks Stripe for when a pack is bought (`createPackCheckout`) and read back
 * (`fetchPayment`), and the pure mappings: Stripe's events to
 * `payment_changed`, a payment to the neutral shape, and the refund counted
 * before tax.
 *
 * @see lib/billing/providers/stripe.ts
 * @see .context/billing/prepaid-balances.md "Stripe's mapping"
 * @see .context/billing/billing.md "What a payment record keeps"
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';

const sdk = vi.hoisted(() => {
  class StripeInvalidRequestError extends Error {
    code?: string;
    constructor(code?: string) {
      super(code ?? 'invalid');
      this.code = code;
    }
  }
  class StripeSignatureVerificationError extends Error {}
  const calls = {
    constructed: [] as unknown[],
    pricesList: vi.fn(),
    customersCreate: vi.fn(),
    customersRetrieve: vi.fn(),
    sessionsCreate: vi.fn(),
    sessionsList: vi.fn(),
    sessionsExpire: vi.fn(),
    paymentIntentsRetrieve: vi.fn(),
    invoicePaymentsList: vi.fn(),
    invoicesRetrieve: vi.fn(),
    disputesList: vi.fn(),
    refundsList: vi.fn(),
  };
  return { calls, StripeInvalidRequestError, StripeSignatureVerificationError };
});

vi.mock('stripe', () => {
  class Stripe {
    static errors = {
      StripeInvalidRequestError: sdk.StripeInvalidRequestError,
      StripeSignatureVerificationError: sdk.StripeSignatureVerificationError,
    };
    prices = { list: sdk.calls.pricesList };
    customers = {
      create: sdk.calls.customersCreate,
      retrieve: sdk.calls.customersRetrieve,
    };
    checkout = {
      sessions: {
        create: sdk.calls.sessionsCreate,
        list: sdk.calls.sessionsList,
        expire: sdk.calls.sessionsExpire,
      },
    };
    paymentIntents = { retrieve: sdk.calls.paymentIntentsRetrieve };
    invoicePayments = { list: sdk.calls.invoicePaymentsList };
    invoices = { retrieve: sdk.calls.invoicesRetrieve };
    disputes = { list: sdk.calls.disputesList };
    refunds = { list: sdk.calls.refundsList };
    constructor(...args: unknown[]) {
      sdk.calls.constructed.push(args);
    }
  }
  return { default: Stripe };
});

import { BillingPriceMissingError, type PackCheckoutInput } from '@/lib/billing/provider';
import {
  createStripeProvider,
  refundedBeforeTax,
  refundTotals,
  STRIPE_PURCHASE_METADATA_KEY,
  STRIPE_WEBHOOK_EVENTS,
  stripePackSessionParams,
  toBillingEvent,
  toProviderPayment,
} from '@/lib/billing/providers/stripe';

const calls = sdk.calls;

const PAGE_EXPIRES = new Date('2026-12-07T12:31:00Z');
const PAGE_EXPIRES_UNIX = Math.floor(PAGE_EXPIRES.getTime() / 1000);

const FULL_TAX = { calculate: true, collectTaxId: true, collectBillingAddress: true };

function packInput(overrides: Partial<PackCheckoutInput> = {}): PackCheckoutInput {
  return {
    orgId: 'org_a',
    orgName: 'Acme',
    customerRef: 'cus_old',
    purchaseId: 'pay_1',
    priceLookupKey: 'pack_100',
    currency: 'gbp',
    expiresAt: PAGE_EXPIRES,
    savePaymentMethod: false,
    successUrl: 'https://app.test/s',
    cancelUrl: 'https://app.test/c',
    ...overrides,
  };
}

const METADATA = { sunrise_org_id: 'org_a', sunrise_purchase_id: 'pay_1' };

/** What the adapter sends for packInput() with no tax and no saved card. */
const BASE_PARAMS = {
  mode: 'payment',
  customer: 'cus_old',
  client_reference_id: 'org_a',
  line_items: [{ price: 'price_1', quantity: 1 }],
  currency: 'gbp',
  success_url: 'https://app.test/s',
  cancel_url: 'https://app.test/c',
  // The page stops taking payment when the platform's guard says (t-1217).
  expires_at: PAGE_EXPIRES_UNIX,
  metadata: METADATA,
  payment_intent_data: { metadata: METADATA },
  invoice_creation: { enabled: true, invoice_data: { metadata: METADATA } },
};

function intent(overrides: Record<string, unknown> = {}): Stripe.PaymentIntent {
  return {
    id: 'pi_1',
    object: 'payment_intent',
    customer: 'cus_1',
    status: 'succeeded',
    amount: 1080,
    amount_received: 1080,
    currency: 'GBP',
    latest_charge: null,
    last_payment_error: null,
    metadata: {},
    ...overrides,
  } as unknown as Stripe.PaymentIntent;
}

function session(overrides: Record<string, unknown> = {}): Stripe.Checkout.Session {
  return {
    id: 'cs_1',
    object: 'checkout.session',
    mode: 'payment',
    status: 'complete',
    customer: 'cus_1',
    payment_intent: 'pi_1',
    invoice: null,
    amount_total: null,
    total_details: null,
    metadata: {},
    ...overrides,
  } as unknown as Stripe.Checkout.Session;
}

function invoice(overrides: Record<string, unknown> = {}): Stripe.Invoice {
  return {
    id: 'in_1',
    object: 'invoice',
    total_excluding_tax: 900,
    total_taxes: [{ amount: 180 }],
    ...overrides,
  } as unknown as Stripe.Invoice;
}

function charge(amountRefunded: number): Stripe.Charge {
  return { id: 'ch_1', object: 'charge', amount_refunded: amountRefunded } as Stripe.Charge;
}

function event(type: string, object: Record<string, unknown>): Stripe.Event {
  return {
    id: 'evt_1',
    object: 'event',
    type,
    data: { object },
  } as unknown as Stripe.Event;
}

let provider: ReturnType<typeof createStripeProvider>;

// The pack methods are optional on the interface; the Stripe adapter has both.
function createPack(input: PackCheckoutInput) {
  if (!provider.createPackCheckout) throw new Error('the Stripe adapter has no createPackCheckout');
  return provider.createPackCheckout(input);
}
function fetchPayment(paymentRef: string) {
  if (!provider.fetchPayment) throw new Error('the Stripe adapter has no fetchPayment');
  return provider.fetchPayment(paymentRef);
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.constructed.length = 0;
  provider = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: 'whsec_x' });
  calls.pricesList.mockResolvedValue({ data: [{ id: 'price_1' }] });
  calls.customersRetrieve.mockResolvedValue({ id: 'cus_old' });
  calls.customersCreate.mockResolvedValue({ id: 'cus_new' });
  calls.sessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.test/pack' });
  calls.sessionsList.mockResolvedValue({ data: [] });
  calls.paymentIntentsRetrieve.mockResolvedValue(intent());
  calls.invoicePaymentsList.mockResolvedValue({ data: [] });
  calls.invoicesRetrieve.mockResolvedValue(invoice());
  calls.disputesList.mockResolvedValue({ data: [] });
  calls.refundsList.mockResolvedValue({ data: [] });
});

describe('capabilities', () => {
  it('calculates tax, sells one-off checkouts, and reports refunds as events', () => {
    expect(provider.capabilities).toEqual({
      tax: 'calculates',
      oneOffCheckout: true,
      refundEvents: true,
      chargeWithoutCustomer: true,
    });
  });
});

describe('stripePackSessionParams', () => {
  it('is a payment-mode session with the org and the purchase on the session, the payment and the invoice', () => {
    expect(stripePackSessionParams(packInput(), 'price_1', 'cus_old')).toEqual(BASE_PARAMS);
  });

  it('names the purchase under the exported metadata key', () => {
    expect(STRIPE_PURCHASE_METADATA_KEY).toBe('sunrise_purchase_id');
  });

  it('asks Stripe to keep the card for later only when saving is asked for', () => {
    const saving = stripePackSessionParams(
      packInput({ savePaymentMethod: true }),
      'price_1',
      'cus_old'
    );
    expect(saving).toEqual({
      ...BASE_PARAMS,
      payment_intent_data: { metadata: METADATA, setup_future_usage: 'off_session' },
    });

    const notSaving = stripePackSessionParams(packInput(), 'price_1', 'cus_old');
    expect(notSaving.payment_intent_data).not.toHaveProperty('setup_future_usage');
  });

  it('adds the four tax keys for a full instruction', () => {
    expect(stripePackSessionParams(packInput({ tax: FULL_TAX }), 'price_1', 'cus_old')).toEqual({
      ...BASE_PARAMS,
      automatic_tax: { enabled: true },
      tax_id_collection: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
    });
  });

  it('adds no tax key with no instruction or with all three false', () => {
    const none = stripePackSessionParams(packInput(), 'price_1', 'cus_old');
    const allFalse = stripePackSessionParams(
      packInput({ tax: { calculate: false, collectTaxId: false, collectBillingAddress: false } }),
      'price_1',
      'cus_old'
    );
    for (const params of [none, allFalse]) {
      expect(Object.keys(params).sort()).toEqual(Object.keys(BASE_PARAMS).sort());
    }
  });

  it('with calculation off and collection on, leaves automatic_tax out', () => {
    const params = stripePackSessionParams(
      packInput({ tax: { calculate: false, collectTaxId: true, collectBillingAddress: true } }),
      'price_1',
      'cus_old'
    );
    expect(params).toEqual({
      ...BASE_PARAMS,
      tax_id_collection: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
    });
    expect(params).not.toHaveProperty('automatic_tax');
  });
});

describe('createPackCheckout', () => {
  // The page's expiry is checked against now: pinned so PAGE_EXPIRES is the earliest.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pushes a page expiry under 31 minutes away to 31 minutes, Stripe’s minimum and a margin (review round 3)', async () => {
    await createPack(packInput({ expiresAt: new Date('2026-12-07T12:10:00Z') }));
    expect(calls.sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ expires_at: PAGE_EXPIRES_UNIX })
    );
  });

  it('keeps a later page expiry as given', async () => {
    const later = new Date('2026-12-07T12:45:00Z');
    await createPack(packInput({ expiresAt: later }));
    expect(calls.sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ expires_at: Math.floor(later.getTime() / 1000) })
    );
  });

  it('looks the price up by key, active only, and sends the session params with the price id', async () => {
    const result = await createPack(packInput({ tax: FULL_TAX }));

    expect(calls.pricesList).toHaveBeenCalledWith({
      lookup_keys: ['pack_100'],
      active: true,
      limit: 1,
    });
    expect(calls.sessionsCreate).toHaveBeenCalledTimes(1);
    expect(calls.sessionsCreate).toHaveBeenCalledWith({
      ...BASE_PARAMS,
      automatic_tax: { enabled: true },
      tax_id_collection: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
    });
    expect(result).toEqual({ url: 'https://checkout.stripe.test/pack', customerRef: 'cus_old' });
  });

  it('sends the saved-card instruction through to the session', async () => {
    await createPack(packInput({ savePaymentMethod: true }));
    expect(calls.sessionsCreate).toHaveBeenCalledWith({
      ...BASE_PARAMS,
      payment_intent_data: { metadata: METADATA, setup_future_usage: 'off_session' },
    });
  });

  it('creates a customer with the org in its metadata when none is stored', async () => {
    const result = await createPack(packInput({ customerRef: null }));

    expect(calls.customersRetrieve).not.toHaveBeenCalled();
    expect(calls.customersCreate).toHaveBeenCalledWith({
      name: 'Acme',
      metadata: { sunrise_org_id: 'org_a' },
    });
    expect(calls.sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer: 'cus_new' })
    );
    expect(result.customerRef).toBe('cus_new');
  });

  it('replaces a stored customer that Stripe reports deleted', async () => {
    calls.customersRetrieve.mockResolvedValue({ id: 'cus_old', deleted: true });

    const result = await createPack(packInput());

    expect(calls.customersCreate).toHaveBeenCalledTimes(1);
    expect(result.customerRef).toBe('cus_new');
  });

  it('reuses a stored customer Stripe still has', async () => {
    await createPack(packInput());
    expect(calls.customersCreate).not.toHaveBeenCalled();
  });

  it('leaves the customer’s other open checkouts alone', async () => {
    await createPack(packInput());
    expect(calls.sessionsList).not.toHaveBeenCalled();
    expect(calls.sessionsExpire).not.toHaveBeenCalled();
  });

  it('says the price is missing, creating nothing, when no active price has the key', async () => {
    calls.pricesList.mockResolvedValue({ data: [] });
    await expect(createPack(packInput())).rejects.toBeInstanceOf(BillingPriceMissingError);
    expect(calls.customersCreate).not.toHaveBeenCalled();
    expect(calls.sessionsCreate).not.toHaveBeenCalled();
  });

  it('refuses a session with no URL', async () => {
    calls.sessionsCreate.mockResolvedValue({ url: null });
    await expect(createPack(packInput())).rejects.toThrow(/no URL/);
  });
});

describe('fetchPayment', () => {
  it('retrieves the intent with its latest charge expanded, and maps what it finds', async () => {
    calls.paymentIntentsRetrieve.mockResolvedValue(
      intent({ metadata: METADATA, latest_charge: charge(0) })
    );

    const payment = await fetchPayment('pi_1');

    expect(calls.paymentIntentsRetrieve).toHaveBeenCalledWith('pi_1', {
      expand: ['latest_charge'],
    });
    expect(payment).toMatchObject({
      ref: 'pi_1',
      orgId: 'org_a',
      purchaseId: 'pay_1',
      status: 'paid',
      currency: 'gbp',
    });
  });

  it('reads a payment Stripe does not have as null, and passes other errors on', async () => {
    calls.paymentIntentsRetrieve.mockRejectedValueOnce(
      new sdk.StripeInvalidRequestError('resource_missing')
    );
    expect(await fetchPayment('pi_gone')).toBeNull();
    expect(calls.sessionsList).not.toHaveBeenCalled();

    calls.paymentIntentsRetrieve.mockRejectedValueOnce(
      new sdk.StripeInvalidRequestError('parameter_invalid')
    );
    await expect(fetchPayment('pi_bad')).rejects.toThrow('parameter_invalid');

    calls.paymentIntentsRetrieve.mockRejectedValueOnce(new Error('network'));
    await expect(fetchPayment('pi_1')).rejects.toThrow('network');
  });

  it('takes the invoice from the Checkout Session when it has one', async () => {
    calls.sessionsList.mockResolvedValue({ data: [session({ invoice: 'in_1' })] });

    const payment = await fetchPayment('pi_1');

    expect(calls.sessionsList).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 1 });
    expect(calls.invoicePaymentsList).not.toHaveBeenCalled();
    expect(calls.invoicesRetrieve).toHaveBeenCalledWith('in_1');
    // Amounts come from the invoice (900 + 180 tax), not the intent's 1080.
    expect(payment).toMatchObject({ invoiceRef: 'in_1', amountMinor: 900n, taxMinor: 180n });
  });

  it('lists the invoice by the payment when the session names none', async () => {
    calls.sessionsList.mockResolvedValue({ data: [session()] });
    calls.invoicePaymentsList.mockResolvedValue({ data: [{ invoice: 'in_2' }] });
    calls.invoicesRetrieve.mockResolvedValue(invoice({ id: 'in_2' }));

    const payment = await fetchPayment('pi_1');

    expect(calls.invoicePaymentsList).toHaveBeenCalledWith({
      payment: { type: 'payment_intent', payment_intent: 'pi_1' },
      limit: 1,
    });
    expect(calls.invoicesRetrieve).toHaveBeenCalledWith('in_2');
    expect(payment?.invoiceRef).toBe('in_2');
  });

  it('lists the invoice by the payment when there is no session at all', async () => {
    calls.invoicePaymentsList.mockResolvedValue({ data: [{ invoice: { id: 'in_3' } }] });
    calls.invoicesRetrieve.mockResolvedValue(invoice({ id: 'in_3' }));

    const payment = await fetchPayment('pi_1');

    expect(calls.invoicesRetrieve).toHaveBeenCalledWith('in_3');
    expect(payment?.invoiceRef).toBe('in_3');
  });

  it('has no invoice, and retrieves none, when neither the session nor the payment lists one', async () => {
    const payment = await fetchPayment('pi_1');

    expect(calls.invoicesRetrieve).not.toHaveBeenCalled();
    expect(payment).toMatchObject({ invoiceRef: null, amountMinor: 1080n, taxMinor: 0n });
  });

  it('lists the payment’s disputes by its intent and reads them into the payment', async () => {
    calls.disputesList.mockResolvedValue({ data: [{ status: 'needs_response' }] });

    const payment = await fetchPayment('pi_1');

    expect(calls.disputesList).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 10 });
    expect(payment?.dispute).toBe('open');
  });

  it('lists the payment’s refunds by its intent and tells a failed one from one that stands (t-1232)', async () => {
    calls.sessionsList.mockResolvedValue({ data: [session({ invoice: 'in_1' })] });
    // 1,080 paid with 180 tax: 540 succeeded, 270 failed, 108 cancelled.
    calls.paymentIntentsRetrieve.mockResolvedValue(intent({ latest_charge: charge(540) }));
    calls.refundsList.mockResolvedValue({
      data: [
        {
          id: 're_1',
          amount: 540,
          status: 'succeeded',
          reason: 'requested_by_customer',
          metadata: { sunrise_note: 'goodwill' },
        },
        { id: 're_2', amount: 270, status: 'failed', reason: null, metadata: {} },
        { id: 're_3', amount: 108, status: 'canceled', reason: '', metadata: { sunrise_note: '' } },
      ],
    });

    const payment = await fetchPayment('pi_1');

    expect(calls.refundsList).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 100 });
    expect(payment?.refundedMinor).toBe(450n);
    // Each refund one by one, before tax, with its reason and the note a refund button left (t-1239).
    expect(payment?.refunds).toEqual([
      {
        ref: 're_1',
        amountMinor: 450n,
        status: 'standing',
        reason: 'requested_by_customer',
        note: 'goodwill',
      },
      { ref: 're_2', amountMinor: 225n, status: 'failed', reason: null, note: null },
      { ref: 're_3', amountMinor: 90n, status: 'failed', reason: null, note: null },
    ]);
  });

  it('lists no single refunds when Stripe names none by id, so the running total is read (t-1239)', async () => {
    calls.sessionsList.mockResolvedValue({ data: [session({ invoice: 'in_1' })] });
    calls.paymentIntentsRetrieve.mockResolvedValue(intent({ latest_charge: charge(540) }));
    calls.refundsList.mockResolvedValue({ data: [{ amount: 540, status: 'succeeded' }] });

    const payment = await fetchPayment('pi_1');

    expect(payment?.refundedMinor).toBe(450n);
    expect(payment).not.toHaveProperty('refunds');
  });

  it('counts a refund before tax from the expanded charge', async () => {
    calls.sessionsList.mockResolvedValue({ data: [session({ invoice: 'in_1' })] });
    calls.paymentIntentsRetrieve.mockResolvedValue(intent({ latest_charge: charge(1080) }));

    const payment = await fetchPayment('pi_1');

    expect(payment?.refundedMinor).toBe(900n);
  });
});

describe('refundTotals (t-1232)', () => {
  it('splits refunds into those that stand and those that failed or were cancelled', () => {
    expect(
      refundTotals(
        [
          { amount: 100, status: 'succeeded' },
          { amount: 20, status: 'pending' },
          { amount: 5, status: 'requires_action' },
          { amount: 30, status: 'failed' },
          { amount: 7, status: 'canceled' },
          { amount: 1, status: null },
        ],
        999n
      )
    ).toEqual({ standing: 126n, failed: 37n });
  });

  it('falls back to the charge’s refunded amount when no refunds are listed', () => {
    expect(refundTotals([], 250n)).toEqual({ standing: 250n, failed: 0n });
  });
});

describe('toProviderPayment', () => {
  const none: Pick<Stripe.Dispute, 'status'>[] = [];

  describe('amounts', () => {
    it('reads them from the invoice: total excluding tax, and the sum of the taxes', () => {
      const payment = toProviderPayment({
        intent: intent({ amount: 5000, amount_received: 5000 }),
        session: session({ amount_total: 4000, total_details: { amount_tax: 400 } }),
        invoice: invoice({
          total_excluding_tax: 900,
          total_taxes: [{ amount: 100 }, { amount: 80 }],
        }),
        disputes: none,
      });
      expect(payment.amountMinor).toBe(900n);
      expect(payment.taxMinor).toBe(180n);
      expect(payment.invoiceRef).toBe('in_1');
    });

    it('reads no tax from an invoice with no taxes', () => {
      const payment = toProviderPayment({
        intent: intent(),
        session: null,
        invoice: invoice({ total_excluding_tax: 900, total_taxes: null }),
        disputes: none,
      });
      expect(payment).toMatchObject({ amountMinor: 900n, taxMinor: 0n });
    });

    it('falls to the session’s totals when the invoice has no total excluding tax', () => {
      const payment = toProviderPayment({
        intent: intent({ amount: 5000, amount_received: 5000 }),
        session: session({ amount_total: 1080, total_details: { amount_tax: 180 } }),
        invoice: invoice({ total_excluding_tax: null }),
        disputes: none,
      });
      expect(payment).toMatchObject({ amountMinor: 900n, taxMinor: 180n });
      // An invoice that could not be used still names the payment's invoice.
      expect(payment.invoiceRef).toBe('in_1');
    });

    it('reads the session’s totals as amount_total minus the tax in it', () => {
      const payment = toProviderPayment({
        intent: intent({ amount: 5000, amount_received: 5000 }),
        session: session({ amount_total: 1080, total_details: { amount_tax: 180 } }),
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ amountMinor: 900n, taxMinor: 180n, invoiceRef: null });
    });

    it('reads a session with no tax details as untaxed', () => {
      const payment = toProviderPayment({
        intent: intent(),
        session: session({ amount_total: 900, total_details: null }),
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ amountMinor: 900n, taxMinor: 0n });
    });

    it('falls to the intent’s received amount, untaxed, when no session total is known', () => {
      const payment = toProviderPayment({
        intent: intent({ amount: 5000, amount_received: 1200 }),
        session: session({ amount_total: null }),
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ amountMinor: 1200n, taxMinor: 0n });
    });

    it('uses the intent’s amount when nothing has been received yet', () => {
      const payment = toProviderPayment({
        intent: intent({ status: 'processing', amount: 5000, amount_received: 0 }),
        session: null,
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ amountMinor: 5000n, taxMinor: 0n });
    });
  });

  describe('refundedMinor', () => {
    it('is the latest charge’s refund counted before tax', () => {
      const payment = toProviderPayment({
        intent: intent({ latest_charge: charge(540) }),
        session: null,
        invoice: invoice(),
        disputes: none,
      });
      // 540 of 1080 gross is half of the 900 before tax.
      expect(payment.refundedMinor).toBe(450n);
    });

    it('is 0 when the latest charge is only an id, not expanded', () => {
      const payment = toProviderPayment({
        intent: intent({ latest_charge: 'ch_1' }),
        session: null,
        invoice: invoice(),
        disputes: none,
      });
      expect(payment.refundedMinor).toBe(0n);
    });

    it('is 0 when there is no charge yet', () => {
      const payment = toProviderPayment({
        intent: intent({ latest_charge: null }),
        session: null,
        invoice: null,
        disputes: none,
      });
      expect(payment.refundedMinor).toBe(0n);
    });
  });

  describe('status', () => {
    it.each([
      ['succeeded', {}, null, 'paid'],
      ['canceled', {}, null, 'failed'],
      [
        'requires_payment_method',
        { last_payment_error: { code: 'card_declined' } },
        null,
        'failed',
      ],
      ['requires_payment_method', { last_payment_error: null }, null, 'pending'],
      ['processing', {}, null, 'pending'],
      ['requires_action', {}, null, 'pending'],
      ['processing', {}, { status: 'expired' }, 'failed'],
      ['requires_payment_method', {}, { status: 'expired' }, 'failed'],
      ['processing', {}, { status: 'open' }, 'pending'],
      // A declined card on a page still open: the customer can try another (review round 1).
      [
        'requires_payment_method',
        { last_payment_error: { code: 'card_declined' } },
        { status: 'open' },
        'pending',
      ],
      // An async payment that failed after the page completed.
      [
        'requires_payment_method',
        { last_payment_error: { code: 'card_declined' } },
        { status: 'complete' },
        'failed',
      ],
    ])('reads intent %s %j with session %j as %s', (status, extra, sessionOverrides, expected) => {
      const payment = toProviderPayment({
        intent: intent({ status, ...extra }),
        session: sessionOverrides === null ? null : session(sessionOverrides),
        invoice: null,
        disputes: none,
      });
      expect(payment.status).toBe(expected);
    });

    it('reads a succeeded intent as paid even if its session is marked expired', () => {
      const payment = toProviderPayment({
        intent: intent({ status: 'succeeded' }),
        session: session({ status: 'expired' }),
        invoice: null,
        disputes: none,
      });
      expect(payment.status).toBe('paid');
    });
  });

  describe('dispute', () => {
    it.each([
      [[], 'none'],
      [['needs_response'], 'open'],
      [['under_review'], 'open'],
      [['warning_needs_response'], 'open'],
      [['warning_under_review'], 'open'],
      [['won'], 'won'],
      [['warning_closed'], 'won'],
      [['prevented'], 'won'],
      [['won', 'prevented'], 'won'],
      [['won', 'needs_response'], 'open'],
      [['lost'], 'lost'],
      [['needs_response', 'lost', 'won'], 'lost'],
    ])('reads statuses %j as %s', (statuses, expected) => {
      const payment = toProviderPayment({
        intent: intent(),
        session: null,
        invoice: null,
        disputes: statuses.map((status) => ({ status })),
      });
      expect(payment.dispute).toBe(expected);
    });
  });

  describe('identity', () => {
    it('reads the metadata from the intent first', () => {
      const payment = toProviderPayment({
        intent: intent({ metadata: { sunrise_org_id: 'org_i', sunrise_purchase_id: 'pay_i' } }),
        session: session({ metadata: { sunrise_org_id: 'org_s', sunrise_purchase_id: 'pay_s' } }),
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ orgId: 'org_i', purchaseId: 'pay_i' });
    });

    it('falls to the session’s metadata for what the intent lacks, key by key', () => {
      const payment = toProviderPayment({
        intent: intent({ metadata: { sunrise_org_id: 'org_i' } }),
        session: session({ metadata: { sunrise_org_id: 'org_s', sunrise_purchase_id: 'pay_s' } }),
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ orgId: 'org_i', purchaseId: 'pay_s' });
    });

    it('skips an empty value, and is null when neither names it', () => {
      const payment = toProviderPayment({
        intent: intent({ metadata: { sunrise_org_id: '' } }),
        session: null,
        invoice: null,
        disputes: none,
      });
      expect(payment).toMatchObject({ orgId: null, purchaseId: null });
    });

    it('lower-cases the currency', () => {
      const payment = toProviderPayment({
        intent: intent({ currency: 'EUR' }),
        session: null,
        invoice: null,
        disputes: none,
      });
      expect(payment.currency).toBe('eur');
    });

    it('takes the customer from the intent, else the session, else none', () => {
      const parts = { invoice: null, disputes: none };
      expect(
        toProviderPayment({
          ...parts,
          intent: intent({ customer: { id: 'cus_i' } }),
          session: session({ customer: 'cus_s' }),
        }).customerRef
      ).toBe('cus_i');
      expect(
        toProviderPayment({
          ...parts,
          intent: intent({ customer: null }),
          session: session({ customer: 'cus_s' }),
        }).customerRef
      ).toBe('cus_s');
      expect(
        toProviderPayment({ ...parts, intent: intent({ customer: null }), session: null })
          .customerRef
      ).toBe('');
    });

    it('names the intent as the payment’s reference', () => {
      const payment = toProviderPayment({
        intent: intent({ id: 'pi_xyz' }),
        session: null,
        invoice: null,
        disputes: none,
      });
      expect(payment.ref).toBe('pi_xyz');
    });
  });
});

describe('refundedBeforeTax', () => {
  it('is 0 when nothing is refunded', () => {
    expect(refundedBeforeTax(0n, 900n, 180n)).toBe(0n);
  });

  it('is 0 for a negative refund', () => {
    expect(refundedBeforeTax(-5n, 900n, 180n)).toBe(0n);
  });

  it('is exactly the amount for the £9.00 pack with £1.80 tax refunded in full (1080)', () => {
    expect(refundedBeforeTax(1080n, 900n, 180n)).toBe(900n);
  });

  it('is the pre-tax share of a partial refund', () => {
    // 540 of 1080 gross: exactly half of 900.
    expect(refundedBeforeTax(540n, 900n, 180n)).toBe(450n);
  });

  it('rounds half up at exactly .5', () => {
    // 1 × 1 ÷ 2 = 0.5 -> 1.   3 × 900 ÷ 1080 = 2.5 -> 3.
    expect(refundedBeforeTax(1n, 1n, 1n)).toBe(1n);
    expect(refundedBeforeTax(3n, 900n, 180n)).toBe(3n);
  });

  it('rounds down just below .5 and up just above it', () => {
    // 1 × 1 ÷ 3 = 0.333 -> 0.   2 × 1 ÷ 3 = 0.667 -> 1.   1 × 900 ÷ 1080 = 0.83 -> 1.
    expect(refundedBeforeTax(1n, 1n, 2n)).toBe(0n);
    expect(refundedBeforeTax(2n, 1n, 2n)).toBe(1n);
    expect(refundedBeforeTax(1n, 900n, 180n)).toBe(1n);
    // 1079 × 900 ÷ 1080 = 899.17 -> 899.
    expect(refundedBeforeTax(1079n, 900n, 180n)).toBe(899n);
  });

  it('is the whole amount when the gross is refunded with no tax', () => {
    expect(refundedBeforeTax(900n, 900n, 0n)).toBe(900n);
  });

  it('never exceeds the amount when more than the gross is refunded', () => {
    expect(refundedBeforeTax(5000n, 900n, 180n)).toBe(900n);
  });

  it('is 0 when there is no gross to refund from', () => {
    expect(refundedBeforeTax(100n, 0n, 0n)).toBe(0n);
  });
});

describe('toBillingEvent: a pack’s payment', () => {
  const changed = (customerRef: string | null, paymentRef: string, providerType: string) => ({
    id: 'evt_1',
    kind: 'payment_changed',
    providerType,
    customerRef,
    subscriptionRef: null,
    paymentRef,
  });
  const ignored = (providerType: string) => ({
    id: 'evt_1',
    kind: 'ignored',
    providerType,
    customerRef: null,
    subscriptionRef: null,
  });

  it('maps a payment-mode checkout.session.completed to the payment it made', () => {
    expect(
      toBillingEvent(
        event('checkout.session.completed', {
          id: 'cs_1',
          mode: 'payment',
          customer: 'cus_1',
          payment_intent: 'pi_1',
        })
      )
    ).toEqual(changed('cus_1', 'pi_1', 'checkout.session.completed'));
  });

  it('reads an expanded payment intent and customer by their ids', () => {
    expect(
      toBillingEvent(
        event('checkout.session.completed', {
          mode: 'payment',
          customer: { id: 'cus_1' },
          payment_intent: { id: 'pi_1' },
        })
      )
    ).toEqual(changed('cus_1', 'pi_1', 'checkout.session.completed'));
  });

  it('ignores a payment-mode checkout with no payment intent', () => {
    expect(
      toBillingEvent(
        event('checkout.session.completed', {
          mode: 'payment',
          customer: 'cus_1',
          payment_intent: null,
        })
      )
    ).toEqual(ignored('checkout.session.completed'));
  });

  it('still maps a subscription-mode checkout.session.completed as before', () => {
    expect(
      toBillingEvent(
        event('checkout.session.completed', {
          mode: 'subscription',
          customer: 'cus_1',
          subscription: 'sub_1',
          payment_intent: 'pi_ignored',
        })
      )
    ).toEqual({
      id: 'evt_1',
      kind: 'checkout_completed',
      providerType: 'checkout.session.completed',
      customerRef: 'cus_1',
      subscriptionRef: 'sub_1',
    });
  });

  it.each(['checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed'])(
    'maps %s in payment mode to the payment',
    (type) => {
      expect(
        toBillingEvent(event(type, { mode: 'payment', customer: 'cus_1', payment_intent: 'pi_1' }))
      ).toEqual(changed('cus_1', 'pi_1', type));
    }
  );

  it.each(['checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed'])(
    'ignores %s in subscription mode',
    (type) => {
      expect(
        toBillingEvent(
          event(type, {
            mode: 'subscription',
            customer: 'cus_1',
            subscription: 'sub_1',
            payment_intent: 'pi_1',
          })
        )
      ).toEqual(ignored(type));
    }
  );

  it.each(['checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed'])(
    'ignores %s in payment mode with no payment intent',
    (type) => {
      expect(
        toBillingEvent(event(type, { mode: 'payment', customer: 'cus_1', payment_intent: null }))
      ).toEqual(ignored(type));
    }
  );

  it.each(['payment_intent.succeeded', 'payment_intent.payment_failed'])(
    'maps %s to the intent itself',
    (type) => {
      expect(toBillingEvent(event(type, { id: 'pi_9', customer: 'cus_1' }))).toEqual(
        changed('cus_1', 'pi_9', type)
      );
    }
  );

  it('maps a payment_intent event with no customer to a payment with no customer', () => {
    expect(
      toBillingEvent(event('payment_intent.succeeded', { id: 'pi_9', customer: null }))
    ).toEqual(changed(null, 'pi_9', 'payment_intent.succeeded'));
  });

  it('maps charge.refunded to the charge’s payment intent', () => {
    expect(
      toBillingEvent(
        event('charge.refunded', { id: 'ch_1', customer: 'cus_1', payment_intent: 'pi_1' })
      )
    ).toEqual(changed('cus_1', 'pi_1', 'charge.refunded'));
  });

  it('ignores a charge.refunded for a charge with no payment intent', () => {
    expect(
      toBillingEvent(
        event('charge.refunded', { id: 'ch_1', customer: 'cus_1', payment_intent: null })
      )
    ).toEqual(ignored('charge.refunded'));
  });

  it.each(['charge.refund.updated', 'refund.failed'])(
    'maps %s to the refunded payment, naming no customer (t-1232)',
    (type) => {
      expect(
        toBillingEvent(
          event(type, { id: 're_1', object: 'refund', status: 'failed', payment_intent: 'pi_1' })
        )
      ).toEqual(changed(null, 'pi_1', type));
    }
  );

  it.each(['charge.refund.updated', 'refund.failed'])(
    'ignores %s for a refund with no payment intent',
    (type) => {
      expect(toBillingEvent(event(type, { id: 're_1', payment_intent: null }))).toEqual(
        ignored(type)
      );
    }
  );

  it('subscribes to the refund-failure events (t-1232)', () => {
    expect(STRIPE_WEBHOOK_EVENTS).toEqual(
      expect.arrayContaining(['charge.refunded', 'charge.refund.updated', 'refund.failed'])
    );
  });

  it.each(['charge.dispute.created', 'charge.dispute.closed'])(
    'maps %s to the disputed payment, naming no customer',
    (type) => {
      expect(
        toBillingEvent(event(type, { id: 'dp_1', payment_intent: 'pi_1', customer: 'cus_ignored' }))
      ).toEqual(changed(null, 'pi_1', type));
    }
  );

  it.each(['charge.dispute.created', 'charge.dispute.closed'])(
    'ignores %s with no payment intent',
    (type) => {
      expect(toBillingEvent(event(type, { id: 'dp_1', payment_intent: null }))).toEqual(
        ignored(type)
      );
    }
  );

  it('still ignores an event type it does not act on', () => {
    expect(toBillingEvent(event('charge.succeeded', { id: 'ch_1' }))).toEqual(
      ignored('charge.succeeded')
    );
  });
});
