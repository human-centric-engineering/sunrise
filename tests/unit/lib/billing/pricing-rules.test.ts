/**
 * Unit Tests: what a cost row is charged (§144 t-1215)
 *
 * The real rules and the real `priceAiCall()`; the org's resolved pricing is
 * built here (its resolution from versions and terms is pinned in
 * `price-book.test.ts`), and the app's choice goes through the real billing
 * init gate from a mocked `lib/app/billing.ts`. Pins: the spec's two worked
 * examples to the micro; each rule's arithmetic, including a sub-cent call,
 * cache tokens, the parts that are not tokens, a model with no rate with and
 * without a fallback, and a row nobody could price; the calls never charged;
 * an app's rule, and one that throws or answers nonsense; and rounding.
 *
 * @see lib/billing/pricing-rules.ts
 * @see .context/billing/prepaid-balances.md#pricing-rules
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/env', () => ({ env: { TENANCY_MODE: 'multi' } }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

const mockResolve = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  resolveOrgPricing: mockResolve,
}));

import { initAppBilling } from '@/lib/app/billing';
import {
  registerPricingRule,
  setAiCharging,
  type AiChargingDefinition,
  type AiCostRow,
  type PricingRuleInput,
} from '@/lib/billing/ai-charging';
import { __resetBillingPlansForTests, aiCharging } from '@/lib/billing/plans';
import type { OrgPricing } from '@/lib/billing/price-book';
import {
  AiPricingError,
  chargeCostPlusMarkup,
  chargePerNativeToken,
  divideRoundHalfUp,
  priceAiCall,
  priceUnder,
  toMicroUsd,
} from '@/lib/billing/pricing-rules';
import { __resetEntitlementRegistryForTests } from '@/lib/tenancy/entitlements';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { emptyPriceBookContent, type PriceBookContent } from '@/lib/validations/price-book';
import { logger } from '@/lib/logging';

const ORG = 'cmorg000000000000000other';
const AT = new Date('2027-01-15T12:00:00Z');

function cost(overrides: Partial<AiCostRow> = {}): AiCostRow {
  return {
    model: 'claude-sonnet-5-5',
    provider: 'anthropic',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputCostUsd: 0,
    outputCostUsd: 0,
    totalCostUsd: 0,
    isLocal: false,
    ownKey: false,
    operation: 'chat',
    metadata: null,
    ...overrides,
  };
}

/** ConQuest's version 1 (the spec's first worked example). */
function conquestContent(): PriceBookContent {
  return {
    ...emptyPriceBookContent(),
    microsPerUsd: { unit: 100_000_000n },
    tiers: [
      { key: 'standard', label: 'Standard', markupBps: 3000 },
      { key: 'partner', label: 'Partner', markupBps: 1500 },
    ],
    defaultTier: 'standard',
  };
}

/** The money, per-token version (the spec's second worked example). */
function perTokenContent(): PriceBookContent {
  return {
    ...emptyPriceBookContent(),
    microsPerUsd: { gbp: 790_000n },
    tiers: [{ key: 'standard', label: 'Standard', markupBps: 0 }],
    defaultTier: 'standard',
    fallbackMarkupBps: 2000,
    tokenRates: {
      'claude-sonnet-5-5': {
        gbp: { input: 2_800_000n, output: 14_000_000n, cacheRead: 280_000n },
      },
    },
  };
}

function pricing(content: PriceBookContent, overrides: Partial<OrgPricing> = {}): OrgPricing {
  const tier = content.tiers.find((t) => t.key === content.defaultTier);
  return {
    version: { id: 'cmversion0000000000000001', number: 1, effectiveFrom: AT, content },
    lateVersion: false,
    pinned: false,
    tierKey: tier?.key ?? 'standard',
    missingTierKey: null,
    markupBps: tier?.markupBps ?? 0,
    markupOverridden: false,
    ownKeyFeeBps: content.ownKeyFeeBps,
    ...overrides,
  };
}

function charges(definition: AiChargingDefinition, extra?: () => void) {
  vi.mocked(initAppBilling).mockImplementation(() => {
    extra?.();
    setAiCharging(definition);
  });
  const charging = aiCharging();
  if (!charging) throw new Error('the test app chose no way to charge');
  return charging;
}

const CONQUEST: AiChargingDefinition = {
  way: 'prepaid_unit',
  unit: { key: 'credits', singular: 'credit', plural: 'ConQuest Credits' },
  currencies: ['gbp', 'usd'],
  rule: 'cost_plus_markup',
  reserveMicros: 5_000_000n,
};
const MONEY_PER_TOKEN: AiChargingDefinition = {
  way: 'prepaid_money',
  currencies: ['gbp'],
  rule: 'per_native_token',
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetEntitlementRegistryForTests();
  __resetBillingPlansForTests();
  vi.mocked(initAppBilling).mockImplementation(() => {});
});

describe('the one float, and rounding', () => {
  it('turns dollars into whole micro-dollars once, rounding to nearest', () => {
    expect(toMicroUsd(0.0421)).toBe(42_100n);
    expect(toMicroUsd(0.0000004)).toBe(0n);
    expect(toMicroUsd(0.0000005)).toBe(1n);
    // 0.1 + 0.2 is 0.30000000000000004 as a float: still 300,000 micro-dollars.
    expect(toMicroUsd(0.1 + 0.2)).toBe(300_000n);
  });

  it('answers zero, and says so, for an amount that is not a dollar figure', () => {
    expect(toMicroUsd(Number.NaN)).toBe(0n);
    expect(toMicroUsd(-0.5)).toBe(0n);
    expect(toMicroUsd(Number.POSITIVE_INFINITY)).toBe(0n);
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it('rounds half up, and only at the half', () => {
    expect(divideRoundHalfUp(5n, 10n)).toBe(1n);
    expect(divideRoundHalfUp(4n, 10n)).toBe(0n);
    expect(divideRoundHalfUp(15n, 10n)).toBe(2n);
    expect(divideRoundHalfUp(14n, 10n)).toBe(1n);
    expect(divideRoundHalfUp(0n, 7n)).toBe(0n);
  });
});

describe('the spec’s worked examples, to the micro', () => {
  it('ConQuest: a $0.0421 chat turn on the standard tier is 5,473,000 micros', () => {
    const charge = priceUnder(charges(CONQUEST), pricing(conquestContent()), {
      orgId: ORG,
      cost: cost({ totalCostUsd: 0.0421, inputCostUsd: 0.03, outputCostUsd: 0.0121 }),
    });
    expect(charge).toEqual({
      chargeMicros: 5_473_000n,
      notCharged: null,
      ruleKey: 'cost_plus_markup',
      priceBookVersionId: 'cmversion0000000000000001',
      tierKey: 'standard',
      markupBps: 3000,
      usedFallback: false,
      lateVersion: false,
      balanceKey: 'unit',
    });
  });

  it('a money balance per token: 12,000 uncached, 30,000 cache-read and 1,500 output tokens are 63,000 micros', () => {
    const charge = priceUnder(charges(MONEY_PER_TOKEN), pricing(perTokenContent()), {
      orgId: ORG,
      // inputTokens counts the cached ones too.
      cost: cost({
        inputTokens: 42_000,
        cacheReadTokens: 30_000,
        outputTokens: 1_500,
        inputCostUsd: 0.0456,
        outputCostUsd: 0.0225,
        totalCostUsd: 0.0681,
      }),
    });
    expect(charge).toMatchObject({
      chargeMicros: 63_000n,
      notCharged: null,
      ruleKey: 'per_native_token',
      usedFallback: false,
      markupBps: null,
      balanceKey: 'gbp',
    });
  });

  it('…and a $0.0100 call on a model with no rate is 9,480 micros at the fallback markup', () => {
    const charge = priceUnder(charges(MONEY_PER_TOKEN), pricing(perTokenContent()), {
      orgId: ORG,
      cost: cost({ model: 'brand-new-model', totalCostUsd: 0.01, inputTokens: 900 }),
    });
    expect(charge).toMatchObject({
      chargeMicros: 9_480n,
      notCharged: null,
      usedFallback: true,
      markupBps: 2000,
    });
  });
});

describe('cost plus markup', () => {
  const terms = { markupBps: 3000, balanceKey: 'unit' };

  it('charges a sub-cent call to the micro, rounding half up once', () => {
    // $0.000123 × 1.3 × 100,000,000 ÷ 10⁶ = 15,990 micros exactly.
    expect(
      chargeCostPlusMarkup(cost({ totalCostUsd: 0.000123 }), terms, conquestContent()).chargeMicros
    ).toBe(15_990n);
    // 1 micro-dollar × 10,000 × 400,000 ÷ 10¹⁰ = 0.4 micros: rounds to zero.
    expect(
      chargeCostPlusMarkup(
        cost({ totalCostUsd: 0.000001 }),
        { markupBps: 0, balanceKey: 'gbp' },
        { ...conquestContent(), microsPerUsd: { gbp: 400_000n } }
      ).chargeMicros
    ).toBe(0n);
    // 5 micro-dollars × 1.0 × 100,000 ÷ 10⁶ = 0.5 micros: rounds up to 1.
    expect(
      chargeCostPlusMarkup(
        cost({ totalCostUsd: 0.000005 }),
        { markupBps: 0, balanceKey: 'unit' },
        { ...conquestContent(), microsPerUsd: { unit: 100_000n } }
      ).chargeMicros
    ).toBe(1n);
  });

  it('applies the markup it is given: the partner tier is cheaper', () => {
    const standard = chargeCostPlusMarkup(cost({ totalCostUsd: 1 }), terms, conquestContent());
    const partner = chargeCostPlusMarkup(
      cost({ totalCostUsd: 1 }),
      { markupBps: 1500, balanceKey: 'unit' },
      conquestContent()
    );
    expect(standard.chargeMicros).toBe(130_000_000n);
    expect(partner.chargeMicros).toBe(115_000_000n);
    expect(partner.markupBps).toBe(1500);
  });

  it('charges a row nobody could price on what it carries, and marks it when that is nothing', () => {
    const unknown = { pricing: 'unknown' };
    expect(
      chargeCostPlusMarkup(cost({ metadata: unknown }), terms, conquestContent())
    ).toMatchObject({ chargeMicros: 0n, notCharged: 'unpriced_cost' });
    // Its web searches still cost something, so that is charged.
    expect(
      chargeCostPlusMarkup(
        cost({ metadata: unknown, totalCostUsd: 0.01 }),
        terms,
        conquestContent()
      )
    ).toMatchObject({ chargeMicros: 1_300_000n, notCharged: null });
    // A priced row whose charge rounds to zero is not unpriced.
    expect(chargeCostPlusMarkup(cost(), terms, conquestContent()).notCharged).toBeNull();
  });

  it('refuses to invent a charge when the version has no conversion for the balance', () => {
    expect(
      chargeCostPlusMarkup(
        cost({ totalCostUsd: 1 }),
        { markupBps: 3000, balanceKey: 'eur' },
        conquestContent()
      )
    ).toEqual({
      chargeMicros: 0n,
      notCharged: 'refused_unpriced',
      markupBps: null,
      usedFallback: false,
    });
  });
});

describe('per native token', () => {
  const gbp = { balanceKey: 'gbp' };

  it('charges cache reads at their rate, and cache writes at the input rate when the version gives none', () => {
    const charge = chargePerNativeToken(
      cost({ inputTokens: 1_000, cacheReadTokens: 400, cacheWriteTokens: 100 }),
      gbp,
      perTokenContent()
    );
    // 500 uncached × 2.8 + 400 × 0.28 + 100 × 2.8 = 1,400 + 112 + 280.
    expect(charge.chargeMicros).toBe(1_792n);
  });

  it('charges no more cached tokens than the call had input, clamped as the cost tracker clamps', () => {
    // Over-reported writes: 1,000 input, 800 read, 800 written. Reads take
    // 800, writes the 200 left, uncached nothing.
    const charge = chargePerNativeToken(
      cost({ inputTokens: 1_000, cacheReadTokens: 800, cacheWriteTokens: 800 }),
      gbp,
      perTokenContent()
    );
    // 800 × 0.28 + 200 × 2.8 = 224 + 560.
    expect(charge.chargeMicros).toBe(784n);
  });

  it('finds no other part on a call whose token costs make up its total, however they round', () => {
    // Each of these rounds up on its own (1 + 1 against a total of 3): only
    // subtracting first shows there is nothing that is not tokens.
    const charge = chargePerNativeToken(
      cost({
        inputTokens: 1,
        outputTokens: 1,
        inputCostUsd: 0.0000014,
        outputCostUsd: 0.0000014,
        totalCostUsd: 0.0000028,
      }),
      gbp,
      perTokenContent()
    );
    // 1 input × 2.8 + 1 output × 14 = 16.8 micros, and nothing else.
    expect(charge).toMatchObject({ chargeMicros: 17n, usedFallback: false, markupBps: null });
  });

  it('never charges a cached token twice, nor counts below zero uncached', () => {
    // A provider that reports more cached than input: reads are clamped to
    // the 100 input tokens, and uncached is zero, not negative.
    const charge = chargePerNativeToken(
      cost({ inputTokens: 100, cacheReadTokens: 1_000 }),
      gbp,
      perTokenContent()
    );
    expect(charge.chargeMicros).toBe(28n);
  });

  it('charges the parts that are not tokens at cost plus the fallback, in one rounding', () => {
    // Tokens: 1,000 output × 14 = 14,000 micros. Other: $0.01 of web searches
    // → 10,000 × 12,000 × 790,000 ÷ 10¹⁰ = 9,480 micros.
    const charge = chargePerNativeToken(
      cost({ outputTokens: 1_000, outputCostUsd: 0.015, totalCostUsd: 0.025 }),
      gbp,
      perTokenContent()
    );
    expect(charge).toMatchObject({ chargeMicros: 23_480n, usedFallback: true, markupBps: 2000 });
  });

  it('rounds the token part and the other part once, together, not each on its own', () => {
    // Tokens: 1 output × 400,000 ÷ 10⁶ = 0.4 micros. Other: 1 micro-dollar ×
    // 12,000 × 333,334 ÷ 10¹⁰ = 0.4000008 micros. Together 0.8 → 1; rounding
    // each on its own would give 0 + 0.
    const content: PriceBookContent = {
      ...perTokenContent(),
      microsPerUsd: { gbp: 333_334n },
      tokenRates: { 'claude-sonnet-5-5': { gbp: { input: 0n, output: 400_000n } } },
    };
    const charge = chargePerNativeToken(
      cost({ outputTokens: 1, totalCostUsd: 0.000001 }),
      gbp,
      content
    );
    expect(charge.chargeMicros).toBe(1n);
  });

  it('charges an attachment or transcription fee on a rated model at the fallback, though it sits in inputCostUsd', () => {
    // A vision row: no tokens, the whole $0.03 fee as inputCostUsd →
    // 30,000 × 12,000 × 790,000 ÷ 10¹⁰ = 28,440 micros.
    const charge = chargePerNativeToken(
      cost({ operation: 'vision', inputCostUsd: 0.03, totalCostUsd: 0.03 }),
      gbp,
      perTokenContent()
    );
    expect(charge).toMatchObject({ chargeMicros: 28_440n, usedFallback: true, markupBps: 2000 });
  });

  it('charges the other parts nothing, and refuses nothing, on a rated model with no fallback', () => {
    const content = { ...perTokenContent(), fallbackMarkupBps: null };
    const charge = chargePerNativeToken(
      cost({ outputTokens: 1_000, outputCostUsd: 0.015, totalCostUsd: 0.025 }),
      gbp,
      content
    );
    expect(charge).toMatchObject({ chargeMicros: 14_000n, notCharged: null, usedFallback: false });
  });

  it('refuses a model with no rate when the version has no fallback', () => {
    const content = { ...perTokenContent(), fallbackMarkupBps: null };
    expect(
      chargePerNativeToken(cost({ model: 'brand-new-model', totalCostUsd: 0.01 }), gbp, content)
    ).toMatchObject({ chargeMicros: 0n, notCharged: 'refused_unpriced' });
  });

  it('treats a rate in another balance key as no rate', () => {
    expect(
      chargePerNativeToken(
        cost({ outputTokens: 10, totalCostUsd: 0.01 }),
        { balanceKey: 'usd' },
        {
          ...perTokenContent(),
          microsPerUsd: { usd: 1_000_000n },
        }
      )
    ).toMatchObject({ usedFallback: true, chargeMicros: 12_000n });
  });

  it('charges an unpriced row its tokens at the rate, and marks one that comes to nothing', () => {
    const unknown = { pricing: 'unknown' };
    expect(
      chargePerNativeToken(cost({ metadata: unknown, outputTokens: 1_000 }), gbp, perTokenContent())
    ).toMatchObject({ chargeMicros: 14_000n, notCharged: null });
    expect(chargePerNativeToken(cost({ metadata: unknown }), gbp, perTokenContent())).toMatchObject(
      { chargeMicros: 0n, notCharged: 'unpriced_cost' }
    );
  });
});

describe('calls never charged', () => {
  it('a local call, whatever it cost', () => {
    const charge = priceUnder(charges(CONQUEST), pricing(conquestContent()), {
      orgId: ORG,
      cost: cost({ isLocal: true, totalCostUsd: 5 }),
    });
    expect(charge).toMatchObject({ chargeMicros: 0n, notCharged: 'local' });
  });

  it('a call for an exempt org: the install org by default', () => {
    const charge = priceUnder(charges(CONQUEST), pricing(conquestContent()), {
      orgId: INSTALL_ORG_ID,
      cost: cost({ totalCostUsd: 5 }),
    });
    expect(charge).toMatchObject({ chargeMicros: 0n, notCharged: 'exempt' });
  });

  it('prices an exempt org’s call as charged when the caller decided it when the call was made (t-1235)', () => {
    const exempt = vi.fn(() => true);
    const charge = priceUnder(charges({ ...CONQUEST, exempt }), pricing(conquestContent()), {
      orgId: INSTALL_ORG_ID,
      cost: cost({ totalCostUsd: 1 }),
      askExempt: false,
    });
    expect(charge).toMatchObject({ chargeMicros: 130_000_000n, notCharged: null });
    expect(exempt).not.toHaveBeenCalled();
  });

  it('charges the org when the app’s exempt() throws, and logs it', () => {
    const charge = priceUnder(
      charges({
        ...CONQUEST,
        exempt: () => {
          throw new Error('exempt broke');
        },
      }),
      pricing(conquestContent()),
      { orgId: INSTALL_ORG_ID, cost: cost({ totalCostUsd: 1 }) }
    );
    expect(charge).toMatchObject({ chargeMicros: 130_000_000n, notCharged: null });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('exempt() threw'),
      expect.objectContaining({ orgId: INSTALL_ORG_ID })
    );
  });

  it('a call on the org’s own key, when the app charges no fee', () => {
    const charge = priceUnder(charges(CONQUEST), pricing(conquestContent()), {
      orgId: ORG,
      cost: cost({ ownKey: true, totalCostUsd: 1 }),
    });
    expect(charge).toMatchObject({ chargeMicros: 0n, notCharged: 'own_key' });
  });

  it('charges an own-key call the fee rate, converted as cost plus markup converts', () => {
    const content = { ...conquestContent(), ownKeyFeeBps: 500 };
    const charge = priceUnder(charges({ ...CONQUEST, ownKeyFee: true }), pricing(content), {
      orgId: ORG,
      cost: cost({ ownKey: true, totalCostUsd: 1 }),
    });
    // $1 × 5% × 100,000,000 ÷ 10⁶ = 5,000,000 micros: a fee, not the cost marked up.
    expect(charge).toMatchObject({ chargeMicros: 5_000_000n, notCharged: null, markupBps: 500 });
  });

  it('uses the org’s own-key fee override over the version’s', () => {
    const content = { ...conquestContent(), ownKeyFeeBps: 500 };
    const charge = priceUnder(
      charges({ ...CONQUEST, ownKeyFee: true }),
      pricing(content, { ownKeyFeeBps: 100 }),
      { orgId: ORG, cost: cost({ ownKey: true, totalCostUsd: 1 }) }
    );
    expect(charge.chargeMicros).toBe(1_000_000n);
  });

  it('an own-key call when the org’s version has no fee rate', () => {
    const charge = priceUnder(
      charges({ ...CONQUEST, ownKeyFee: true }),
      pricing(conquestContent()),
      { orgId: ORG, cost: cost({ ownKey: true, totalCostUsd: 1 }) }
    );
    expect(charge).toMatchObject({ chargeMicros: 0n, notCharged: 'own_key' });
  });
});

describe('the org’s terms', () => {
  it('prices at the markup it resolved, so an override takes effect', () => {
    const charge = priceUnder(
      charges(CONQUEST),
      pricing(conquestContent(), { markupBps: 1000, markupOverridden: true }),
      { orgId: ORG, cost: cost({ totalCostUsd: 1 }) }
    );
    expect(charge).toMatchObject({ chargeMicros: 110_000_000n, markupBps: 1000 });
  });

  it('prices a money way in the currency it is given, else the app’s first', () => {
    const content = { ...conquestContent(), microsPerUsd: { gbp: 790_000n, usd: 1_000_000n } };
    const charging = charges({
      way: 'prepaid_money',
      currencies: ['gbp', 'usd'],
      rule: 'cost_plus_markup',
    });
    const usd = priceUnder(charging, pricing(content), {
      orgId: ORG,
      cost: cost({ totalCostUsd: 1 }),
      currency: 'usd',
    });
    const first = priceUnder(charging, pricing(content), {
      orgId: ORG,
      cost: cost({ totalCostUsd: 1 }),
    });
    expect(usd).toMatchObject({ balanceKey: 'usd', chargeMicros: 1_300_000n });
    expect(first).toMatchObject({ balanceKey: 'gbp', chargeMicros: 1_027_000n });
  });

  it('carries a late version through to the charge', () => {
    const charge = priceUnder(
      charges(CONQUEST),
      pricing(conquestContent(), { lateVersion: true }),
      {
        orgId: ORG,
        cost: cost({ totalCostUsd: 1 }),
      }
    );
    expect(charge.lateVersion).toBe(true);
  });
});

describe('a rule of the app’s own', () => {
  function withRule(price: (input: PricingRuleInput) => { chargeMicros: bigint }) {
    return charges({ ...CONQUEST, rule: 'per_document' }, () =>
      registerPricingRule({ key: 'per_document', price })
    );
  }

  it('charges what the rule answers, handing it the cost, the terms and the version', () => {
    const price = vi.fn(() => ({ chargeMicros: 250_000n }));
    const charge = priceUnder(withRule(price), pricing(conquestContent()), {
      orgId: ORG,
      cost: cost({ totalCostUsd: 1 }),
    });
    expect(charge).toMatchObject({
      chargeMicros: 250_000n,
      ruleKey: 'per_document',
      notCharged: null,
    });
    expect(price).toHaveBeenCalledWith({
      cost: expect.objectContaining({ totalCostUsd: 1 }),
      terms: {
        tierKey: 'standard',
        markupBps: 3000,
        ownKeyFeeBps: null,
        balanceKey: 'unit',
        pinned: false,
      },
      version: expect.objectContaining({ id: 'cmversion0000000000000001', number: 1 }),
    });
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('rule broke');
      },
    ],
    ['answers a negative', () => ({ chargeMicros: -1n })],
    [
      'answers a number, not a bigint',
      () => ({ chargeMicros: 250_000 }) as unknown as { chargeMicros: bigint },
    ],
    ['answers nothing', () => undefined as unknown as { chargeMicros: bigint }],
  ])(
    'prices by cost plus markup instead when the rule %s, and records that rule',
    (_label, price) => {
      const charge = priceUnder(withRule(price), pricing(conquestContent()), {
        orgId: ORG,
        cost: cost({ totalCostUsd: 1 }),
      });
      expect(charge).toMatchObject({
        chargeMicros: 130_000_000n,
        ruleKey: 'cost_plus_markup',
        markupBps: 3000,
      });
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('priced by cost plus markup'),
        expect.objectContaining({ ruleKey: 'per_document', orgId: ORG })
      );
    }
  );

  it('does not run the rule for a call never charged', () => {
    const price = vi.fn(() => ({ chargeMicros: 250_000n }));
    priceUnder(withRule(price), pricing(conquestContent()), {
      orgId: ORG,
      cost: cost({ isLocal: true }),
    });
    expect(price).not.toHaveBeenCalled();
  });
});

describe('priceAiCall', () => {
  it('refuses when the app chose no way to charge, without reading the org', async () => {
    await expect(priceAiCall({ orgId: ORG, at: AT, cost: cost() })).rejects.toMatchObject({
      code: 'ai_charging_off',
    });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it('refuses when no version has been published', async () => {
    charges(CONQUEST);
    mockResolve.mockResolvedValueOnce(null);
    const error = await priceAiCall({ orgId: ORG, at: AT, cost: cost() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiPricingError);
    expect(error).toMatchObject({ code: 'no_price_book' });
  });

  it('resolves the org’s pricing at the cost row’s date, and prices by it', async () => {
    charges(CONQUEST);
    mockResolve.mockResolvedValueOnce(pricing(conquestContent()));
    const charge = await priceAiCall({ orgId: ORG, at: AT, cost: cost({ totalCostUsd: 0.0421 }) });
    expect(mockResolve).toHaveBeenCalledWith(ORG, AT);
    expect(charge.chargeMicros).toBe(5_473_000n);
  });
});
