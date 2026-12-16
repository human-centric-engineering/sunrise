/**
 * Unit Tests: automatic top-up's settings and consent (§144 t-1218)
 *
 * The real arithmetic, terms, `setTopUp()`, `turnOffTopUp()`, `endTopUp()`,
 * `stopTopUpForErasure()`, `topUpView()` and `topUpChargeable()` over mocked
 * collaborators: the provider, the app's charging choice, the price list, the
 * billing lock and the Prisma delegates. The catalogue and number formatting
 * are real, so the terms text is the text an owner would read.
 *
 * @see lib/billing/balance/top-up.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** What the app's `initAppMessages()` does in a test: nothing, unless a test overrides (t-1229). */
const appMessagesInit = vi.hoisted(() => ({ run: (): void => {} }));
vi.mock('@/lib/app/messages', () => ({ initAppMessages: () => appMessagesInit.run() }));

const fake = vi.hoisted((): { provider: unknown; charging: unknown; chargesWithout: boolean } => ({
  provider: null,
  charging: null,
  chargesWithout: false,
}));
vi.mock('@/lib/billing/config', () => ({
  billingProvider: async () => fake.provider,
  billingProviderChargesWithoutCustomer: () => fake.chargesWithout,
}));
vi.mock('@/lib/billing/balance/gate', () => ({ prepaidCharging: () => fake.charging }));
vi.mock('@/lib/billing/balance/debit', () => ({ MAX_BALANCE_MICROS: 4_000_000_000_000_000_000n }));

const mockOrgCurrency = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/packs', () => ({ orgCurrency: mockOrgCurrency }));
const mockLockAccount = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger', () => ({ lockAccount: mockLockAccount }));

const mockResolveOrgPricing = vi.hoisted(() => vi.fn());
const mockPriceBookVersionAt = vi.hoisted(() => vi.fn());
// The version a consent was agreed from (t-1241): whether its price included tax.
const mockPublishedVersion = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({
  resolveOrgPricing: mockResolveOrgPricing,
  priceBookVersionAt: mockPriceBookVersionAt,
  publishedPriceBookVersion: mockPublishedVersion,
}));

const mockLock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/subscriptions', () => ({ lockOrgBilling: mockLock }));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: <T>(_orgId: string, fn: () => Promise<T>) => fn(),
}));

const mockPrisma = vi.hoisted(() => {
  const client = {
    org: { findUnique: vi.fn() },
    orgBillingAccount: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    topUpConsent: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
    billingPayment: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    $transaction: vi.fn(),
  };
  client.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn(client)
  );
  return client;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

import {
  TOP_UP_COUNTED,
  TOP_UP_IN_FLIGHT,
  TopUpError,
  chargesWithoutCustomer,
  countedMinor,
  endTopUp,
  estimatedTaxMinor,
  monthChargedMinor,
  packGone,
  priceRise,
  setTopUp,
  stopTopUpForErasure,
  termsDigest,
  topUpChargeable,
  topUpProviderCannotMessage,
  topUpTerms,
  topUpView,
  turnOffTopUp,
  utcMonthOf,
  wouldPassMaximum,
  type CountedTopUp,
} from '@/lib/billing/balance/top-up';
import type { BillingProvider } from '@/lib/billing/provider';
import { overridePlatformMessages, __resetAppMessagesForTests } from '@/lib/i18n/registry';

const ORG = 'org_a';
const USER = 'user_1';
const NOW = new Date('2026-12-07T12:00:00.000Z');
const CREDITS = { key: 'credits', singular: 'credit', plural: 'credits' };
const SETTINGS = { thresholdMicros: 5_000_000n, packKey: 'starter', monthlyMaximumMinor: 5000n };

const chargeForPack = vi.fn();
const fetchPayment = vi.fn();
interface TestProvider {
  key: string;
  capabilities?: { chargeWithoutCustomer?: boolean };
  chargeForPack?: typeof chargeForPack;
  fetchPayment?: typeof fetchPayment;
}
const provider: TestProvider = { key: 'stripe' };

const USD = { priceMinor: 1000n, taxInclusive: false, taxAt: 'purchase', micros: 10_000_000n };
const EUR = { priceMinor: 900n, taxInclusive: true, taxAt: 'purchase', micros: 9_000_000n };

function setPricing(prices: Record<string, unknown> = { usd: USD, eur: EUR }): void {
  mockResolveOrgPricing.mockResolvedValue({
    version: {
      id: 'ver_1',
      content: {
        packs: [{ key: 'starter', label: 'Starter', priceLookupKey: 'starter_pack', prices }],
      },
    },
  });
}

async function refusal(promise: Promise<unknown>): Promise<TopUpError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TopUpError);
  return error as TopUpError;
}

function counted(over: Partial<CountedTopUp> = {}): CountedTopUp {
  return { expectedMinor: 1000n, taxInclusive: false, amountMinor: null, taxMinor: null, ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
  provider.key = 'stripe';
  provider.capabilities = { chargeWithoutCustomer: true };
  provider.chargeForPack = chargeForPack;
  provider.fetchPayment = fetchPayment;
  fake.provider = provider;
  fake.chargesWithout = false;
  fake.charging = {
    way: 'prepaid_unit',
    unit: CREDITS,
    currencies: ['usd', 'eur'],
    topUpMaximumIncludesTax: true,
  };
  setPricing();
  mockPublishedVersion.mockResolvedValue(null);
  mockOrgCurrency.mockResolvedValue('usd');
  mockLock.mockResolvedValue(true);
  mockLockAccount.mockResolvedValue({ id: 'acct_1' });
  mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn(mockPrisma)
  );
  mockPrisma.org.findUnique.mockResolvedValue({ id: ORG });
  mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
  mockPrisma.orgBillingAccount.update.mockResolvedValue({});
  mockPrisma.orgBillingAccount.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.topUpConsent.findFirst.mockResolvedValue(null);
  mockPrisma.topUpConsent.update.mockResolvedValue({});
  mockPrisma.topUpConsent.create.mockResolvedValue({ id: 'consent_new' });
  mockPrisma.billingPayment.findFirst.mockResolvedValue(null);
  mockPrisma.billingPayment.findMany.mockResolvedValue([]);
  mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 0 });
});

describe('constants', () => {
  it('in flight is PENDING and NEEDS_CUSTOMER; counted adds PAID and REFUNDED', () => {
    expect([...TOP_UP_IN_FLIGHT]).toEqual(['PENDING', 'NEEDS_CUSTOMER']);
    expect([...TOP_UP_COUNTED]).toEqual(['PENDING', 'NEEDS_CUSTOMER', 'PAID', 'REFUNDED']);
  });

  it('the provider-cannot sentence names the provider', () => {
    expect(topUpProviderCannotMessage('paddle')).toContain('("paddle")');
  });
});

describe('utcMonthOf', () => {
  it('is the first instant of the UTC month to the first instant of the next', () => {
    const { from, to } = utcMonthOf(new Date('2026-12-07T12:00:00.000Z'));
    // Not December in the test's local zone: the bounds are UTC.
    expect(from.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(to.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('rolls December into January of the next year, and keeps a mid-year month', () => {
    expect(utcMonthOf(new Date('2026-06-30T23:59:59.999Z')).to.toISOString()).toBe(
      '2026-07-01T00:00:00.000Z'
    );
    expect(utcMonthOf(new Date('2026-12-31T23:59:59.999Z')).to.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z'
    );
  });

  it('puts the first instant of a month in that month', () => {
    const { from, to } = utcMonthOf(new Date('2027-01-01T00:00:00.000Z'));
    expect(from.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(to.toISOString()).toBe('2027-02-01T00:00:00.000Z');
  });
});

describe('estimatedTaxMinor', () => {
  it('scales the price by the last payment’s tax rate, rounding up', () => {
    // 333 * 7 / 100 = 23.31 -> 24
    expect(estimatedTaxMinor(333n, { amountMinor: 100n, taxMinor: 7n })).toBe(24n);
  });

  it('is exact when the division is exact', () => {
    expect(estimatedTaxMinor(1000n, { amountMinor: 1000n, taxMinor: 200n })).toBe(200n);
  });

  it('is zero with no last payment', () => {
    expect(estimatedTaxMinor(1000n, null)).toBe(0n);
  });

  it('is zero when the last payment carried no tax', () => {
    expect(estimatedTaxMinor(1000n, { amountMinor: 1000n, taxMinor: 0n })).toBe(0n);
  });

  it('is zero when the last payment’s amount is zero (no division by zero)', () => {
    expect(estimatedTaxMinor(1000n, { amountMinor: 0n, taxMinor: 5n })).toBe(0n);
  });
});

describe('countedMinor', () => {
  const rate = { amountMinor: 1000n, taxMinor: 200n };

  it('a paid top-up counts what was charged, with its tax when the maximum includes tax', () => {
    const paid = counted({ amountMinor: 1000n, taxMinor: 200n });
    expect(countedMinor(paid, true, rate)).toBe(1200n);
    expect(countedMinor(paid, false, rate)).toBe(1000n);
  });

  it('a paid top-up with no tax figure counts its amount alone', () => {
    expect(countedMinor(counted({ amountMinor: 1000n, taxMinor: null }), true, rate)).toBe(1000n);
  });

  it('a paid top-up counts what was charged, not what was expected', () => {
    const paid = counted({ expectedMinor: 1000n, amountMinor: 1100n, taxMinor: 0n });
    expect(countedMinor(paid, false, null)).toBe(1100n);
  });

  it('an unpaid exclusive price counts the estimated tax when the maximum includes tax', () => {
    expect(countedMinor(counted(), true, rate)).toBe(1200n);
  });

  it('an unpaid exclusive price counts alone when the maximum is before tax', () => {
    expect(countedMinor(counted(), false, rate)).toBe(1000n);
  });

  it('an unpaid exclusive price with no rate known counts alone even when tax is included', () => {
    expect(countedMinor(counted(), true, null)).toBe(1000n);
  });

  it('an unpaid inclusive price counts whole, with no tax added, either way', () => {
    const inclusive = counted({ expectedMinor: 900n, taxInclusive: true });
    expect(countedMinor(inclusive, true, rate)).toBe(900n);
    expect(countedMinor(inclusive, false, rate)).toBe(900n);
  });
});

describe('monthChargedMinor', () => {
  it('sums each top-up as it counts, paid and in flight', () => {
    const topUps = [
      counted({ amountMinor: 1000n, taxMinor: 200n }), // 1200 with tax
      counted(), // 1000 + 200 estimated
    ];
    expect(monthChargedMinor(topUps, true, { amountMinor: 1000n, taxMinor: 200n })).toBe(2400n);
    expect(monthChargedMinor(topUps, false, { amountMinor: 1000n, taxMinor: 200n })).toBe(2000n);
  });

  it('is zero for no top-ups', () => {
    expect(monthChargedMinor([], true, null)).toBe(0n);
  });
});

describe('wouldPassMaximum', () => {
  const rate = { amountMinor: 1000n, taxMinor: 200n };
  const input = {
    chargedMinor: 1200n, // one paid top-up of 1000 + 200 tax, counted with tax
    next: counted(),
    maximumMinor: 2000n,
    estimatedTaxRate: rate,
  };

  it('passes with tax: 1200 + (1000 + 200) = 2400 > 2000', () => {
    expect(wouldPassMaximum({ ...input, includesTax: true })).toBe(true);
  });

  it('does not pass without tax: 1000 + 1000 = 2000 is not over 2000 (equality is allowed)', () => {
    expect(wouldPassMaximum({ ...input, chargedMinor: 1000n, includesTax: false })).toBe(false);
  });

  it('passes by one unit over the maximum', () => {
    expect(wouldPassMaximum({ ...input, chargedMinor: 1001n, includesTax: false })).toBe(true);
  });
});

describe('termsDigest', () => {
  it('is the 64-hex SHA-256, stable for the same locale, text and settings', () => {
    const digest = termsDigest('en', 'text', SETTINGS);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(termsDigest('en', 'text', SETTINGS)).toBe(digest);
  });

  it('changes with the locale or the text', () => {
    const base = termsDigest('en', 'text', SETTINGS);
    expect(termsDigest('fr', 'text', SETTINGS)).not.toBe(base);
    expect(termsDigest('en', 'text2', SETTINGS)).not.toBe(base);
  });

  it('changes with each exact setting, even where the text rounds it (review round 1)', () => {
    const base = termsDigest('en', 'text', SETTINGS);
    expect(termsDigest('en', 'text', { ...SETTINGS, thresholdMicros: 5_000_001n })).not.toBe(base);
    expect(termsDigest('en', 'text', { ...SETTINGS, packKey: 'other' })).not.toBe(base);
    expect(termsDigest('en', 'text', { ...SETTINGS, monthlyMaximumMinor: 5001n })).not.toBe(base);
  });
});

describe('chargesWithoutCustomer', () => {
  const base = { key: 'x' } as unknown as BillingProvider;
  const methods = { chargeForPack: vi.fn(), fetchPayment: vi.fn() };
  const cap = { capabilities: { chargeWithoutCustomer: true } };

  it('needs the capability and both methods', () => {
    expect(chargesWithoutCustomer({ ...base, ...cap, ...methods })).toBe(true);
    expect(chargesWithoutCustomer({ ...base, ...methods })).toBe(false);
    expect(
      chargesWithoutCustomer({
        ...base,
        capabilities: { chargeWithoutCustomer: false },
        ...methods,
      })
    ).toBe(false);
    expect(chargesWithoutCustomer({ ...base, ...cap, chargeForPack: methods.chargeForPack })).toBe(
      false
    );
    expect(chargesWithoutCustomer({ ...base, ...cap, fetchPayment: methods.fetchPayment })).toBe(
      false
    );
  });
});

describe('topUpTerms', () => {
  it('is five paragraphs joined by a blank line, rendering threshold, pack, price and maximum', async () => {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);

    const paragraphs = terms.text.split('\n\n');
    expect(paragraphs).toHaveLength(5);
    expect(paragraphs[0]).toBe(
      'When this organisation’s balance falls below 5 credits, the Starter pack is bought automatically for $10.00 plus any tax due.'
    );
    expect(paragraphs[1]).toMatch(/^The pack’s price can change\./);
    expect(paragraphs[2]).toMatch(/^At most \$50\.00 is charged in a calendar month \(UTC\)/);
    expect(paragraphs[3]).toMatch(/^Each top-up is charged without you present/);
    expect(paragraphs[4]).toMatch(/^You can turn automatic top-up off at any time/);
  });

  it('answers what the owner agrees to, and a digest of exactly the locale and text', async () => {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);

    expect(terms).toMatchObject({
      locale: 'en',
      packKey: 'starter',
      packLabel: 'Starter',
      currency: 'usd',
      priceMinor: 1000n,
      taxInclusive: false,
      maximumIncludesTax: true,
      priceBookVersionId: 'ver_1',
    });
    expect(terms.digest).toBe(termsDigest('en', terms.text, SETTINGS));
  });

  it('says "including tax" when the maximum includes tax, and "before tax" when it does not', async () => {
    const withTax = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(withTax.text).toContain('(UTC), including tax.');
    expect(withTax.text).not.toContain('before tax');

    fake.charging = {
      way: 'prepaid_unit',
      unit: CREDITS,
      currencies: ['usd'],
      topUpMaximumIncludesTax: false,
    };
    const without = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(without.text).toContain('(UTC), before tax.');
    expect(without.text).not.toContain('including tax');
    expect(without.maximumIncludesTax).toBe(false);
    expect(without.digest).not.toBe(withTax.digest);
  });

  it('says "tax included" for an inclusive price, in the org’s currency', async () => {
    mockOrgCurrency.mockResolvedValue('eur');
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(terms.currency).toBe('eur');
    expect(terms.priceMinor).toBe(900n);
    expect(terms.taxInclusive).toBe(true);
    expect(terms.text.split('\n\n')[0]).toContain('for €9.00, tax included.');
  });

  it('renders the threshold as a count of the app’s unit, singular or plural, never as money', async () => {
    const terms = await topUpTerms(ORG, { ...SETTINGS, thresholdMicros: 1_000_000n }, 'en', NOW);
    expect(terms.text.split('\n\n')[0]).toContain('falls below 1 credit,');

    const plural = await topUpTerms(ORG, { ...SETTINGS, thresholdMicros: 2_500_000n }, 'en', NOW);
    expect(plural.text.split('\n\n')[0]).toContain('falls below 2.5 credits,');

    // Shown rounded to 1, so it reads as one (review round 2).
    const rounded = await topUpTerms(ORG, { ...SETTINGS, thresholdMicros: 1_004_000n }, 'en', NOW);
    expect(rounded.text.split('\n\n')[0]).toContain('falls below 1 credit,');
    expect(rounded.text.split('\n\n')[0]).not.toContain('$1.00');
  });

  it('is signed with the locale it was rendered in', async () => {
    const en = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    const fr = await topUpTerms(ORG, SETTINGS, 'fr', NOW);
    expect(fr.locale).toBe('fr');
    expect(fr.digest).toBe(termsDigest('fr', fr.text, SETTINGS));
    expect(fr.digest).not.toBe(en.digest);
  });

  describe('refusals', () => {
    it('BILLING_OFF when there is no provider', async () => {
      fake.provider = null;
      expect((await refusal(topUpTerms(ORG, SETTINGS, 'en', NOW))).code).toBe('BILLING_OFF');
      expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
    });

    it('AI_CHARGING_OFF when the app does not charge for AI use', async () => {
      fake.charging = null;
      const error = await refusal(topUpTerms(ORG, SETTINGS, 'en', NOW));
      expect(error.code).toBe('AI_CHARGING_OFF');
      expect(error.message).toBe('AI charging is off: there is no balance to top up.');
    });

    it.each([
      ['no capability', undefined, true, true],
      ['capability off', { chargeWithoutCustomer: false }, true, true],
      ['no chargeForPack', { chargeWithoutCustomer: true }, false, true],
      ['no fetchPayment', { chargeWithoutCustomer: true }, true, false],
    ])(
      'PROVIDER_CANNOT with the provider named: %s',
      async (_n, capabilities, hasCharge, hasFetch) => {
        provider.key = 'paddle';
        provider.capabilities = capabilities;
        if (!hasCharge) delete provider.chargeForPack;
        if (!hasFetch) delete provider.fetchPayment;

        const error = await refusal(topUpTerms(ORG, SETTINGS, 'en', NOW));

        expect(error.code).toBe('PROVIDER_CANNOT');
        expect(error.message).toBe(topUpProviderCannotMessage('paddle'));
        expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
      }
    );

    it('ORG_NOT_FOUND when the org does not exist', async () => {
      mockPrisma.org.findUnique.mockResolvedValue(null);
      expect((await refusal(topUpTerms(ORG, SETTINGS, 'en', NOW))).code).toBe('ORG_NOT_FOUND');
      expect(mockPrisma.org.findUnique).toHaveBeenCalledWith({
        where: { id: ORG },
        select: { id: true },
      });
    });

    it('NOT_PURCHASABLE when no price list is published', async () => {
      mockResolveOrgPricing.mockResolvedValue(null);
      const error = await refusal(topUpTerms(ORG, SETTINGS, 'en', NOW));
      expect(error.code).toBe('NOT_PURCHASABLE');
      expect(error.message).toContain('No price list');
    });

    it('UNKNOWN_PACK on the packKey field, naming the key', async () => {
      const error = await refusal(topUpTerms(ORG, { ...SETTINGS, packKey: 'gold' }, 'en', NOW));
      expect(error.code).toBe('UNKNOWN_PACK');
      expect(error.field).toBe('packKey');
      expect(error.message).toContain('gold');
    });

    it('NOT_PURCHASABLE when the pack has no price in the org’s currency', async () => {
      setPricing({ eur: EUR });
      const error = await refusal(topUpTerms(ORG, SETTINGS, 'en', NOW));
      expect(error.code).toBe('NOT_PURCHASABLE');
      expect(error.message).toContain('USD');
      expect(error.message).toContain('Starter');
    });

    it('INVALID on thresholdMicros when negative', async () => {
      const error = await refusal(
        topUpTerms(ORG, { ...SETTINGS, thresholdMicros: -1n }, 'en', NOW)
      );
      expect(error.code).toBe('INVALID');
      expect(error.field).toBe('thresholdMicros');
    });

    it('INVALID on thresholdMicros above what a balance can hold, but a zero threshold is fine', async () => {
      const error = await refusal(
        topUpTerms(ORG, { ...SETTINGS, thresholdMicros: 4_000_000_000_000_000_001n }, 'en', NOW)
      );
      expect(error.field).toBe('thresholdMicros');
      await expect(
        topUpTerms(ORG, { ...SETTINGS, thresholdMicros: 0n }, 'en', NOW)
      ).resolves.toMatchObject({ packKey: 'starter' });
    });

    it('INVALID on monthlyMaximumMinor below the pack price, but equal to it is allowed', async () => {
      const error = await refusal(
        topUpTerms(ORG, { ...SETTINGS, monthlyMaximumMinor: 999n }, 'en', NOW)
      );
      expect(error.code).toBe('INVALID');
      expect(error.field).toBe('monthlyMaximumMinor');
      expect(error.message).toContain('Starter');
      await expect(
        topUpTerms(ORG, { ...SETTINGS, monthlyMaximumMinor: 1000n }, 'en', NOW)
      ).resolves.toMatchObject({ priceMinor: 1000n });
    });

    it('INVALID on a maximum below the price with its estimated tax, when the maximum counts tax (review round 2)', async () => {
      // The org's last payment carried 20% tax; the price excludes tax.
      mockPrisma.billingPayment.findFirst.mockResolvedValue({ amountMinor: 1000n, taxMinor: 200n });
      const error = await refusal(
        topUpTerms(ORG, { ...SETTINGS, monthlyMaximumMinor: 1199n }, 'en', NOW)
      );
      expect(error.code).toBe('INVALID');
      expect(error.field).toBe('monthlyMaximumMinor');
      expect(error.message).toContain('with its tax');
      await expect(
        topUpTerms(ORG, { ...SETTINGS, monthlyMaximumMinor: 1200n }, 'en', NOW)
      ).resolves.toMatchObject({ priceMinor: 1000n });
    });

    it('INVALID on a maximum a BigInt column cannot hold (review round 2)', async () => {
      const error = await refusal(
        topUpTerms(ORG, { ...SETTINGS, monthlyMaximumMinor: 9_223_372_036_854_775_808n }, 'en', NOW)
      );
      expect(error.code).toBe('INVALID');
      expect(error.field).toBe('monthlyMaximumMinor');
    });
  });
});

describe('setTopUp', () => {
  async function agreedDigest(): Promise<string> {
    return (await topUpTerms(ORG, SETTINGS, 'en', NOW)).digest;
  }
  async function set(over: { agreedDigest?: string } = {}) {
    return setTopUp({
      orgId: ORG,
      userId: USER,
      settings: SETTINGS,
      locale: 'en',
      agreedDigest: over.agreedDigest ?? (await agreedDigest()),
      now: NOW,
    });
  }

  it('refuses TERMS_CHANGED when the digest differs, writing nothing', async () => {
    const error = await refusal(set({ agreedDigest: 'f'.repeat(64) }));

    expect(error.code).toBe('TERMS_CHANGED');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.topUpConsent.create).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.update).not.toHaveBeenCalled();
  });

  it('refuses TERMS_CHANGED when the price moved after the terms were shown', async () => {
    const digest = await agreedDigest();
    setPricing({ usd: { ...USD, priceMinor: 1100n }, eur: EUR });

    expect((await refusal(set({ agreedDigest: digest }))).code).toBe('TERMS_CHANGED');
    expect(mockPrisma.topUpConsent.create).not.toHaveBeenCalled();
  });

  it('writes the consent with exactly the text, settings, price and version agreed to', async () => {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);

    await set();

    expect(mockPrisma.topUpConsent.create).toHaveBeenCalledWith({
      data: {
        orgId: ORG,
        userId: USER,
        text: terms.text,
        locale: 'en',
        thresholdMicros: 5_000_000n,
        packKey: 'starter',
        currency: 'usd',
        priceMinor: 1000n,
        monthlyMaximumMinor: 5000n,
        maximumIncludesTax: true,
        priceBookVersionId: 'ver_1',
        agreedAt: NOW,
      },
      select: { id: true },
    });
    expect(mockPrisma.$transaction.mock.calls[0]?.[1]).toMatchObject({
      isolationLevel: 'ReadCommitted',
    });
    expect(mockLock).toHaveBeenCalledWith(mockPrisma, ORG);
  });

  it('ends the open consent at now, before writing the new one', async () => {
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_old' });

    const result = await set();

    expect(mockPrisma.topUpConsent.update).toHaveBeenCalledWith({
      where: { id: 'consent_old' },
      data: { endedAt: NOW },
    });
    expect(mockPrisma.topUpConsent.update.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.topUpConsent.create.mock.invocationCallOrder[0] ?? 0
    );
    expect(result).toEqual({
      consentId: 'consent_new',
      endedConsentId: 'consent_old',
      cardNeeded: true,
    });
  });

  it('ends nothing when there is no open consent', async () => {
    const result = await set();
    expect(mockPrisma.topUpConsent.update).not.toHaveBeenCalled();
    expect(result.endedConsentId).toBeNull();
    expect(mockPrisma.topUpConsent.findFirst).toHaveBeenCalledWith({
      where: { orgId: ORG, endedAt: null },
      select: { id: true },
    });
  });

  it('turns it on and clears the marks, with the saved card present so it is not paused', async () => {
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });

    const result = await set();

    expect(result.cardNeeded).toBe(false);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { id: 'acct_1' },
      data: {
        topUpEnabled: true,
        topUpThresholdMicros: 5_000_000n,
        topUpPackKey: 'starter',
        topUpMonthlyMaximumMinor: 5000n,
        topUpPausedAt: null,
        topUpPriceRoseAt: null,
        topUpDueAt: null,
        topUpMaximumNotifiedAt: null,
      },
    });
    expect(mockPrisma.billingPayment.findFirst).toHaveBeenCalledWith({
      where: {
        orgId: ORG,
        provider: 'stripe',
        status: { in: ['PAID', 'REFUNDED'] },
        OR: [{ savesPaymentMethod: true }, { topUp: true }],
      },
      select: { id: true },
    });
  });

  it('answers cardNeeded and pauses at now when no card is saved', async () => {
    const result = await set();

    expect(result.cardNeeded).toBe(true);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topUpPausedAt: NOW }) })
    );
  });

  it('keeps an already-paused enabled account paused at its original time', async () => {
    const earlier = new Date('2026-12-01T00:00:00.000Z');
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpEnabled: true,
      topUpPausedAt: earlier,
    });
    // A card is saved: changing a setting still does not lift a pause.
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });

    const result = await set();

    expect(result.cardNeeded).toBe(false);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topUpPausedAt: earlier }) })
    );
  });

  it('keeps a decline’s pause across turning top-up off and on again (review round 2)', async () => {
    const pausedAt = new Date('2026-12-01T00:00:00.000Z');
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpEnabled: false,
      topUpPausedAt: pausedAt,
    });
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });

    await set();

    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ topUpPausedAt: pausedAt }) })
    );
  });

  it('keeps this month’s maximum notice unless the maximum is raised (review round 2)', async () => {
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpPausedAt: null,
      topUpMonthlyMaximumMinor: SETTINGS.monthlyMaximumMinor,
    });
    await set();
    const same = mockPrisma.orgBillingAccount.update.mock.calls.at(-1)?.[0] as {
      data: Record<string, unknown>;
    };
    expect(same.data).not.toHaveProperty('topUpMaximumNotifiedAt');

    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpPausedAt: null,
      topUpMonthlyMaximumMinor: SETTINGS.monthlyMaximumMinor - 1n,
    });
    await set();
    const raised = mockPrisma.orgBillingAccount.update.mock.calls.at(-1)?.[0] as {
      data: Record<string, unknown>;
    };
    expect(raised.data.topUpMaximumNotifiedAt).toBeNull();
  });

  it('clears this month’s maximum notice when the terms move to another currency, even at a lower maximum (t-1246)', async () => {
    // A notice sent in GBP; new terms in USD (the org's currency) with fewer minor units.
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpPausedAt: null,
      topUpMonthlyMaximumMinor: SETTINGS.monthlyMaximumMinor + 1n,
    });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_gbp', currency: 'gbp' });
    await set();
    // Compared with the newest consent, open or ended (review round 2).
    expect(mockPrisma.topUpConsent.findFirst).toHaveBeenCalledWith({
      where: { orgId: ORG },
      orderBy: { agreedAt: 'desc' },
      select: { currency: true },
    });
    const moved = mockPrisma.orgBillingAccount.update.mock.calls.at(-1)?.[0] as {
      data: Record<string, unknown>;
    };
    expect(moved.data.topUpMaximumNotifiedAt).toBeNull();

    // The same currency and a lower maximum keeps it.
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_usd', currency: 'usd' });
    await set();
    const same = mockPrisma.orgBillingAccount.update.mock.calls.at(-1)?.[0] as {
      data: Record<string, unknown>;
    };
    expect(same.data).not.toHaveProperty('topUpMaximumNotifiedAt');
  });

  it('clears the notice when top-up was turned off and is turned on again in another currency (review round 2)', async () => {
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpPausedAt: null,
      topUpMonthlyMaximumMinor: SETTINGS.monthlyMaximumMinor + 1n,
    });
    // No open consent; the last one, ended, was in GBP.
    mockPrisma.topUpConsent.findFirst.mockImplementation(
      async (args: { where: { endedAt?: null } }) =>
        'endedAt' in args.where ? null : { currency: 'gbp' }
    );
    await set();
    const data = (
      mockPrisma.orgBillingAccount.update.mock.calls.at(-1)?.[0] as {
        data: Record<string, unknown>;
      }
    ).data;
    expect(data.topUpMaximumNotifiedAt).toBeNull();
  });

  it('refuses ORG_NOT_FOUND when the billing lock finds no org, writing nothing', async () => {
    mockLock.mockResolvedValue(false);

    expect((await refusal(set())).code).toBe('ORG_NOT_FOUND');
    expect(mockPrisma.topUpConsent.create).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.update).not.toHaveBeenCalled();
  });
});

describe('turnOffTopUp and endTopUp', () => {
  it('ends the open consent at now and turns the account off, clearing the mark and keeping any pause', async () => {
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_old' });
    mockPrisma.orgBillingAccount.updateMany.mockResolvedValue({ count: 1 });

    const result = await turnOffTopUp(ORG, NOW);

    expect(result).toEqual({ endedConsentId: 'consent_old', wasOn: true });
    expect(mockPrisma.topUpConsent.update).toHaveBeenCalledWith({
      where: { id: 'consent_old' },
      data: { endedAt: NOW },
    });
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true },
      data: { topUpEnabled: false, topUpDueAt: null },
    });
  });

  it('reports nothing was on when there was no consent and no enabled account', async () => {
    const result = await turnOffTopUp(ORG, NOW);
    expect(result).toEqual({ endedConsentId: null, wasOn: false });
    expect(mockPrisma.topUpConsent.update).not.toHaveBeenCalled();
  });

  it('refuses ORG_NOT_FOUND when the lock finds no org, ending nothing', async () => {
    mockLock.mockResolvedValue(false);
    expect((await refusal(turnOffTopUp(ORG, NOW))).code).toBe('ORG_NOT_FOUND');
    expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
  });

  it('turns off even when the provider cannot charge without the customer', async () => {
    provider.capabilities = undefined;
    mockPrisma.orgBillingAccount.updateMany.mockResolvedValue({ count: 1 });
    expect((await turnOffTopUp(ORG, NOW)).wasOn).toBe(true);
  });

  it('endTopUp works on the transaction it is given', async () => {
    const result = await endTopUp(mockPrisma as never, ORG, NOW);
    expect(result).toEqual({ endedConsentId: null, wasOn: false });
  });
});

describe('stopTopUpForErasure', () => {
  it('ends consent, turns off and fails in-flight top-ups that have no lot', async () => {
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_old' });
    mockPrisma.orgBillingAccount.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 2 });

    expect(await stopTopUpForErasure(ORG, NOW)).toBe(true);

    expect(mockPrisma.topUpConsent.update).toHaveBeenCalledWith({
      where: { id: 'consent_old' },
      data: { endedAt: NOW },
    });
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUp: true, status: { in: ['PENDING', 'NEEDS_CUSTOMER'] }, lot: null },
      data: { status: 'FAILED' },
    });
  });

  it('is true when only an in-flight top-up was failed', async () => {
    mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 1 });
    expect(await stopTopUpForErasure(ORG, NOW)).toBe(true);
  });

  it('is true when only a consent was ended', async () => {
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_old' });
    expect(await stopTopUpForErasure(ORG, NOW)).toBe(true);
  });

  it('is false when there was nothing to stop', async () => {
    expect(await stopTopUpForErasure(ORG, NOW)).toBe(false);
  });

  it('is false, touching nothing, when the lock finds no org', async () => {
    mockLock.mockResolvedValue(false);
    expect(await stopTopUpForErasure(ORG, NOW)).toBe(false);
    expect(mockPrisma.billingPayment.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
  });
});

describe('topUpView', () => {
  const ON: {
    topUpEnabled: boolean;
    topUpThresholdMicros: bigint;
    topUpPackKey: string;
    topUpMonthlyMaximumMinor: bigint;
    topUpPausedAt: Date | null;
    topUpDueAt: Date | null;
    topUpMaximumNotifiedAt: Date | null;
  } = {
    topUpEnabled: true,
    topUpThresholdMicros: 5_000_000n,
    topUpPackKey: 'starter',
    topUpMonthlyMaximumMinor: 5000n,
    topUpPausedAt: null,
    topUpDueAt: null,
    topUpMaximumNotifiedAt: null,
  };
  const CONSENT = {
    id: 'consent_1',
    agreedAt: NOW,
    userId: USER,
    text: 'terms',
    locale: 'en',
  };

  function account(over: Partial<typeof ON> = {}): void {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ON, ...over });
  }

  it('is off with no account, listing the packs in the org’s currency', async () => {
    const view = await topUpView(ORG, NOW);

    expect(view.state).toBe('off');
    expect(view.available).toBe(true);
    expect(view.unavailable).toBeNull();
    expect(view.currency).toBe('usd');
    expect(view.packs).toEqual([
      {
        key: 'starter',
        label: 'Starter',
        currency: 'usd',
        priceMinor: 1000n,
        taxInclusive: false,
        micros: 10_000_000n,
      },
    ]);
    expect(view.settings).toEqual({
      enabled: false,
      thresholdMicros: null,
      packKey: null,
      monthlyMaximumMinor: null,
      maximumIncludesTax: true,
      pausedAt: null,
      dueAt: null,
    });
    expect(view.month.from.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(view.month.to.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(view.month.maximumMinor).toBeNull();
    expect(view.inFlight).toBeNull();
    expect(view.consent).toBeNull();
  });

  it('leaves out a pack with no price in the org’s currency', async () => {
    setPricing({ eur: EUR });
    expect((await topUpView(ORG, NOW)).packs).toEqual([]);
  });

  it('is on, waiting for the balance to fall, with its settings and consent', async () => {
    account({ topUpDueAt: NOW });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);

    const view = await topUpView(ORG, NOW);

    expect(view.state).toBe('on');
    expect(view.settings).toMatchObject({
      enabled: true,
      thresholdMicros: 5_000_000n,
      packKey: 'starter',
      monthlyMaximumMinor: 5000n,
      dueAt: NOW,
    });
    expect(view.month.maximumMinor).toBe(5000n);
    expect(view.consent).toEqual(CONSENT);
  });

  it('is in_flight while a PENDING top-up is with the provider', async () => {
    account();
    const createdAt = new Date('2026-12-07T11:00:00.000Z');
    mockPrisma.billingPayment.findFirst.mockResolvedValueOnce({
      id: 'pay_1',
      status: 'PENDING',
      createdAt,
    });

    const view = await topUpView(ORG, NOW);

    expect(view.state).toBe('in_flight');
    expect(view.inFlight).toEqual({ paymentId: 'pay_1', status: 'PENDING', createdAt });
  });

  it('is needs_customer while the bank wants the cardholder', async () => {
    account();
    mockPrisma.billingPayment.findFirst.mockResolvedValueOnce({
      id: 'pay_1',
      status: 'NEEDS_CUSTOMER',
      createdAt: NOW,
    });

    const view = await topUpView(ORG, NOW);

    expect(view.state).toBe('needs_customer');
    expect(view.inFlight?.status).toBe('NEEDS_CUSTOMER');
  });

  it('is card_needed when paused and no card is saved', async () => {
    account({ topUpPausedAt: NOW });
    expect((await topUpView(ORG, NOW)).state).toBe('card_needed');
  });

  it('is paused when paused with a saved card', async () => {
    account({ topUpPausedAt: NOW });
    // No top-up in flight; the saved-card lookup (the one with an OR) finds a payment.
    mockPrisma.billingPayment.findFirst.mockImplementation(async (args: { where: object }) =>
      'OR' in args.where ? { id: 'pay_card' } : null
    );

    expect((await topUpView(ORG, NOW)).state).toBe('paused');
  });

  it('a pause outranks the maximum mark', async () => {
    account({ topUpPausedAt: NOW, topUpMaximumNotifiedAt: NOW });
    expect((await topUpView(ORG, NOW)).state).toBe('card_needed');
  });

  it('is at_maximum when the owners were told of the maximum this month', async () => {
    account({ topUpMaximumNotifiedAt: new Date('2026-12-02T00:00:00.000Z') });
    expect((await topUpView(ORG, NOW)).state).toBe('at_maximum');
  });

  it('is on, not at_maximum, when the notice was last month', async () => {
    account({ topUpMaximumNotifiedAt: new Date('2026-11-30T23:59:59.999Z') });
    expect((await topUpView(ORG, NOW)).state).toBe('on');
  });

  it('is off when the account has top-up off, whatever marks remain', async () => {
    account({ topUpEnabled: false, topUpMaximumNotifiedAt: NOW, topUpPausedAt: NOW });
    expect((await topUpView(ORG, NOW)).state).toBe('off');
  });

  it('counts this month’s top-ups against the maximum, with tax when the maximum includes it', async () => {
    account();
    mockPrisma.billingPayment.findMany.mockResolvedValue([
      { expectedMinor: 1000n, taxInclusive: false, amountMinor: 1000n, taxMinor: 200n },
    ]);

    const view = await topUpView(ORG, NOW);

    expect(view.month.chargedMinor).toBe(1200n);
    expect(mockPrisma.billingPayment.findMany).toHaveBeenCalledWith({
      where: {
        orgId: ORG,
        topUp: true,
        // No consent: the org's currency (t-1246).
        currency: 'usd',
        status: { in: ['PENDING', 'NEEDS_CUSTOMER', 'PAID', 'REFUNDED'] },
        createdAt: {
          gte: new Date('2026-12-01T00:00:00.000Z'),
          lt: new Date('2027-01-01T00:00:00.000Z'),
        },
      },
      select: { expectedMinor: true, taxInclusive: true, amountMinor: true, taxMinor: true },
    });
  });

  it('counts without tax when the maximum is before tax', async () => {
    fake.charging = {
      way: 'prepaid_unit',
      unit: CREDITS,
      currencies: ['usd'],
      topUpMaximumIncludesTax: false,
    };
    account();
    mockPrisma.billingPayment.findMany.mockResolvedValue([
      { expectedMinor: 1000n, taxInclusive: false, amountMinor: 1000n, taxMinor: 200n },
    ]);

    const view = await topUpView(ORG, NOW);

    expect(view.month.chargedMinor).toBe(1000n);
    expect(view.settings.maximumIncludesTax).toBe(false);
  });

  it('counts with tax, as the job does, when the open consent agreed to a maximum including it (t-1243)', async () => {
    fake.charging = {
      way: 'prepaid_unit',
      unit: CREDITS,
      currencies: ['usd'],
      topUpMaximumIncludesTax: false,
    };
    account();
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({
      id: 'consent_1',
      agreedAt: NOW,
      userId: null,
      text: 'terms',
      locale: 'en',
      packKey: 'starter',
      currency: 'usd',
      priceMinor: 1000n,
      priceBookVersionId: 'ver_1',
      maximumIncludesTax: true,
    });
    mockPrisma.billingPayment.findMany.mockResolvedValue([
      { expectedMinor: 1000n, taxInclusive: false, amountMinor: 1000n, taxMinor: 200n },
    ]);

    const view = await topUpView(ORG, NOW);

    expect(view.month.chargedMinor).toBe(1200n);
    expect(view.settings.maximumIncludesTax).toBe(true);
  });

  it('is unavailable with reason provider_cannot and the sentence, still showing the settings in force', async () => {
    provider.key = 'paddle';
    provider.capabilities = undefined;
    account();

    const view = await topUpView(ORG, NOW);

    expect(view.available).toBe(false);
    expect(view.unavailable).toEqual({
      reason: 'provider_cannot',
      message: topUpProviderCannotMessage('paddle'),
    });
    expect(view.settings.enabled).toBe(true);
    expect(view.currency).toBeNull();
    expect(view.packs).toEqual([]);
    expect(mockResolveOrgPricing).not.toHaveBeenCalled();
  });

  it('is unavailable with reason billing_off when there is no provider', async () => {
    fake.provider = null;
    const view = await topUpView(ORG, NOW);
    expect(view.unavailable?.reason).toBe('billing_off');
    expect(view.state).toBe('off');
  });

  it('is unavailable with reason ai_charging_off when the app does not charge, defaulting to include tax', async () => {
    fake.charging = null;
    const view = await topUpView(ORG, NOW);
    expect(view.unavailable?.reason).toBe('ai_charging_off');
    expect(view.settings.maximumIncludesTax).toBe(true);
  });

  it('rethrows an error that is not a refusal', async () => {
    fake.provider = {
      get key(): string {
        throw new Error('boom');
      },
    };
    await expect(topUpView(ORG, NOW)).rejects.toThrow('boom');
  });
});

describe('topUpChargeable', () => {
  it('is true when the provider charges without the customer, without reading the price list', async () => {
    fake.chargesWithout = true;
    expect(await topUpChargeable()).toBe(true);
    expect(mockPriceBookVersionAt).not.toHaveBeenCalled();
  });

  it('is true when no price list is in force', async () => {
    mockPriceBookVersionAt.mockResolvedValue(null);
    expect(await topUpChargeable()).toBe(true);
  });

  it('is true when the price list sells no packs', async () => {
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [] } });
    expect(await topUpChargeable()).toBe(true);
  });

  it('is false when packs are on sale and the provider cannot charge without the customer', async () => {
    mockPriceBookVersionAt.mockResolvedValue({ content: { packs: [{ key: 'starter' }] } });
    expect(await topUpChargeable()).toBe(false);
  });
});

// ─── t-1229: a price rise, and the wording that says what it does ───────────

describe('topUpTerms: who is told of the maximum (t-1234)', () => {
  it('names the owners and anyone else who may make purchases', async () => {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(terms.text.split('\n\n')[2]).toMatch(
      /is not made, and the organisation’s owners, and anyone else who may make purchases for it, are told\.$/
    );
  });
});

describe('topUpTerms: the price paragraph follows the app’s topUpPriceRise (t-1229)', () => {
  const PAUSE =
    'The pack’s price can change. If it rises above this price, no top-up is charged: automatic top-up pauses until the new price is agreed to on the billing page. A price that stays the same or falls is charged as it is when each top-up is made.';
  const CHARGE =
    'The pack’s price can change. Each top-up is charged at the price in force when it is made, and never past the monthly maximum.';

  it('with nothing declared, says a rise pauses top-up, and promises no notice', async () => {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(terms.text.split('\n\n')[1]).toBe(PAUSE);
    expect(terms.text).not.toMatch(/told before/i);
  });

  it('says so too under an explicit pause', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'pause' };
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(terms.text.split('\n\n')[1]).toBe(PAUSE);
  });

  it('under charge, says each top-up is charged at the price in force, never past the maximum', async () => {
    const paused = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    const charged = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    expect(charged.text.split('\n\n')[1]).toBe(CHARGE);
    expect(charged.text).not.toMatch(/told before/i);
    // The wording is part of what is agreed: a different rule, a different digest.
    expect(charged.digest).not.toBe(paused.digest);
  });
});

describe('an app’s override of a terms paragraph (t-1229)', () => {
  const OVERRIDE =
    'Prices may change. We email every owner a week before a new price applies, and charge the new price from then.';

  beforeEach(() => {
    __resetAppMessagesForTests();
    appMessagesInit.run = () => {
      overridePlatformMessages('en', {
        admin: { billing: { topUp: { terms: { priceRisePause: OVERRIDE } } } },
      });
    };
  });

  afterEach(() => {
    appMessagesInit.run = () => {};
    __resetAppMessagesForTests();
  });

  it('is what topUpTerms returns, what the digest is made from, and what the consent stores', async () => {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    const paragraphs = terms.text.split('\n\n');
    expect(paragraphs[1]).toBe(OVERRIDE);
    expect(paragraphs).toHaveLength(5);
    expect(terms.digest).toBe(termsDigest('en', terms.text, SETTINGS));

    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });
    await setTopUp({
      orgId: ORG,
      userId: USER,
      settings: SETTINGS,
      locale: 'en',
      agreedDigest: terms.digest,
      now: NOW,
    });
    const stored = mockPrisma.topUpConsent.create.mock.calls[0][0] as { data: { text: string } };
    expect(stored.data.text).toBe(terms.text);
    expect(stored.data.text.split('\n\n')[1]).toBe(OVERRIDE);
  });

  it('refuses the digest of the platform’s own wording once the app rewords it', async () => {
    appMessagesInit.run = () => {};
    __resetAppMessagesForTests();
    const platform = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    appMessagesInit.run = () => {
      overridePlatformMessages('en', {
        admin: { billing: { topUp: { terms: { priceRisePause: OVERRIDE } } } },
      });
    };
    __resetAppMessagesForTests();
    const error = await refusal(
      setTopUp({
        orgId: ORG,
        userId: USER,
        settings: SETTINGS,
        locale: 'en',
        agreedDigest: platform.digest,
        now: NOW,
      })
    );
    expect(error.code).toBe('TERMS_CHANGED');
    expect(mockPrisma.topUpConsent.create).not.toHaveBeenCalled();
  });
});

describe('setTopUp: agreeing again lifts a price-rise pause, and only that (t-1229)', () => {
  async function agree(): Promise<void> {
    const terms = await topUpTerms(ORG, SETTINGS, 'en', NOW);
    await setTopUp({
      orgId: ORG,
      userId: USER,
      settings: SETTINGS,
      locale: 'en',
      agreedDigest: terms.digest,
      now: NOW,
    });
  }

  function written(): Record<string, unknown> {
    const call = mockPrisma.orgBillingAccount.update.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    return call.data;
  }

  it('writes a new consent at the price now, ends the old one, and clears the price-rise pause', async () => {
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpPausedAt: null,
      topUpMonthlyMaximumMinor: 5000n,
      topUpPriceRoseAt: new Date('2026-12-06T00:00:00.000Z'),
    });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ id: 'consent_old' });

    await agree();

    expect(mockPrisma.topUpConsent.update).toHaveBeenCalledWith({
      where: { id: 'consent_old' },
      data: { endedAt: NOW },
    });
    expect(mockPrisma.topUpConsent.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ priceMinor: 1000n }) })
    );
    expect(written()).toMatchObject({ topUpPriceRoseAt: null, topUpPausedAt: null });
  });

  it('keeps a declined card’s pause: agreeing again does not resume it', async () => {
    const declinedAt = new Date('2026-12-05T00:00:00.000Z');
    mockPrisma.billingPayment.findFirst.mockResolvedValue({ id: 'pay_1' });
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      topUpPausedAt: declinedAt,
      topUpMonthlyMaximumMinor: 5000n,
      topUpPriceRoseAt: new Date('2026-12-06T00:00:00.000Z'),
    });

    await agree();

    expect(written()).toMatchObject({ topUpPriceRoseAt: null, topUpPausedAt: declinedAt });
  });
});

describe('topUpView: paused for a price rise (t-1229)', () => {
  const ROSE_AT = new Date('2026-12-06T08:00:00.000Z');
  const ACCOUNT = {
    topUpEnabled: true,
    topUpThresholdMicros: 5_000_000n,
    topUpPackKey: 'starter',
    topUpMonthlyMaximumMinor: 5000n,
    topUpPausedAt: null,
    topUpDueAt: null,
    topUpMaximumNotifiedAt: null,
    topUpPriceRoseAt: ROSE_AT,
  };
  const CONSENT = {
    id: 'consent_1',
    agreedAt: NOW,
    userId: USER,
    text: 'terms',
    locale: 'en',
    packKey: 'starter',
    currency: 'usd',
    priceMinor: 800n,
  };

  it('is price_rose, with the price agreed and the price now in the consent’s currency', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);

    const view = await topUpView(ORG, NOW);

    expect(view.state).toBe('price_rose');
    expect(view.priceRise).toEqual({
      pausedAt: ROSE_AT,
      currency: 'usd',
      agreedMinor: 800n,
      currentMinor: 1000n,
      cause: 'price',
      packLabel: 'Starter',
    });
    // The consent is shown as agreed, without the columns the view reads it by.
    expect(view.consent).toEqual({
      id: 'consent_1',
      agreedAt: NOW,
      userId: USER,
      text: 'terms',
      locale: 'en',
    });
  });

  it('is price_rose before a declined pause, which shows once the price is agreed again', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      ...ACCOUNT,
      topUpPausedAt: new Date('2026-12-05T00:00:00.000Z'),
    });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    expect((await topUpView(ORG, NOW)).state).toBe('price_rose');
  });

  it('has no price now, and says why, when the pack has no price in the consent’s currency (t-1241)', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ ...CONSENT, currency: 'gbp' });
    const view = await topUpView(ORG, NOW);
    expect(view.priceRise).toMatchObject({
      currency: 'gbp',
      agreedMinor: 800n,
      currentMinor: null,
      cause: 'no_price',
    });
  });

  it('says the currency changed when the org is billed in another currency than the consent (t-1245)', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, currency: 'usd' });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ ...CONSENT, currency: 'eur' });
    const view = await topUpView(ORG, NOW);
    // EUR has a price in the list, but the org is billed in USD: the maximum
    // agreed in EUR cannot bound it. `currency` names the one agreed in.
    expect(view.state).toBe('price_rose');
    expect(view.priceRise).toEqual({
      pausedAt: ROSE_AT,
      currency: 'eur',
      agreedMinor: 800n,
      currentMinor: null,
      cause: 'currency',
      packLabel: 'Starter',
    });
  });

  it('prices the account’s currency when it has one, else the consent’s, as the job does (review round 3)', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, currency: null });
    // orgCurrency resolves to a default other than the consent's: the job compares the consent's.
    mockOrgCurrency.mockResolvedValue('eur');
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    const view = await topUpView(ORG, NOW);
    expect(view.priceRise).toMatchObject({ currency: 'usd', currentMinor: 1000n });

    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, currency: 'eur' });
    expect((await topUpView(ORG, NOW)).priceRise).toMatchObject({
      currentMinor: null,
      cause: 'currency',
    });
  });

  it('is not price_rose once the app’s rule is charge: the job charges it (review round 2)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('on');
    expect(view.priceRise).toBeNull();
  });

  it('is paused under charge too when the pack has left the price list, saying withdrawn (t-1241)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, topUpPackKey: 'gone' });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ ...CONSENT, packKey: 'gone' });
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('price_rose');
    expect(view.priceRise).toEqual({
      pausedAt: ROSE_AT,
      currency: 'usd',
      agreedMinor: 800n,
      currentMinor: null,
      cause: 'withdrawn',
      // Neither the list nor the consent's version names it: its key.
      packLabel: 'gone',
    });
  });

  it('under charge too, an account moved to a currency the pack is on sale in shows the currency pause (t-1245)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    // Agreed in GBP; the account's currency was fixed to USD since; the pack lists USD.
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, currency: 'usd' });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ ...CONSENT, currency: 'gbp' });
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('price_rose');
    expect(view.priceRise).toMatchObject({ currency: 'gbp', cause: 'currency' });
  });

  it('under charge, the same currency with no pause written is on, as before (t-1245)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      ...ACCOUNT,
      currency: 'usd',
      topUpPriceRoseAt: null,
    });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('on');
    expect(view.priceRise).toBeNull();
  });

  it.each([
    ['including tax becoming plus tax at the same price: tax', true, 800n, false, 'tax'],
    ['including tax becoming plus tax at a higher price: tax', true, 1000n, false, 'tax'],
    ['plus tax at a higher price: a price rise', false, 1000n, false, 'price'],
    ['no tax answer from the consent’s version: amounts alone', null, 1000n, false, 'price'],
  ] as const)(
    'says why it paused: %s (t-1241)',
    async (_label, agreedInclusive, nowMinor, nowInclusive, cause) => {
      setPricing({ usd: { ...USD, priceMinor: nowMinor, taxInclusive: nowInclusive } });
      mockPublishedVersion.mockResolvedValue(
        agreedInclusive === null
          ? null
          : {
              id: 'ver_0',
              content: {
                packs: [
                  {
                    key: 'starter',
                    prices: { usd: { ...USD, priceMinor: 800n, taxInclusive: agreedInclusive } },
                  },
                ],
              },
            }
      );
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
      mockPrisma.topUpConsent.findFirst.mockResolvedValue({
        ...CONSENT,
        priceBookVersionId: 'ver_0',
      });
      const view = await topUpView(ORG, NOW);
      expect(view.priceRise).toMatchObject({ currentMinor: nowMinor, cause });
      if (agreedInclusive !== null) expect(mockPublishedVersion).toHaveBeenCalledWith('ver_0');
    }
  );

  it('has no price rise in any other state', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      ...ACCOUNT,
      topUpPriceRoseAt: null,
    });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('on');
    expect(view.priceRise).toBeNull();
  });
});

// ─── t-1246: the currency pause before the job writes it, and one currency a month ──

describe('topUpView: the currency pause before the job has written it (t-1246)', () => {
  const ACCOUNT = {
    topUpEnabled: true,
    topUpThresholdMicros: 5_000_000n,
    topUpPackKey: 'starter',
    topUpMonthlyMaximumMinor: 5000n,
    topUpPausedAt: null,
    topUpDueAt: null,
    topUpMaximumNotifiedAt: null,
    // The job has not reached it yet: no pause written.
    topUpPriceRoseAt: null,
    currency: 'usd',
  };
  const CONSENT = {
    id: 'consent_1',
    agreedAt: NOW,
    userId: USER,
    text: 'terms',
    locale: 'en',
    packKey: 'starter',
    currency: 'gbp',
    priceMinor: 800n,
    priceBookVersionId: 'ver_0',
    maximumIncludesTax: true,
  };

  it.each(['pause', 'charge'] as const)(
    'under %s: consent in GBP, account in USD, nothing written: the currency pause, with no date',
    async (rule) => {
      fake.charging = { ...(fake.charging as object), topUpPriceRise: rule };
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
      mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);

      const view = await topUpView(ORG, NOW);

      expect(view.state).toBe('price_rose');
      expect(view.priceRise).toEqual({
        pausedAt: null,
        currency: 'gbp',
        agreedMinor: 800n,
        currentMinor: null,
        cause: 'currency',
        packLabel: 'Starter',
      });
      expect(view.currency).toBe('usd');
      // A page read writes nothing: the job writes the pause, once.
      expect(mockPrisma.orgBillingAccount.update).not.toHaveBeenCalled();
      expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
    }
  );

  it('keeps the date the job wrote once it has paused', async () => {
    const at = new Date('2026-12-06T08:00:00.000Z');
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, topUpPriceRoseAt: at });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    expect((await topUpView(ORG, NOW)).priceRise).toMatchObject({
      pausedAt: at,
      cause: 'currency',
    });
  });

  it('shows the currency pause ahead of a card pause and the month’s maximum, which agreeing again does not lift', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      ...ACCOUNT,
      topUpPausedAt: new Date('2026-12-05T00:00:00.000Z'),
      topUpMaximumNotifiedAt: new Date('2026-12-01T00:00:00.000Z'),
    });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    expect((await topUpView(ORG, NOW)).state).toBe('price_rose');
  });

  it('a charge already with the provider is still shown first', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    mockPrisma.billingPayment.findFirst.mockResolvedValue({
      id: 'pay_1',
      status: 'PENDING',
      createdAt: NOW,
    });
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('in_flight');
    expect(view.priceRise).toBeNull();
  });

  it.each(['pause', 'charge'] as const)(
    'under %s: the same currency with nothing written is on, as before',
    async (rule) => {
      fake.charging = { ...(fake.charging as object), topUpPriceRise: rule };
      mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
      mockPrisma.topUpConsent.findFirst.mockResolvedValue({ ...CONSENT, currency: 'usd' });
      const view = await topUpView(ORG, NOW);
      expect(view.state).toBe('on');
      expect(view.priceRise).toBeNull();
    }
  );

  it('an account with no currency fixed yet is not a currency change', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, currency: null });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    expect((await topUpView(ORG, NOW)).state).toBe('on');
  });

  it('is off, with no pause shown, when top-up is off', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, topUpEnabled: false });
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('off');
    expect(view.priceRise).toBeNull();
  });
});

describe('topUpView: the month counts only the consent’s currency (t-1246)', () => {
  const ACCOUNT = {
    topUpEnabled: true,
    topUpThresholdMicros: 5_000_000n,
    topUpPackKey: 'starter',
    topUpMonthlyMaximumMinor: 20_000n,
    topUpPausedAt: null,
    topUpDueAt: null,
    topUpMaximumNotifiedAt: null,
    topUpPriceRoseAt: null,
    currency: 'usd',
  };
  const CONSENT = {
    id: 'consent_2',
    agreedAt: NOW,
    userId: USER,
    text: 'terms',
    locale: 'en',
    packKey: 'starter',
    currency: 'usd',
    priceMinor: 1000n,
    priceBookVersionId: 'ver_1',
    maximumIncludesTax: false,
  };
  /** This month's top-ups, in two currencies; the mock answers the query's `where` as the database would. */
  const ROWS = [
    {
      currency: 'gbp',
      expectedMinor: 12_000n,
      taxInclusive: true,
      amountMinor: 12_000n,
      taxMinor: 0n,
    },
    {
      currency: 'usd',
      expectedMinor: 1300n,
      taxInclusive: false,
      amountMinor: 1300n,
      taxMinor: 0n,
    },
  ];
  beforeEach(() => {
    mockPrisma.billingPayment.findMany.mockImplementation(
      async (args: { where: { currency?: string } }) =>
        ROWS.filter((r) => args.where.currency === undefined || r.currency === args.where.currency)
    );
  });

  it('GBP top-ups earlier this month count nothing against a USD maximum agreed since', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    mockPrisma.billingPayment.findMany.mockImplementation(
      async (args: { where: { currency?: string } }) =>
        ROWS.filter(
          (r) =>
            r.currency === 'gbp' &&
            (args.where.currency === undefined || r.currency === args.where.currency)
        )
    );
    const view = await topUpView(ORG, NOW);
    expect(view.month.chargedMinor).toBe(0n);
    expect(view.state).toBe('on');
  });

  it('counts the consent’s currency only, never the sum of both', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue(CONSENT);
    expect((await topUpView(ORG, NOW)).month.chargedMinor).toBe(1300n);
  });

  it('while paused for the currency, counts in the consent’s currency, which the maximum is in', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(ACCOUNT);
    mockPrisma.topUpConsent.findFirst.mockResolvedValue({ ...CONSENT, currency: 'gbp' });
    const view = await topUpView(ORG, NOW);
    expect(view.state).toBe('price_rose');
    expect(view.month.chargedMinor).toBe(12_000n);
  });

  it('with no currency to count in, counts nothing and reads no payments', async () => {
    provider.key = 'paddle';
    provider.capabilities = undefined;
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ ...ACCOUNT, currency: null });
    const view = await topUpView(ORG, NOW);
    expect(view.month.chargedMinor).toBe(0n);
    expect(mockPrisma.billingPayment.findMany).not.toHaveBeenCalled();
  });
});

describe('the pack’s price against the consent’s (t-1241)', () => {
  const at = (priceMinor: bigint, taxInclusive: boolean) => ({ priceMinor, taxInclusive });

  it.each([
    ['including tax → plus tax, same amount', true, at(1000n, false), 'tax'],
    ['including tax → plus tax, higher amount', true, at(1100n, false), 'tax'],
    ['including tax → plus tax, lower amount', true, at(900n, false), null],
    ['plus tax → including tax, same amount', false, at(1000n, true), null],
    ['plus tax → including tax, lower amount', false, at(900n, true), null],
    ['plus tax → including tax, higher amount', false, at(1100n, true), 'price'],
    ['no switch, higher amount', false, at(1100n, false), 'price'],
    ['no switch, same amount', true, at(1000n, true), null],
    ['tax unknown, same amount plus tax', null, at(1000n, false), null],
    ['tax unknown, higher amount', null, at(1001n, false), 'price'],
  ] as const)('%s', (_label, agreedInclusive, now, want) => {
    expect(priceRise({ priceMinor: 1000n, taxInclusive: agreedInclusive }, now)).toBe(want);
  });

  it('says a pack has left the list, is listed with no price in the currency, or is on sale', () => {
    const version = {
      id: 'v',
      number: 1,
      effectiveFrom: NOW,
      content: { packs: [{ key: 'starter', prices: { usd: USD } }] },
    } as unknown as Parameters<typeof packGone>[0];
    expect(packGone(version, 'gone', 'usd')).toBe('withdrawn');
    expect(packGone(version, 'starter', 'gbp')).toBe('no_price');
    expect(packGone(version, 'starter', 'usd')).toBeNull();
    expect(packGone(null, 'starter', 'usd')).toBe('withdrawn');
  });
});
