/**
 * Unit Tests: the Stripe adapter's automatic top-up charge (§144 t-1218)
 *
 * The `stripe` SDK is replaced by a recorder. These pin what `chargeForPack`
 * asks Stripe for (an invoice, one pack line, finalised and paid off-session
 * with the saved card, every step under an idempotency key from the
 * purchase), how each Stripe outcome maps to the neutral answer, and the
 * invoice metadata `toProviderPayment` reads.
 *
 * @see lib/billing/providers/stripe.ts
 * @see .context/billing/prepaid-balances.md "Stripe's mapping"
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';

const sdk = vi.hoisted(() => {
  class StripeError extends Error {
    code?: string;
    decline_code?: string;
    payment_intent?: { id: string };
    constructor(init: { code?: string; decline_code?: string; payment_intent?: { id: string } }) {
      super(init.code ?? 'stripe error');
      this.code = init.code;
      this.decline_code = init.decline_code;
      this.payment_intent = init.payment_intent;
    }
  }
  class StripeCardError extends StripeError {}
  class StripeInvalidRequestError extends StripeError {}
  class StripeAPIError extends StripeError {}
  class StripeSignatureVerificationError extends Error {}
  const calls = {
    pricesList: vi.fn(),
    listPaymentMethods: vi.fn(),
    invoicesCreate: vi.fn(),
    finalizeInvoice: vi.fn(),
    invoicesPay: vi.fn(),
    voidInvoice: vi.fn(),
    invoiceItemsCreate: vi.fn(),
    invoicePaymentsList: vi.fn(),
  };
  return {
    calls,
    StripeError,
    StripeCardError,
    StripeInvalidRequestError,
    StripeAPIError,
    StripeSignatureVerificationError,
  };
});

vi.mock('stripe', () => {
  class Stripe {
    static errors = {
      StripeError: sdk.StripeError,
      StripeCardError: sdk.StripeCardError,
      StripeInvalidRequestError: sdk.StripeInvalidRequestError,
      StripeSignatureVerificationError: sdk.StripeSignatureVerificationError,
    };
    prices = { list: sdk.calls.pricesList };
    customers = { listPaymentMethods: sdk.calls.listPaymentMethods };
    invoices = {
      create: sdk.calls.invoicesCreate,
      finalizeInvoice: sdk.calls.finalizeInvoice,
      pay: sdk.calls.invoicesPay,
      voidInvoice: sdk.calls.voidInvoice,
    };
    invoiceItems = { create: sdk.calls.invoiceItemsCreate };
    invoicePayments = { list: sdk.calls.invoicePaymentsList };
  }
  return { default: Stripe };
});

import {
  BillingPriceMissingError,
  type ChargeForPackAnswer,
  type ChargeForPackInput,
} from '@/lib/billing/provider';
import {
  createStripeProvider,
  stripeTopUpIdempotencyKey,
  stripeTopUpInvoiceParams,
  toProviderPayment,
} from '@/lib/billing/providers/stripe';

const calls = sdk.calls;

function input(overrides: Partial<ChargeForPackInput> = {}): ChargeForPackInput {
  return {
    orgId: 'org_a',
    customerRef: 'cus_1',
    subscriptionRef: null,
    purchaseId: 'pay_1',
    priceLookupKey: 'pack_100',
    currency: 'gbp',
    ...overrides,
  };
}

let provider: ReturnType<typeof createStripeProvider>;

function charge(overrides: Partial<ChargeForPackInput> = {}): Promise<ChargeForPackAnswer> {
  if (!provider.chargeForPack) throw new Error('the Stripe adapter has no chargeForPack');
  return provider.chargeForPack(input(overrides));
}

const key = (step: 'invoice' | 'item' | 'finalize' | 'pay') => ({
  idempotencyKey: `sunrise-top-up:pay_1:${step}`,
});

beforeEach(() => {
  vi.resetAllMocks();
  provider = createStripeProvider({ secretKey: 'sk_test_x', webhookSecret: 'whsec_x' });
  calls.pricesList.mockResolvedValue({ data: [{ id: 'price_1' }] });
  calls.listPaymentMethods.mockResolvedValue({ data: [{ id: 'pm_1' }] });
  calls.invoicesCreate.mockResolvedValue({ id: 'in_1' });
  calls.invoiceItemsCreate.mockResolvedValue({ id: 'ii_1' });
  calls.finalizeInvoice.mockResolvedValue({
    id: 'in_1',
    hosted_invoice_url: 'https://pay.test/in_1',
  });
  calls.invoicesPay.mockResolvedValue({ id: 'in_1', status: 'paid' });
  calls.voidInvoice.mockResolvedValue({ id: 'in_1', status: 'void' });
  calls.invoicePaymentsList.mockResolvedValue({
    data: [{ payment: { payment_intent: 'pi_1' } }],
  });
});

describe('chargeForPack: what Stripe is asked', () => {
  it('creates the invoice with exactly the top-up parameters and an idempotency key', async () => {
    await charge();

    expect(calls.invoicesCreate).toHaveBeenCalledTimes(1);
    expect(calls.invoicesCreate).toHaveBeenCalledWith(
      {
        customer: 'cus_1',
        currency: 'gbp',
        collection_method: 'charge_automatically',
        auto_advance: false,
        pending_invoice_items_behavior: 'exclude',
        metadata: { sunrise_org_id: 'org_a', sunrise_purchase_id: 'pay_1' },
      },
      key('invoice')
    );
  });

  it('adds the pack as one invoice item priced by the looked-up price', async () => {
    await charge();

    expect(calls.pricesList).toHaveBeenCalledWith({
      lookup_keys: ['pack_100'],
      active: true,
      limit: 1,
    });
    expect(calls.invoiceItemsCreate).toHaveBeenCalledWith(
      {
        customer: 'cus_1',
        invoice: 'in_1',
        pricing: { price: 'price_1' },
        metadata: { sunrise_purchase_id: 'pay_1' },
      },
      key('item')
    );
  });

  it('finalises without letting Stripe advance it, then pays off-session with the saved card', async () => {
    await charge();

    expect(calls.listPaymentMethods).toHaveBeenCalledWith('cus_1', { type: 'card', limit: 1 });
    expect(calls.finalizeInvoice).toHaveBeenCalledWith(
      'in_1',
      { auto_advance: false },
      key('finalize')
    );
    expect(calls.invoicesPay).toHaveBeenCalledWith(
      'in_1',
      { off_session: true, payment_method: 'pm_1' },
      key('pay')
    );
    expect(calls.invoicePaymentsList).toHaveBeenCalledWith({ invoice: 'in_1', limit: 1 });
  });

  it('turns automatic tax on only when the instruction calculates it', async () => {
    const taxed = stripeTopUpInvoiceParams(
      input({ tax: { calculate: true, collectTaxId: false, collectBillingAddress: false } })
    );
    const notCalculated = stripeTopUpInvoiceParams(
      input({ tax: { calculate: false, collectTaxId: true, collectBillingAddress: true } })
    );
    const none = stripeTopUpInvoiceParams(input());

    expect(taxed.automatic_tax).toEqual({ enabled: true });
    expect(notCalculated).not.toHaveProperty('automatic_tax');
    expect(none).not.toHaveProperty('automatic_tax');
  });

  it('sends automatic tax on the created invoice when the charge calculates tax', async () => {
    await charge({ tax: { calculate: true, collectTaxId: false, collectBillingAddress: false } });

    expect(calls.invoicesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ automatic_tax: { enabled: true } }),
      key('invoice')
    );
  });

  it('builds a key per step from the purchase', () => {
    expect(stripeTopUpIdempotencyKey('pay_9', 'invoice')).toBe('sunrise-top-up:pay_9:invoice');
    expect(stripeTopUpIdempotencyKey('pay_9', 'item')).toBe('sunrise-top-up:pay_9:item');
    expect(stripeTopUpIdempotencyKey('pay_9', 'finalize')).toBe('sunrise-top-up:pay_9:finalize');
    expect(stripeTopUpIdempotencyKey('pay_9', 'pay')).toBe('sunrise-top-up:pay_9:pay');
  });

  it('sends the same keys when asked again for the same purchase, and others for another', async () => {
    await charge();
    await charge();
    await charge({ purchaseId: 'pay_2' });

    const optionsOf = (mock: ReturnType<typeof vi.fn>) =>
      mock.mock.calls.map((c) => (c[c.length - 1] as { idempotencyKey: string }).idempotencyKey);
    for (const mock of [
      calls.invoicesCreate,
      calls.invoiceItemsCreate,
      calls.finalizeInvoice,
      calls.invoicesPay,
    ]) {
      const keys = optionsOf(mock);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[2]).not.toBe(keys[0]);
      expect(keys[2]).toContain('pay_2');
    }
  });
});

describe('chargeForPack: the answers', () => {
  it('answers paid with the payment intent that paid the invoice', async () => {
    await expect(charge()).resolves.toEqual({ status: 'paid', paymentRef: 'pi_1' });
  });

  it('answers pending when the invoice is not yet paid', async () => {
    calls.invoicesPay.mockResolvedValue({ id: 'in_1', status: 'open' });

    await expect(charge()).resolves.toEqual({ status: 'pending', paymentRef: 'pi_1' });
  });

  it('throws when the invoice has no payment to name after paying', async () => {
    calls.invoicePaymentsList.mockResolvedValue({ data: [] });

    await expect(charge()).rejects.toThrow('has no payment');
  });

  it('answers no_payment_method, creating no invoice, when the customer has no card', async () => {
    calls.listPaymentMethods.mockResolvedValue({ data: [] });

    await expect(charge()).resolves.toEqual({ status: 'no_payment_method' });
    expect(calls.invoicesCreate).not.toHaveBeenCalled();
    expect(calls.invoicesPay).not.toHaveBeenCalled();
  });

  it('answers no_payment_method when Stripe no longer has the customer', async () => {
    calls.listPaymentMethods.mockRejectedValue(
      new sdk.StripeInvalidRequestError({ code: 'resource_missing' })
    );

    await expect(charge()).resolves.toEqual({ status: 'no_payment_method' });
    expect(calls.invoicesCreate).not.toHaveBeenCalled();
  });

  it('rethrows another failure to list the cards', async () => {
    calls.listPaymentMethods.mockRejectedValue(new sdk.StripeAPIError({ code: 'boom' }));

    await expect(charge()).rejects.toBeInstanceOf(sdk.StripeAPIError);
    expect(calls.invoicesCreate).not.toHaveBeenCalled();
  });

  it('throws BillingPriceMissingError, creating nothing, when the price is missing', async () => {
    calls.pricesList.mockResolvedValue({ data: [] });

    await expect(charge()).rejects.toBeInstanceOf(BillingPriceMissingError);
    expect(calls.invoicesCreate).not.toHaveBeenCalled();
  });

  it('answers needs_customer with the invoice page when the bank wants the cardholder', async () => {
    calls.invoicesPay.mockRejectedValue(
      new sdk.StripeCardError({
        code: 'authentication_required',
        payment_intent: { id: 'pi_auth' },
      })
    );

    await expect(charge()).resolves.toEqual({
      status: 'needs_customer',
      paymentRef: 'pi_auth',
      actionUrl: 'https://pay.test/in_1',
    });
    expect(calls.voidInvoice).not.toHaveBeenCalled();
  });

  it('answers needs_customer for an invoice payment that requires action', async () => {
    calls.invoicesPay.mockRejectedValue(
      new sdk.StripeInvalidRequestError({
        code: 'invoice_payment_intent_requires_action',
        payment_intent: { id: 'pi_action' },
      })
    );

    await expect(charge()).resolves.toEqual({
      status: 'needs_customer',
      paymentRef: 'pi_action',
      actionUrl: 'https://pay.test/in_1',
    });
    expect(calls.voidInvoice).not.toHaveBeenCalled();
  });

  it('answers declined with the decline code, and voids the invoice', async () => {
    calls.invoicesPay.mockRejectedValue(
      new sdk.StripeCardError({
        code: 'card_declined',
        decline_code: 'insufficient_funds',
        payment_intent: { id: 'pi_dec' },
      })
    );

    await expect(charge()).resolves.toEqual({
      status: 'declined',
      paymentRef: 'pi_dec',
      reason: 'insufficient_funds',
    });
    expect(calls.voidInvoice).toHaveBeenCalledWith('in_1');
  });

  it('falls back to the error code as the reason when Stripe gives no decline code', async () => {
    calls.invoicesPay.mockRejectedValue(
      new sdk.StripeCardError({ code: 'expired_card', payment_intent: { id: 'pi_dec' } })
    );

    await expect(charge()).resolves.toMatchObject({ status: 'declined', reason: 'expired_card' });
  });

  it('looks the payment up on the invoice when a decline names no payment intent', async () => {
    calls.invoicesPay.mockRejectedValue(
      new sdk.StripeCardError({ code: 'card_declined', decline_code: 'generic_decline' })
    );
    calls.invoicePaymentsList.mockResolvedValue({
      data: [{ payment: { payment_intent: 'pi_listed' } }],
    });

    await expect(charge()).resolves.toMatchObject({ status: 'declined', paymentRef: 'pi_listed' });
  });

  it('still answers declined when the invoice cannot be voided because it is already settled', async () => {
    calls.invoicesPay.mockRejectedValue(
      new sdk.StripeCardError({
        code: 'card_declined',
        decline_code: 'do_not_honor',
        payment_intent: { id: 'pi_dec' },
      })
    );
    calls.voidInvoice.mockRejectedValue(new sdk.StripeInvalidRequestError({ code: 'x' }));

    await expect(charge()).resolves.toMatchObject({ status: 'declined', reason: 'do_not_honor' });
  });

  it('throws, and does not call the card declined, on an error that is not a card error', async () => {
    calls.invoicesPay.mockRejectedValue(new sdk.StripeAPIError({ code: 'api_error' }));

    await expect(charge()).rejects.toBeInstanceOf(sdk.StripeAPIError);
    expect(calls.voidInvoice).not.toHaveBeenCalled();
  });

  it('throws an error that is not from Stripe at all', async () => {
    calls.invoicesPay.mockRejectedValue(new TypeError('network'));

    await expect(charge()).rejects.toThrow('network');
  });
});

describe('capabilities', () => {
  it('declares that it can charge without the customer present', () => {
    expect(provider.capabilities?.chargeWithoutCustomer).toBe(true);
  });
});

describe('toProviderPayment: a top-up carries its ids on the invoice', () => {
  const intent = {
    id: 'pi_1',
    customer: 'cus_1',
    status: 'succeeded',
    amount: 1080,
    amount_received: 1080,
    currency: 'GBP',
    latest_charge: null,
    last_payment_error: null,
    metadata: {},
  } as unknown as Stripe.PaymentIntent;

  it('reads the org and purchase from the invoice when the intent and session carry none', () => {
    const invoice = {
      id: 'in_1',
      total_excluding_tax: 900,
      total_taxes: [{ amount: 180 }],
      metadata: { sunrise_org_id: 'org_a', sunrise_purchase_id: 'pay_1' },
    } as unknown as Stripe.Invoice;

    const payment = toProviderPayment({ intent, session: null, invoice, disputes: [] });

    expect(payment.orgId).toBe('org_a');
    expect(payment.purchaseId).toBe('pay_1');
    expect(payment.invoiceRef).toBe('in_1');
  });

  it('leaves them null when none of the three carries them', () => {
    const invoice = {
      id: 'in_1',
      total_excluding_tax: 900,
      total_taxes: [],
      metadata: {},
    } as unknown as Stripe.Invoice;

    const payment = toProviderPayment({ intent, session: null, invoice, disputes: [] });

    expect(payment.orgId).toBeNull();
    expect(payment.purchaseId).toBeNull();
  });
});
