/**
 * Unit Tests: choosing how AI use is charged, and an app's pricing rules
 * (§144 t-1215)
 *
 * The real registration (`lib/billing/ai-charging.ts`), read through the real
 * billing init gate (`lib/billing/plans.ts`); the app's init comes from a
 * mocked `lib/app/billing.ts`. Pins: at rest nothing is chosen; what a choice
 * holds and its defaults; each refused shape; that the choice and the rules
 * are rolled back with everything else when the init throws; and that a
 * rule must be registered before the choice names it.
 *
 * @see lib/billing/ai-charging.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

import { initAppBilling } from '@/lib/app/billing';
import {
  DEFAULT_WAITING_CHARGE_ALERT_MINUTES,
  MAX_WAITING_CHARGE_ALERT_MINUTES,
  TOP_UP_PRICE_RISE_RULES,
  registerPricingRule,
  setAiCharging,
  refundDecisionOf,
  topUpPriceRiseOf,
  waitingChargeAlertMsOf,
  type AiCharging,
  type AiChargingDefinition,
} from '@/lib/billing/ai-charging';
import { defaultRefundDecision } from '@/lib/billing/balance/refund-rule';
import {
  __resetBillingPlansForTests,
  aiCharging,
  billingPlansFailed,
  pricingRuleOf,
  registeredPlans,
  registeredPricingRules,
  registerPlan,
} from '@/lib/billing/plans';
import { __resetEntitlementRegistryForTests } from '@/lib/tenancy/entitlements';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { logger } from '@/lib/logging';

const CREDITS: AiChargingDefinition = {
  way: 'prepaid_unit',
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp', 'usd'],
  rule: 'cost_plus_markup',
};

const perDocument = () => ({ chargeMicros: 250_000n });

function appRegisters(body: () => void) {
  vi.mocked(initAppBilling).mockImplementation(body);
}

/** The message `setAiCharging(definition)` throws, read through the gate. */
function refusal(definition: unknown): string {
  let message = '';
  appRegisters(() => {
    try {
      // Deliberately unchecked: an init written in JavaScript can pass anything.
      setAiCharging(definition as AiChargingDefinition);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
      throw error;
    }
  });
  expect(aiCharging()).toBeNull();
  return message;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetEntitlementRegistryForTests();
  __resetBillingPlansForTests();
  vi.mocked(initAppBilling).mockImplementation(() => {});
});

describe('at rest', () => {
  it('chooses nothing and registers no rule when the app calls neither', () => {
    expect(aiCharging()).toBeNull();
    expect(registeredPricingRules()).toEqual([]);
    expect(pricingRuleOf('cost_plus_markup')).toBeUndefined();
    expect(billingPlansFailed()).toBe(false);
  });
});

describe('setAiCharging', () => {
  it('holds the choice with its defaults filled in, and runs the init lazily on the first read', () => {
    appRegisters(() => setAiCharging(CREDITS));
    expect(initAppBilling).not.toHaveBeenCalled();

    const charging = aiCharging();
    expect(initAppBilling).toHaveBeenCalledTimes(1);
    expect(charging).toMatchObject({
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp', 'usd'],
      rule: 'cost_plus_markup',
      reserveMicros: 0n,
      ownKeyFee: false,
      refundDecision: defaultRefundDecision,
      topUpMaximumIncludesTax: true,
    });
    expect(Object.isFrozen(charging)).toBe(true);
  });

  it('exempts the install org by default, and no other', () => {
    appRegisters(() => setAiCharging(CREDITS));
    const charging = aiCharging();
    expect(charging?.exempt({ orgId: INSTALL_ORG_ID })).toBe(true);
    expect(charging?.exempt({ orgId: 'cmorg000000000000000other' })).toBe(false);
  });

  it('keeps what the app set over every default', () => {
    const exempt = vi.fn(() => false);
    const refundDecision = vi.fn(() => ({ action: 'keep' as const }));
    appRegisters(() =>
      setAiCharging({
        unit: { key: 'tokens', singular: 'token', plural: 'tokens' },
        currencies: ['gbp'],
        rule: 'per_native_token',
        reserveMicros: 5_000_000n,
        ownKeyFee: true,
        refundDecision,
        topUpMaximumIncludesTax: false,
        exempt,
      })
    );
    expect(aiCharging()).toMatchObject({
      way: 'prepaid_unit',
      unit: { key: 'tokens', singular: 'token', plural: 'tokens' },
      currencies: ['gbp'],
      rule: 'per_native_token',
      reserveMicros: 5_000_000n,
      ownKeyFee: true,
      refundDecision,
      topUpMaximumIncludesTax: false,
      exempt,
    });
  });

  it('replaces an earlier choice with a later one', () => {
    appRegisters(() => {
      setAiCharging(CREDITS);
      setAiCharging({
        unit: { key: 'tokens', singular: 'token', plural: 'tokens' },
        currencies: ['usd'],
        rule: 'per_native_token',
      });
    });
    expect(aiCharging()).toMatchObject({
      unit: { key: 'tokens' },
      currencies: ['usd'],
      rule: 'per_native_token',
    });
  });

  it('charges in prepaid credits when the app leaves the way out', () => {
    appRegisters(() =>
      setAiCharging({
        unit: { key: 'credits', singular: 'credit', plural: 'credits' },
        currencies: ['gbp'],
        rule: 'cost_plus_markup',
      })
    );
    expect(aiCharging()?.way).toBe('prepaid_unit');
  });

  it.each([['prepaid_money'], ['postpaid']])(
    'refuses way %s as not offered, leaving nothing chosen',
    (way) => {
      const message = refusal({ ...CREDITS, way });
      expect(message).toContain(`AI charging way "${way}" is not offered`);
      expect(message).toContain('prepaid credits only');
    }
  );

  it.each([
    [
      'a way that is not prepaid_unit',
      { ...CREDITS, way: 'credits' },
      /AI charging way "credits" must be one of prepaid_unit$/,
    ],
    ['a way that is not a string', { ...CREDITS, way: 7 }, /way 7 must be one of prepaid_unit/],
    ['no unit', { ...CREDITS, unit: undefined }, /AI charging needs a unit/],
    ['a unit that is a string', { ...CREDITS, unit: 'credits' }, /AI charging needs a unit/],
    [
      'a unit key that is not a key',
      { ...CREDITS, unit: { key: 'Credits!', singular: 'credit', plural: 'credits' } },
      /unit key/,
    ],
    [
      'a unit with no plural',
      { ...CREDITS, unit: { key: 'credits', singular: 'credit', plural: '  ' } },
      /singular and a plural/,
    ],
    ['no currency', { ...CREDITS, currencies: [] }, /at least one currency/],
    ['an upper-case currency', { ...CREDITS, currencies: ['GBP'] }, /ISO 4217/],
    ['a code that is no currency', { ...CREDITS, currencies: ['xyz'] }, /ISO 4217/],
    ['a currency twice', { ...CREDITS, currencies: ['gbp', 'gbp'] }, /twice/],
    ['a rule nobody registered', { ...CREDITS, rule: 'per_document' }, /registered with/],
    ['a reserve that is a number', { ...CREDITS, reserveMicros: 5 }, /bigint/],
    ['a negative reserve', { ...CREDITS, reserveMicros: -1n }, /zero or more/],
    ['an ownKeyFee that is a string', { ...CREDITS, ownKeyFee: 'yes' }, /ownKeyFee/],
    [
      'a refund rule that is not a function',
      { ...CREDITS, refundDecision: 'ask' },
      /refundDecision/,
    ],
    ['exempt that is not a function', { ...CREDITS, exempt: true }, /exempt/],
    ['an unknown price-rise rule', { ...CREDITS, topUpPriceRise: 'notify' }, /topUpPriceRise/],
    [
      'a price-rise rule that is not a string',
      { ...CREDITS, topUpPriceRise: true },
      /pause, charge/,
    ],
  ])('refuses %s, leaving nothing chosen', (_label, definition, message) => {
    expect(refusal(definition)).toMatch(message);
  });
});

describe('topUpPriceRise (t-1229)', () => {
  it('is pause or charge', () => {
    expect([...TOP_UP_PRICE_RISE_RULES]).toEqual(['pause', 'charge']);
  });

  it('defaults to pause, frozen in the choice', () => {
    appRegisters(() => setAiCharging(CREDITS));
    const charging = aiCharging();
    expect(charging?.topUpPriceRise).toBe('pause');
    expect(Object.isFrozen(charging)).toBe(true);
    expect(charging && topUpPriceRiseOf(charging)).toBe('pause');
  });

  it('keeps charge when the app declares it', () => {
    appRegisters(() => setAiCharging({ ...CREDITS, topUpPriceRise: 'charge' }));
    const charging = aiCharging();
    expect(charging?.topUpPriceRise).toBe('charge');
    expect(charging && topUpPriceRiseOf(charging)).toBe('charge');
  });

  it('reads as pause for a choice built without it', () => {
    const built: AiCharging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      rule: 'cost_plus_markup',
      reserveMicros: 0n,
      ownKeyFee: false,
      topUpMaximumIncludesTax: true,
      exempt: () => false,
    };
    expect(topUpPriceRiseOf(built)).toBe('pause');
  });

  it('is rolled back with the rest when the init throws after declaring charge', () => {
    appRegisters(() => {
      setAiCharging({ ...CREDITS, topUpPriceRise: 'charge' });
      throw new Error('the app’s init broke after choosing');
    });
    expect(aiCharging()).toBeNull();
    expect(billingPlansFailed()).toBe(true);
  });
});

describe('waitingChargeAlertMinutes (t-1233)', () => {
  it('defaults to an hour, frozen in the choice', () => {
    appRegisters(() => setAiCharging(CREDITS));
    const charging = aiCharging();
    expect(DEFAULT_WAITING_CHARGE_ALERT_MINUTES).toBe(60);
    expect(charging?.waitingChargeAlertMinutes).toBe(60);
    expect(Object.isFrozen(charging)).toBe(true);
    expect(charging && waitingChargeAlertMsOf(charging)).toBe(60 * 60_000);
  });

  it.each([
    ['shorter', 15, 15 * 60_000],
    ['longer', 240, 240 * 60_000],
    ['as long as it may be', MAX_WAITING_CHARGE_ALERT_MINUTES, 24 * 60 * 60_000],
    ['as short as it may be', 1, 60_000],
  ])('keeps a %s level the app declares', (_label, minutes, ms) => {
    appRegisters(() => setAiCharging({ ...CREDITS, waitingChargeAlertMinutes: minutes }));
    const charging = aiCharging();
    expect(charging?.waitingChargeAlertMinutes).toBe(minutes);
    expect(charging && waitingChargeAlertMsOf(charging)).toBe(ms);
  });

  it('reads as an hour for a choice built without it', () => {
    const built: AiCharging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      rule: 'cost_plus_markup',
      reserveMicros: 0n,
      ownKeyFee: false,
      topUpMaximumIncludesTax: true,
      exempt: () => false,
    };
    expect(waitingChargeAlertMsOf(built)).toBe(60 * 60_000);
  });

  it.each([
    ['zero', 0],
    ['a fraction', 30.5],
    ['more than a day', MAX_WAITING_CHARGE_ALERT_MINUTES + 1],
    ['a string', '60'],
    ['negative', -5],
  ])('refuses %s, leaving nothing chosen', (_label, minutes) => {
    expect(refusal({ ...CREDITS, waitingChargeAlertMinutes: minutes })).toMatch(
      /waitingChargeAlertMinutes must be a whole number of minutes from 1 to 1440/
    );
  });

  it('is rolled back with the rest when the init throws after declaring it', () => {
    appRegisters(() => {
      setAiCharging({ ...CREDITS, waitingChargeAlertMinutes: 5 });
      throw new Error('the app’s init broke after choosing');
    });
    expect(aiCharging()).toBeNull();
    expect(billingPlansFailed()).toBe(true);
  });
});

describe('registerPricingRule', () => {
  it('holds a rule, and lets the choice name it once it is registered', () => {
    appRegisters(() => {
      registerPricingRule({ key: 'per_document', price: perDocument });
      setAiCharging({ ...CREDITS, rule: 'per_document' });
    });
    expect(aiCharging()?.rule).toBe('per_document');
    expect(pricingRuleOf('per_document')?.price).toBe(perDocument);
    expect(registeredPricingRules().map((r) => r.key)).toEqual(['per_document']);
  });

  it('refuses a choice that names a rule registered only after it', () => {
    appRegisters(() => {
      setAiCharging({ ...CREDITS, rule: 'per_document' });
      registerPricingRule({ key: 'per_document', price: perDocument });
    });
    expect(aiCharging()).toBeNull();
    // …and the rule registered before the throw went with it.
    expect(registeredPricingRules()).toEqual([]);
  });

  it.each([
    ['a key that is not a key', { key: 'Per Document', price: perDocument }, /lower-case/],
    ['a built-in rule’s key', { key: 'cost_plus_markup', price: perDocument }, /built in/],
    ['no price function', { key: 'per_document', price: 250_000n }, /price function/],
  ])('refuses %s', (_label, definition, message) => {
    let thrown = '';
    appRegisters(() => {
      try {
        registerPricingRule(definition as Parameters<typeof registerPricingRule>[0]);
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
        throw error;
      }
    });
    expect(registeredPricingRules()).toEqual([]);
    expect(thrown).toMatch(message);
  });

  it('refuses the 51st rule', () => {
    appRegisters(() => {
      for (let i = 0; i < 51; i += 1) registerPricingRule({ key: `rule_${i}`, price: perDocument });
    });
    expect(registeredPricingRules()).toEqual([]);
    expect(billingPlansFailed()).toBe(true);
  });
});

describe('an init that throws', () => {
  it('rolls back the choice, the rules and the plans together, and says so', () => {
    appRegisters(() => {
      registerPlan({ key: 'free', label: 'Free', switches: {} });
      registerPricingRule({ key: 'per_document', price: perDocument });
      setAiCharging({ ...CREDITS, rule: 'per_document' });
      throw new Error('the app’s init broke after choosing');
    });

    expect(aiCharging()).toBeNull();
    expect(pricingRuleOf('per_document')).toBeUndefined();
    expect(registeredPlans()).toEqual([]);
    expect(billingPlansFailed()).toBe(true);
    expect(logger.error).toHaveBeenCalled();
    // Latched: the init is not run again on the next read.
    aiCharging();
    expect(initAppBilling).toHaveBeenCalledTimes(1);
  });
});

describe('refundDecisionOf (t-1239)', () => {
  it('reads Sunrise’s default for a choice built without a rule, and for no choice', () => {
    const built: AiCharging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      rule: 'cost_plus_markup',
      reserveMicros: 0n,
      ownKeyFee: false,
      topUpMaximumIncludesTax: true,
      exempt: () => false,
    };
    expect(refundDecisionOf(built)).toBe(defaultRefundDecision);
    expect(refundDecisionOf(null)).toBe(defaultRefundDecision);
  });

  it('reads the rule the app set', () => {
    const rule = () => ({ action: 'ask' as const });
    appRegisters(() => setAiCharging({ ...CREDITS, refundDecision: rule }));
    expect(refundDecisionOf(aiCharging())).toBe(rule);
  });

  it('is rolled back with the rest when the init throws after setting it', () => {
    appRegisters(() => {
      setAiCharging({ ...CREDITS, refundDecision: () => ({ action: 'keep' }) });
      throw new Error('the app’s init broke after choosing');
    });
    expect(aiCharging()).toBeNull();
    expect(refundDecisionOf(aiCharging())).toBe(defaultRefundDecision);
  });
});
