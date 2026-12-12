/**
 * Unit Tests: the display settings an app declares beside its way to charge
 * (§144 t-1219)
 *
 * The real registration (`lib/billing/ai-charging.ts`), read through the real
 * billing init gate (`lib/billing/plans.ts`); the app's init comes from a
 * mocked `lib/app/billing.ts`. Pins: with none declared everything is as
 * Sunrise draws it; what each setting holds; each refused shape (which rolls
 * the whole choice back); that the result is frozen; and `displayOf()`'s
 * fallback for a hand-built choice.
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
  BILLING_PAGE_SECTIONS,
  defaultDisplay,
  displayOf,
  setAiCharging,
  type AiCharging,
  type AiChargingDefinition,
} from '@/lib/billing/ai-charging';
import { __resetBillingPlansForTests, aiCharging } from '@/lib/billing/plans';
import { __resetEntitlementRegistryForTests } from '@/lib/tenancy/entitlements';

const CREDITS: AiChargingDefinition = {
  way: 'prepaid_unit',
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp', 'usd'],
  rule: 'cost_plus_markup',
};

const ALL_SECTIONS = ['balance', 'packs', 'topUp', 'activity'];

function appRegisters(body: () => void) {
  vi.mocked(initAppBilling).mockImplementation(body);
}

/** The choice an init makes with `display` set, read through the gate. */
function chosenWith(display: unknown, reserveMicros = 500n): AiCharging {
  // The gate runs the init once and latches; start each choice from rest.
  __resetBillingPlansForTests();
  appRegisters(() =>
    setAiCharging({ ...CREDITS, reserveMicros, display } as unknown as AiChargingDefinition)
  );
  const charging = aiCharging();
  if (!charging) throw new Error('nothing chosen');
  return charging;
}

/** The message `setAiCharging` throws for this display, read through the gate; the choice is rolled back. */
function refusal(display: unknown): string {
  let message = '';
  appRegisters(() => {
    try {
      setAiCharging({ ...CREDITS, display } as unknown as AiChargingDefinition);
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

describe('declaring nothing', () => {
  it('shows everything as Sunrise draws it, low at twice the reserve', () => {
    const charging = chosenWith(undefined, 500n);

    expect(charging.display).toEqual({
      showWorth: true,
      showGrantReason: true,
      lowBalanceMicros: 1_000n,
      sections: ALL_SECTIONS,
    });
    expect(displayOf(charging)).toBe(charging.display);
  });

  it('puts the low level at twice whatever reserve the app set, and at zero for no reserve', () => {
    expect(chosenWith({}, 7_000_000n).display?.lowBalanceMicros).toBe(14_000_000n);
    expect(chosenWith({}, 0n).display?.lowBalanceMicros).toBe(0n);
  });
});

describe('declaring settings', () => {
  it('keeps what the app declared over each default, leaving the rest at its default', () => {
    const charging = chosenWith({ showWorth: false, lowBalanceMicros: 9_000n });

    expect(charging.display).toEqual({
      showWorth: false,
      showGrantReason: true,
      lowBalanceMicros: 9_000n,
      sections: ALL_SECTIONS,
    });
  });

  it('holds "never low" as null, which is not the default', () => {
    expect(chosenWith({ lowBalanceMicros: null }).display?.lowBalanceMicros).toBeNull();
  });

  it('accepts a low level of zero', () => {
    expect(chosenWith({ lowBalanceMicros: 0n }).display?.lowBalanceMicros).toBe(0n);
  });

  it('holds showGrantReason false', () => {
    expect(chosenWith({ showGrantReason: false }).display?.showGrantReason).toBe(false);
  });

  it('re-orders the sections into Sunrise’s order, whatever order the app listed them in', () => {
    const charging = chosenWith({ sections: ['activity', 'balance', 'topUp'] });

    expect(charging.display?.sections).toEqual(['balance', 'topUp', 'activity']);
  });

  it('accepts an empty list of sections and a single one', () => {
    expect(chosenWith({ sections: [] }).display?.sections).toEqual([]);
    expect(chosenWith({ sections: ['packs'] }).display?.sections).toEqual(['packs']);
  });

  it('freezes the display and its sections, so a fork cannot change them after the init', () => {
    const display = chosenWith({ sections: ['balance'] }).display;

    expect(Object.isFrozen(display)).toBe(true);
    expect(Object.isFrozen(display?.sections)).toBe(true);
    expect(() => (display?.sections as string[]).push('packs')).toThrow(TypeError);
  });

  it('does not keep the list the app passed: changing it afterwards changes nothing', () => {
    const mine = ['balance', 'packs'];
    const charging = chosenWith({ sections: mine });
    mine.push('activity');

    expect(charging.display?.sections).toEqual(['balance', 'packs']);
  });
});

describe('refusals', () => {
  it.each([
    ['not an object', 'everything', /display must be an object/],
    ['an unknown setting', { showWurth: true }, /no setting "showWurth".*showWorth/],
    ['showWorth not a boolean', { showWorth: 'yes' }, /showWorth must be true or false/],
    ['showWorth null', { showWorth: null }, /showWorth must be true or false/],
    ['showGrantReason null', { showGrantReason: null }, /showGrantReason must be true or false/],
    ['sections null', { sections: null }, /sections must be a list/],
    [
      'showGrantReason not a boolean',
      { showGrantReason: 1 },
      /showGrantReason must be true or false/,
    ],
    ['a low level as a number', { lowBalanceMicros: 5 }, /lowBalanceMicros must be a bigint/],
    ['a low level as a string', { lowBalanceMicros: '5' }, /lowBalanceMicros must be a bigint/],
    ['a negative low level', { lowBalanceMicros: -1n }, /lowBalanceMicros must be a bigint/],
    ['sections not a list', { sections: 'balance' }, /sections must be a list of/],
    [
      'an unknown section',
      { sections: ['balance', 'invoices'] },
      /section "invoices" must be one of/,
    ],
    ['a non-string section', { sections: [3] }, /section 3 must be one of/],
    [
      'a duplicated section',
      { sections: ['balance', 'packs', 'balance'] },
      /lists section "balance" twice/,
    ],
  ])('refuses %s, and rolls the whole choice back', (_name, display, message) => {
    expect(refusal(display)).toMatch(message);
  });

  it('names the allowed sections in the refusal, from the one list', () => {
    expect(BILLING_PAGE_SECTIONS).toEqual(ALL_SECTIONS);
    expect(refusal({ sections: ['x'] })).toContain(BILLING_PAGE_SECTIONS.join(', '));
  });
});

describe('displayOf', () => {
  it('answers the defaults for a choice built without display, from its own reserve', () => {
    const handBuilt: AiCharging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      rule: 'cost_plus_markup',
      reserveMicros: 300n,
      ownKeyFee: false,
      refundRule: 'claw_back',
      topUpMaximumIncludesTax: true,
      exempt: () => false,
    };

    expect(displayOf(handBuilt)).toEqual({
      showWorth: true,
      showGrantReason: true,
      lowBalanceMicros: 600n,
      sections: ALL_SECTIONS,
    });
  });

  it('answers the declared display when there is one, not the defaults', () => {
    expect(displayOf(chosenWith({ showWorth: false })).showWorth).toBe(false);
  });
});

describe('defaultDisplay', () => {
  it('is frozen, shows all four sections and puts low at twice the reserve', () => {
    const display = defaultDisplay(10n);

    expect(Object.isFrozen(display)).toBe(true);
    expect(display.sections).toEqual(ALL_SECTIONS);
    expect(display.lowBalanceMicros).toBe(20n);
  });
});
