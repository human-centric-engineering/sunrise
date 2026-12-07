/**
 * Unit Tests: buying a pack (§144 t-1217)
 *
 * The real `startPackCheckout()`, `packTaxInstruction()` and the config-health
 * readers over mocked collaborators: the provider, the app's charging and tax
 * choices, the price list, the billing lock and the Prisma delegates. Pins the
 * order of refusals (nothing is created before them), the currency choice, the
 * tax instruction per mode and capability, the open-checkout rule and the
 * payment and customer rows a started checkout writes.
 *
 * @see lib/billing/balance/packs.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({
  logger: mockLogger,
}));
vi.mock('@/lib/api/server-fetch', () => ({ getPublicUrl: () => 'https://app.test/' }));
vi.mock('@/lib/billing/upgrade-url', () => ({ ORG_BILLING_PAGE_PATH: '/admin/billing' }));

const fake = vi.hoisted(
  (): { provider: unknown; oneOff: boolean; taxMode: string; charging: unknown } => ({
    provider: null,
    oneOff: true,
    taxMode: 'none',
    charging: null,
  })
);
const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/config', () => ({
  billingProvider: async () => fake.provider,
  billingProviderOneOffCheckout: () => fake.oneOff,
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: mockAiCharging,
  billingTaxMode: () => fake.taxMode,
}));
vi.mock('@/lib/billing/balance/gate', () => ({ prepaidCharging: () => fake.charging }));

const mockResolveOrgPricing = vi.hoisted(() => vi.fn());
const mockPriceBookVersionAt = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({
  resolveOrgPricing: mockResolveOrgPricing,
  priceBookVersionAt: mockPriceBookVersionAt,
}));

const mockLock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/subscriptions', () => ({ lockOrgBilling: mockLock }));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: <T>(_orgId: string, fn: () => Promise<T>) => fn(),
}));

const mockPrisma = vi.hoisted(() => {
  const client = {
    org: { findUnique: vi.fn() },
    orgBillingAccount: { findUnique: vi.fn() },
    orgBillingSubscription: { findUnique: vi.fn(), upsert: vi.fn() },
    billingPayment: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  };
  client.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn(client)
  );
  return client;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

import {
  OPEN_PACK_CHECKOUT_MS,
  PACK_PAGE_MS,
  PackCheckoutError,
  packsSellable,
  packTaxInstruction,
  providerCannotMessage,
  sellsPacks,
  spendTaxedPackThroughOwnTax,
  spendTaxUnsupportedMessage,
  startPackCheckout,
} from '@/lib/billing/balance/packs';
import { BillingPriceMissingError, type BillingProvider } from '@/lib/billing/provider';
import { BillingTaxUnsupportedError } from '@/lib/billing/tax';

const ORG = 'org_a';

interface TestProvider {
  key: string;
  capabilities?: { tax?: 'calculates' | 'own'; oneOffCheckout?: boolean };
  createPackCheckout?: ReturnType<typeof vi.fn>;
  fetchPayment?: ReturnType<typeof vi.fn>;
}

const createPackCheckout = vi.fn();
const provider: TestProvider = {
  key: 'stripe',
  capabilities: { tax: 'calculates', oneOffCheckout: true },
  createPackCheckout,
  fetchPayment: vi.fn(),
};

function pack(prices: Record<string, unknown>) {
  return { key: 'starter', label: 'Starter', priceLookupKey: 'starter_pack', prices };
}
const USD = { priceMinor: 1000n, taxInclusive: false, taxAt: 'purchase' };
const EUR = { priceMinor: 900n, taxInclusive: true, taxAt: 'purchase' };

function setPricing(prices: Record<string, unknown> = { usd: USD, eur: EUR }) {
  mockResolveOrgPricing.mockResolvedValue({
    version: { id: 'ver_1', content: { packs: [pack(prices)] } },
  });
}

function setCharging(currencies: string[]): void {
  fake.charging = { way: 'prepaid_money', currencies };
  mockAiCharging.mockReturnValue(fake.charging);
}

async function refusal(promise: Promise<unknown>): Promise<PackCheckoutError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PackCheckoutError);
  return error as PackCheckoutError;
}

function expectNothingCreated(): void {
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
  expect(createPackCheckout).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.provider = provider;
  fake.oneOff = true;
  fake.taxMode = 'none';
  provider.key = 'stripe';
  provider.capabilities = { tax: 'calculates', oneOffCheckout: true };
  provider.createPackCheckout = createPackCheckout;
  provider.fetchPayment = vi.fn();
  setCharging(['usd', 'eur']);
  setPricing();
  mockLock.mockResolvedValue(true);
  // A test may replace it; every other test gets a transaction that runs.
  mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn(mockPrisma)
  );
  mockPrisma.org.findUnique.mockResolvedValue({ name: 'Acme' });
  mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
  mockPrisma.orgBillingSubscription.findUnique.mockResolvedValue(null);
  mockPrisma.billingPayment.findFirst.mockResolvedValue(null);
  mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.billingPayment.create.mockResolvedValue({ id: 'pay_1' });
  createPackCheckout.mockResolvedValue({ url: 'https://checkout.test/p', customerRef: 'cus_new' });
});

describe('startPackCheckout refusals', () => {
  it('refuses with BILLING_OFF when there is no provider', async () => {
    fake.provider = null;
    expect((await refusal(startPackCheckout(ORG, 'starter'))).code).toBe('BILLING_OFF');
    expectNothingCreated();
  });

  it('refuses with AI_CHARGING_OFF when the app chose no way to charge', async () => {
    fake.charging = null;
    mockAiCharging.mockReturnValue(null);
    expect((await refusal(startPackCheckout(ORG, 'starter'))).code).toBe('AI_CHARGING_OFF');
    expectNothingCreated();
  });

  it('refuses with NOT_PREPAID when the app bills after the period', async () => {
    fake.charging = null;
    mockAiCharging.mockReturnValue({ way: 'postpaid', currencies: ['usd'] });
    expect((await refusal(startPackCheckout(ORG, 'starter'))).code).toBe('NOT_PREPAID');
    expectNothingCreated();
  });

  it.each([
    ['no oneOffCheckout capability', { oneOffCheckout: false }, true, true],
    ['no capabilities at all', undefined, true, true],
    ['no createPackCheckout', { oneOffCheckout: true }, false, true],
    ['no fetchPayment', { oneOffCheckout: true }, true, false],
  ])(
    'refuses with PROVIDER_CANNOT naming the provider, creating nothing: %s',
    async (_name, capabilities, hasCreate, hasFetch) => {
      provider.key = 'paddle';
      provider.capabilities = capabilities;
      if (!hasCreate) delete provider.createPackCheckout;
      if (!hasFetch) delete provider.fetchPayment;

      const error = await refusal(startPackCheckout(ORG, 'starter'));

      expect(error.code).toBe('PROVIDER_CANNOT');
      expect(error.message).toBe(providerCannotMessage('paddle'));
      expect(error.message).toContain('"paddle"');
      expectNothingCreated();
      expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
    }
  );

  it('refuses an org that does not exist', async () => {
    mockPrisma.org.findUnique.mockResolvedValue(null);
    expect((await refusal(startPackCheckout(ORG, 'starter'))).code).toBe('ORG_NOT_FOUND');
    expect(mockPrisma.org.findUnique).toHaveBeenCalledWith({
      where: { id: ORG },
      select: { name: true },
    });
    expectNothingCreated();
  });

  it('refuses with ORG_NOT_FOUND when the billing lock finds no org row', async () => {
    mockLock.mockResolvedValue(false);
    expect((await refusal(startPackCheckout(ORG, 'starter'))).code).toBe('ORG_NOT_FOUND');
    expect(mockLock).toHaveBeenCalledWith(mockPrisma, ORG);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(createPackCheckout).not.toHaveBeenCalled();
  });

  it('refuses with NOT_PURCHASABLE when no price list is published', async () => {
    mockResolveOrgPricing.mockResolvedValue(null);
    expect((await refusal(startPackCheckout(ORG, 'starter'))).code).toBe('NOT_PURCHASABLE');
    expectNothingCreated();
  });

  it('refuses an unknown pack, naming its key', async () => {
    const error = await refusal(startPackCheckout(ORG, 'gold'));
    expect(error.code).toBe('UNKNOWN_PACK');
    expect(error.message).toContain('gold');
    expectNothingCreated();
  });

  it('refuses with NOT_PURCHASABLE when the pack has no price in the org’s currency', async () => {
    setPricing({ eur: EUR });
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ currency: 'usd' });

    const error = await refusal(startPackCheckout(ORG, 'starter'));

    expect(error.code).toBe('NOT_PURCHASABLE');
    expect(error.message).toContain('USD');
    expect(error.message).toContain('Starter');
    expectNothingCreated();
  });
});

describe('currency choice', () => {
  it('uses the billing account’s currency first', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ currency: 'eur' });
    mockPrisma.orgBillingSubscription.findUnique
      .mockResolvedValueOnce({ currency: 'usd' }) // the currency read
      .mockResolvedValue(null);

    const result = await startPackCheckout(ORG, 'starter');

    expect(result.currency).toBe('eur');
    expect(result.priceMinor).toBe(900n);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ currency: 'eur', expectedMinor: 900n, taxInclusive: true }),
      })
    );
  });

  it('else the subscription’s, when the app bills in it', async () => {
    mockPrisma.orgBillingSubscription.findUnique
      .mockResolvedValueOnce({ currency: 'eur' })
      .mockResolvedValue(null);

    expect((await startPackCheckout(ORG, 'starter')).currency).toBe('eur');
  });

  it('else the app’s first, when the subscription’s currency is one the app does not bill in', async () => {
    mockPrisma.orgBillingSubscription.findUnique
      .mockResolvedValueOnce({ currency: 'gbp' })
      .mockResolvedValue(null);

    expect((await startPackCheckout(ORG, 'starter')).currency).toBe('usd');
  });

  it('the app’s first when the org has neither', async () => {
    setCharging(['eur', 'usd']);
    expect((await startPackCheckout(ORG, 'starter')).currency).toBe('eur');
  });
});

describe('tax instruction', () => {
  const SPEND = { ...USD, taxAt: 'spend' };

  it.each(['purchase', 'spend'])(
    'passes no tax key at all under none, taxed at %s',
    async (taxAt) => {
      fake.taxMode = 'none';
      setPricing({ usd: { ...USD, taxAt }, eur: { ...EUR, taxAt } });

      await startPackCheckout(ORG, 'starter');

      expect(createPackCheckout.mock.calls[0]?.[0]).not.toHaveProperty('tax');
    }
  );

  it('under provider, an adapter that calculates is told to calculate for a pack taxed at purchase', async () => {
    fake.taxMode = 'provider';
    await startPackCheckout(ORG, 'starter');
    expect(createPackCheckout.mock.calls[0]?.[0].tax).toEqual({
      calculate: true,
      collectTaxId: true,
      collectBillingAddress: true,
    });
  });

  it('under provider, a pack taxed at spend is not calculated at purchase, but the ID and address are collected', async () => {
    fake.taxMode = 'provider';
    setPricing({ usd: SPEND, eur: SPEND });
    await startPackCheckout(ORG, 'starter');
    expect(createPackCheckout.mock.calls[0]?.[0].tax).toEqual({
      calculate: false,
      collectTaxId: true,
      collectBillingAddress: true,
    });
  });

  it('under provider, an own-tax adapter is passed no instruction for a pack taxed at purchase', async () => {
    fake.taxMode = 'provider';
    provider.capabilities = { tax: 'own', oneOffCheckout: true };
    await startPackCheckout(ORG, 'starter');
    expect(createPackCheckout).toHaveBeenCalledTimes(1);
    expect(createPackCheckout.mock.calls[0]?.[0]).not.toHaveProperty('tax');
  });

  it('under provider, an own-tax adapter is refused a pack taxed at spend, with the spend sentence', async () => {
    fake.taxMode = 'provider';
    provider.capabilities = { tax: 'own', oneOffCheckout: true };
    setPricing({ usd: SPEND, eur: SPEND });

    const error = await refusal(startPackCheckout(ORG, 'starter'));

    expect(error.code).toBe('TAX_UNSUPPORTED');
    expect(error.message).toBe(spendTaxUnsupportedMessage('stripe'));
    expect(error.message).toMatch(/charging tax twice/);
    expectNothingCreated();
  });

  it('under provider, an adapter with no tax capability is refused with the cannot-calculate sentence', async () => {
    fake.taxMode = 'provider';
    provider.capabilities = { oneOffCheckout: true };

    const error = await refusal(startPackCheckout(ORG, 'starter'));

    expect(error.code).toBe('TAX_UNSUPPORTED');
    expect(error.message).toMatch(/cannot calculate tax/);
    expect(error.message).not.toMatch(/charging tax twice/);
    expectNothingCreated();
  });
});

describe('packTaxInstruction', () => {
  it('throws BillingTaxUnsupportedError for own + spend under provider', () => {
    expect(() =>
      packTaxInstruction({ mode: 'provider', providerKey: 'p', capability: 'own', taxAt: 'spend' })
    ).toThrow(BillingTaxUnsupportedError);
  });

  it('is undefined under none even for own + spend', () => {
    expect(
      packTaxInstruction({ mode: 'none', providerKey: 'p', capability: 'own', taxAt: 'spend' })
    ).toBeUndefined();
  });
});

describe('open checkout and abandoned payments', () => {
  it('refuses while a pending pack checkout under 35 minutes old is open, asking with the exact cutoff', async () => {
    vi.useFakeTimers();
    try {
      const now = new Date('2026-12-07T12:00:00.000Z');
      vi.setSystemTime(now);
      mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_open' });

      const error = await refusal(startPackCheckout(ORG, 'starter'));

      expect(error.code).toBe('CHECKOUT_OPEN');
      expect(OPEN_PACK_CHECKOUT_MS).toBe(35 * 60 * 1000);
      expect(mockPrisma.billingPayment.findFirst).toHaveBeenCalledWith({
        where: {
          orgId: ORG,
          status: 'PENDING',
          topUp: false,
          createdAt: { gt: new Date('2026-12-07T11:25:00.000Z') },
        },
        select: { id: true },
      });
      expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
      expect(mockPrisma.billingPayment.updateMany).not.toHaveBeenCalled();
      expect(createPackCheckout).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails older PENDING pack payments, whose page has expired, with that exact filter', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'));

      await startPackCheckout(ORG, 'starter');

      expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
        where: {
          orgId: ORG,
          status: 'PENDING',
          topUp: false,
          createdAt: { lte: new Date('2026-12-07T11:25:00.000Z') },
        },
        data: { status: 'FAILED' },
      });
      // The abandoned ones are failed before the new payment is inserted.
      expect(mockPrisma.billingPayment.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        mockPrisma.billingPayment.create.mock.invocationCallOrder[0] ?? 0
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the payment and the provider call', () => {
  it('inserts the payment with the org, provider, pack, version, currency, price and tax flag', async () => {
    await startPackCheckout(ORG, 'starter');

    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith({
      data: {
        orgId: ORG,
        provider: 'stripe',
        packKey: 'starter',
        priceBookVersionId: 'ver_1',
        currency: 'usd',
        expectedMinor: 1000n,
        taxInclusive: false,
        // Top-up is off: the card is not saved (t-1218).
        savesPaymentMethod: false,
      },
      select: { id: true },
    });
    // One to reserve the payment, one to link the customer.
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
    expect(mockPrisma.$transaction.mock.calls[0]?.[1]).toMatchObject({
      isolationLevel: 'ReadCommitted',
    });
  });

  it('commits the payment before the provider is called, so a page handed out always has its row (review round 2)', async () => {
    const committed: string[] = [];
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const result = await fn(mockPrisma);
      committed.push('commit');
      return result;
    });
    createPackCheckout.mockImplementation(async () => {
      committed.push('provider');
      return { url: 'https://checkout.test/p', customerRef: 'cus_new' };
    });

    await startPackCheckout(ORG, 'starter');

    expect(committed.slice(0, 2)).toEqual(['commit', 'provider']);
  });

  it('fails the payment when the provider throws, so it does not block the next checkout', async () => {
    createPackCheckout.mockRejectedValue(new Error('provider down'));

    await expect(startPackCheckout(ORG, 'starter')).rejects.toThrow('provider down');

    expect(mockPrisma.billingPayment.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'pay_1', status: 'PENDING' },
      data: { status: 'FAILED' },
    });
    // Only the reserving transaction ran: no customer is linked.
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('does not replace a customer another checkout linked while the provider was called (review round 3)', async () => {
    // Reserved with no customer; meanwhile a subscription checkout stored cus_sub.
    mockPrisma.orgBillingSubscription.findUnique
      .mockResolvedValueOnce(null) // the currency read
      .mockResolvedValueOnce(null) // the reserve
      .mockResolvedValueOnce({ provider: 'stripe', customerRef: 'cus_sub', subscriptionRef: null });

    const result = await startPackCheckout(ORG, 'starter');

    expect(result.url).toBe('https://checkout.test/p');
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('another checkout linked a customer meanwhile'),
      expect.objectContaining({ stored: 'cus_sub', pack: 'cus_new' })
    );
  });

  it('still hands out the page when linking the customer fails, and logs it', async () => {
    let calls = 0;
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      calls += 1;
      if (calls === 2) throw new Error('link failed');
      return fn(mockPrisma);
    });

    const result = await startPackCheckout(ORG, 'starter');

    expect(result.url).toBe('https://checkout.test/p');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not be linked'),
      expect.objectContaining({ error: 'link failed' })
    );
  });

  it('asks the provider for the checkout with the payment’s id as the purchase and no saved card', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'));
      await startPackCheckout(ORG, 'starter');
    } finally {
      vi.useRealTimers();
    }

    expect(createPackCheckout).toHaveBeenCalledWith({
      orgId: ORG,
      orgName: 'Acme',
      customerRef: null,
      purchaseId: 'pay_1',
      priceLookupKey: 'starter_pack',
      currency: 'usd',
      // The page stops taking payment before the guard lets a second one open.
      expiresAt: new Date('2026-12-07T12:31:00.000Z'),
      savePaymentMethod: false,
      successUrl: 'https://app.test/admin/billing?pack=success',
      cancelUrl: 'https://app.test/admin/billing?pack=cancelled',
    });
    expect(PACK_PAGE_MS).toBeLessThan(OPEN_PACK_CHECKOUT_MS);
  });

  it('saves the card, and records that it did, while automatic top-up is on (t-1218)', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      currency: 'usd',
      topUpEnabled: true,
    });

    await startPackCheckout(ORG, 'starter');

    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ savesPaymentMethod: true }),
      })
    );
    expect(createPackCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ savePaymentMethod: true })
    );
  });

  it('does not save the card while automatic top-up is off', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      currency: 'usd',
      topUpEnabled: false,
    });

    await startPackCheckout(ORG, 'starter');

    expect(createPackCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ savePaymentMethod: false })
    );
  });

  it('hands the stored customer of the same provider to the checkout', async () => {
    mockPrisma.orgBillingSubscription.findUnique.mockResolvedValue({
      provider: 'stripe',
      customerRef: 'cus_old',
      subscriptionRef: 'sub_1',
    });
    createPackCheckout.mockResolvedValue({
      url: 'https://checkout.test/p',
      customerRef: 'cus_old',
    });

    await startPackCheckout(ORG, 'starter');

    expect(createPackCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ customerRef: 'cus_old' })
    );
  });

  it('answers the url, payment id, currency and price', async () => {
    expect(await startPackCheckout(ORG, 'starter')).toEqual({
      url: 'https://checkout.test/p',
      paymentId: 'pay_1',
      currency: 'usd',
      priceMinor: 1000n,
    });
  });

  it('turns a missing provider price into PRICE_MISSING', async () => {
    createPackCheckout.mockRejectedValue(new BillingPriceMissingError('starter_pack'));
    const error = await refusal(startPackCheckout(ORG, 'starter'));
    expect(error.code).toBe('PRICE_MISSING');
    expect(error.message).toContain('Starter');
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();
  });

  it('rethrows any other provider error as it is', async () => {
    const failure = new Error('network');
    createPackCheckout.mockRejectedValue(failure);
    await expect(startPackCheckout(ORG, 'starter')).rejects.toBe(failure);
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();
  });
});

describe('the customer link', () => {
  const link = {
    provider: 'stripe',
    customerRef: 'cus_new',
    subscriptionRef: null,
    providerStatus: null,
    providerLive: false,
    cancelAtPeriodEnd: false,
    periodStart: null,
    periodEnd: null,
  };

  it('is created when the org has no record', async () => {
    await startPackCheckout(ORG, 'starter');
    expect(mockPrisma.orgBillingSubscription.upsert).toHaveBeenCalledWith({
      where: { orgId: ORG },
      create: { orgId: ORG, ...link },
      update: link,
    });
  });

  it('is replaced when the provider answers a different customer, and the old subscription is cleared', async () => {
    mockPrisma.orgBillingSubscription.findUnique.mockResolvedValue({
      provider: 'stripe',
      customerRef: 'cus_old',
      subscriptionRef: 'sub_old',
    });

    await startPackCheckout(ORG, 'starter');

    expect(mockPrisma.orgBillingSubscription.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ customerRef: 'cus_new', subscriptionRef: null }),
      })
    );
  });

  it('is left alone when the customer is unchanged', async () => {
    mockPrisma.orgBillingSubscription.findUnique.mockResolvedValue({
      provider: 'stripe',
      customerRef: 'cus_new',
      subscriptionRef: 'sub_1',
    });
    await startPackCheckout(ORG, 'starter');
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();
  });

  it('is left alone when the record is another provider’s with a subscription, and that customer is not handed over', async () => {
    mockPrisma.orgBillingSubscription.findUnique.mockResolvedValue({
      provider: 'paddle',
      customerRef: 'ctm_1',
      subscriptionRef: 'sub_p',
    });

    await startPackCheckout(ORG, 'starter');

    expect(createPackCheckout).toHaveBeenCalledWith(expect.objectContaining({ customerRef: null }));
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();
  });

  it('is replaced when the record is another provider’s with no subscription', async () => {
    mockPrisma.orgBillingSubscription.findUnique.mockResolvedValue({
      provider: 'paddle',
      customerRef: 'ctm_1',
      subscriptionRef: null,
    });

    await startPackCheckout(ORG, 'starter');

    expect(mockPrisma.orgBillingSubscription.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('sellsPacks', () => {
  const base = { key: 'x' } as unknown as BillingProvider;

  it('needs the capability and both methods', () => {
    const methods = { createPackCheckout: vi.fn(), fetchPayment: vi.fn() };
    const withCap = { capabilities: { oneOffCheckout: true } };
    expect(sellsPacks({ ...base, ...withCap, ...methods })).toBe(true);
    expect(sellsPacks({ ...base, ...methods })).toBe(false);
    expect(
      sellsPacks({
        ...base,
        ...withCap,
        createPackCheckout: methods.createPackCheckout,
      })
    ).toBe(false);
    expect(
      sellsPacks({
        ...base,
        ...withCap,
        fetchPayment: methods.fetchPayment,
      })
    ).toBe(false);
  });
});

describe('packsSellable', () => {
  it('is true, without reading the price list, when the registration sells packs', async () => {
    fake.oneOff = true;
    expect(await packsSellable()).toBe(true);
    expect(mockPriceBookVersionAt).not.toHaveBeenCalled();
  });

  it('is true when no version is in force', async () => {
    fake.oneOff = false;
    mockPriceBookVersionAt.mockResolvedValue(null);
    expect(await packsSellable()).toBe(true);
  });

  it('is true when the version sells no packs', async () => {
    fake.oneOff = false;
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [] } });
    expect(await packsSellable()).toBe(true);
  });

  it('is false when packs are on sale and the provider cannot sell them', async () => {
    fake.oneOff = false;
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [pack({ usd: USD })] } });
    expect(await packsSellable()).toBe(false);
  });

  it('is true for a pack with no prices, since nothing is on sale', async () => {
    fake.oneOff = false;
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [pack({})] } });
    expect(await packsSellable()).toBe(true);
  });
});

describe('spendTaxedPackThroughOwnTax', () => {
  const SPEND = { ...USD, taxAt: 'spend' };

  beforeEach(() => {
    fake.taxMode = 'provider';
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [pack({ usd: SPEND })] } });
  });

  it('is true for own + provider mode + prepaid + a spend-taxed price', async () => {
    expect(await spendTaxedPackThroughOwnTax('own')).toBe(true);
  });

  it.each([
    ['a calculating adapter', 'calculates'],
    ['no capability', undefined],
  ] as const)('is false for %s', async (_name, capability) => {
    expect(await spendTaxedPackThroughOwnTax(capability)).toBe(false);
  });

  it('is false under tax mode none', async () => {
    fake.taxMode = 'none';
    expect(await spendTaxedPackThroughOwnTax('own')).toBe(false);
  });

  it('is false when the app is not prepaid, without reading the price list', async () => {
    fake.charging = null;
    expect(await spendTaxedPackThroughOwnTax('own')).toBe(false);
    expect(mockPriceBookVersionAt).not.toHaveBeenCalled();
  });

  it('is false when every price is taxed at purchase', async () => {
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [pack({ usd: USD })] } });
    expect(await spendTaxedPackThroughOwnTax('own')).toBe(false);
  });

  it('is false when no version is in force', async () => {
    mockPriceBookVersionAt.mockResolvedValue(null);
    expect(await spendTaxedPackThroughOwnTax('own')).toBe(false);
  });
});
