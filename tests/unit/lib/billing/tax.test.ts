/**
 * Unit Tests: the tax mode and the checkout's instruction (t-1210)
 *
 * `setBillingTax()` checks what it is handed; the mode ships as `none` and is
 * read through `billingTaxMode()`, which runs the app's init; an init that
 * throws after choosing `provider` leaves the mode at `none` (the billing
 * init gate's snapshot). `checkoutTaxInstruction()` decides what a checkout
 * passes: nothing under `none`, the instruction to an adapter that
 * calculates, nothing to a merchant of record, and a refusal for one that
 * cannot.
 *
 * @see lib/billing/tax.ts
 * @see .context/billing/billing.md#tax-at-checkout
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
  __resetBillingPlansForTests,
  billingPlansFailed,
  billingTaxMode,
  registeredPlans,
  registerPlan,
} from '@/lib/billing/plans';
import {
  BillingTaxUnsupportedError,
  checkoutTaxInstruction,
  isBillingTaxCapability,
  setBillingTax,
  SUBSCRIPTION_TAX_INSTRUCTION,
  type BillingTaxDefinition,
} from '@/lib/billing/tax';

function appRegisters(body: () => void) {
  vi.mocked(initAppBilling).mockImplementation(body);
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetBillingPlansForTests();
});

describe('setBillingTax and billingTaxMode', () => {
  it('ships as none: an app that sets nothing gets today’s checkout', () => {
    expect(billingTaxMode()).toBe('none');
    expect(initAppBilling).toHaveBeenCalledTimes(1);
  });

  it('reads provider once the app’s init chose it, and a later call replaces it', () => {
    appRegisters(() => setBillingTax({ mode: 'provider' }));
    expect(billingTaxMode()).toBe('provider');

    __resetBillingPlansForTests();
    appRegisters(() => {
      setBillingTax({ mode: 'provider' });
      setBillingTax({ mode: 'none' });
    });
    expect(billingTaxMode()).toBe('none');
  });

  it('refuses anything that is not { mode: none | provider }', () => {
    for (const bad of [
      null,
      'provider',
      {},
      { mode: 'Provider' },
      { mode: 'stripe' },
      { mode: true },
    ]) {
      expect(
        () => setBillingTax(bad as unknown as BillingTaxDefinition),
        JSON.stringify(bad)
      ).toThrow(/setBillingTax\(\) needs an object|must be one of none, provider/);
    }
  });

  it('a throw in the app’s init after choosing provider rolls the mode back to none', () => {
    appRegisters(() => {
      registerPlan({ key: 'pro', label: 'Pro', switches: {}, priceLookupKey: 'pro_monthly' });
      setBillingTax({ mode: 'provider' });
      throw new Error('boom');
    });

    expect(billingTaxMode()).toBe('none');
    expect(billingPlansFailed()).toBe(true);
    // …and so does everything a checkout needs: no plan to buy.
    expect(registeredPlans()).toEqual([]);
  });

  it('an invalid mode fails the init, leaving none', () => {
    appRegisters(() => setBillingTax({ mode: 'always' } as unknown as BillingTaxDefinition));
    expect(billingTaxMode()).toBe('none');
    expect(billingPlansFailed()).toBe(true);
  });
});

describe('checkoutTaxInstruction', () => {
  const base = { providerKey: 'acme', instruction: SUBSCRIPTION_TAX_INSTRUCTION };

  it('under none, passes nothing, whatever the adapter can do', () => {
    for (const capability of ['calculates', 'own', undefined] as const) {
      expect(checkoutTaxInstruction({ ...base, mode: 'none', capability })).toBeUndefined();
    }
  });

  it('under provider, passes a copy of the instruction to an adapter that calculates', () => {
    const tax = checkoutTaxInstruction({ ...base, mode: 'provider', capability: 'calculates' });
    expect(tax).toEqual({ calculate: true, collectTaxId: true, collectBillingAddress: true });
    expect(tax).not.toBe(SUBSCRIPTION_TAX_INSTRUCTION);
  });

  it('passes the caller’s own instruction, such as a pack taxed when spent', () => {
    const spend = { calculate: false, collectTaxId: true, collectBillingAddress: true };
    expect(
      checkoutTaxInstruction({
        ...base,
        mode: 'provider',
        capability: 'calculates',
        instruction: spend,
      })
    ).toEqual(spend);
  });

  it('under provider, passes nothing to a merchant of record', () => {
    expect(
      checkoutTaxInstruction({ ...base, mode: 'provider', capability: 'own' })
    ).toBeUndefined();
  });

  it('under provider, refuses an adapter that cannot calculate tax, naming it', () => {
    let thrown: unknown;
    try {
      checkoutTaxInstruction({ ...base, mode: 'provider', capability: undefined });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BillingTaxUnsupportedError);
    expect(thrown).toMatchObject({ name: 'BillingTaxUnsupportedError', providerKey: 'acme' });
    expect((thrown as Error).message).toContain('("acme") cannot calculate tax');
  });

  it('the subscription’s instruction asks for all three, and cannot be changed', () => {
    expect(SUBSCRIPTION_TAX_INSTRUCTION).toEqual({
      calculate: true,
      collectTaxId: true,
      collectBillingAddress: true,
    });
    expect(Object.isFrozen(SUBSCRIPTION_TAX_INSTRUCTION)).toBe(true);
  });
});

describe('isBillingTaxCapability', () => {
  it('is calculates or own, nothing else', () => {
    expect(isBillingTaxCapability('calculates')).toBe(true);
    expect(isBillingTaxCapability('own')).toBe(true);
    for (const value of ['none', 'Calculates', '', undefined, null, 1, {}]) {
      expect(isBillingTaxCapability(value), JSON.stringify(value)).toBe(false);
    }
  });
});
