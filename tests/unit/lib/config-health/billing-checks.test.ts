/**
 * Unit Tests: the billing config-health checks (§139 t-1094)
 *
 * Four checks, each applying only once BILLING_PROVIDER is set, so an
 * install that does not bill sees none: the provider not on (unknown, or its
 * keys missing), the variable set at single, no fallback plan while billing
 * is on, and provider-calculated tax chosen with a provider that cannot
 * calculate it (t-1210). Each reports presence only.
 *
 * @see lib/config-health/checks.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({
  TENANCY_MODE: 'multi',
  BILLING_PROVIDER: undefined as string | undefined,
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
vi.mock('@/lib/logging', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const state = vi.hoisted(
  (): {
    on: boolean;
    fallback: unknown;
    taxMode: string;
    taxCapability: string | undefined;
    charging: { way: string } | null;
    packsSellable: boolean;
    spendTaxedThroughOwn: boolean;
    setupFailed: boolean;
    offReason: string | undefined;
  } => ({
    on: false,
    fallback: null,
    taxMode: 'none',
    taxCapability: undefined,
    charging: null,
    packsSellable: true,
    spendTaxedThroughOwn: false,
    setupFailed: false,
    offReason: undefined,
  })
);
// Whether packs are sellable, and what the own-tax rule says, are packs.test.ts's;
// here, only how the two checks use their answers.
const packsMocks = vi.hoisted(() => ({
  packsSellable: vi.fn(async () => true),
  spendTaxedPackThroughOwnTax: vi.fn(async (_capability: string) => false),
}));
vi.mock('@/lib/billing/balance/packs', () => packsMocks);
const topUpMocks = vi.hoisted(() => ({ topUpChargeable: vi.fn(async () => true) }));
vi.mock('@/lib/billing/balance/top-up', () => topUpMocks);
vi.mock('@/lib/billing/config', () => ({
  billingProviderState: () => ({ on: state.on, reason: state.offReason }),
  billingEnabled: () => state.on,
  billingProviderTaxCapability: () => state.taxCapability,
}));
vi.mock('@/lib/billing/plans', () => ({
  fallbackPlan: () => state.fallback,
  billingTaxMode: () => state.taxMode,
  aiCharging: () => state.charging,
  billingPlansFailed: () => state.setupFailed,
}));

import { CONFIG_HEALTH_CHECKS } from '@/lib/config-health/checks';

function check(key: string) {
  const found = CONFIG_HEALTH_CHECKS.find((c) => c.key === key);
  if (!found) throw new Error(`no check ${key}`);
  return {
    applicable: found.applicable ? found.applicable() : true,
    present: found.detect(),
    severity: found.severity,
  };
}

beforeEach(() => {
  mockEnv.TENANCY_MODE = 'multi';
  mockEnv.BILLING_PROVIDER = undefined;
  state.on = false;
  state.fallback = null;
  state.taxMode = 'none';
  state.taxCapability = undefined;
  state.charging = null;
  state.packsSellable = true;
  state.spendTaxedThroughOwn = false;
  state.setupFailed = false;
  state.offReason = undefined;
  packsMocks.packsSellable.mockReset();
  packsMocks.packsSellable.mockImplementation(async () => state.packsSellable);
  packsMocks.spendTaxedPackThroughOwnTax.mockReset();
  packsMocks.spendTaxedPackThroughOwnTax.mockImplementation(async () => state.spendTaxedThroughOwn);
});

describe('billing config-health checks', () => {
  it('none applies while BILLING_PROVIDER is unset', () => {
    for (const key of [
      'billing_provider',
      'billing_single_tenant',
      'billing_fallback_plan',
      'billing_tax_unsupported',
      'billing_packs_unsupported',
      'billing_top_up_unsupported',
    ]) {
      expect(check(key).applicable, key).toBe(false);
    }
  });

  it('billing_provider: critical when the provider set is not on, met once it is', () => {
    mockEnv.BILLING_PROVIDER = 'stripe';
    expect(check('billing_provider')).toEqual({
      applicable: true,
      present: false,
      severity: 'critical',
    });
    state.on = true;
    expect(check('billing_provider').present).toBe(true);
  });

  it('billing_provider: stands aside when the provider is off because the setup failed (t-1242)', () => {
    mockEnv.BILLING_PROVIDER = 'acme';
    state.offReason = 'registration_failed';
    expect(check('billing_provider').applicable).toBe(false);
    // Off for a reason of its own, it is still reported.
    state.offReason = 'not_configured';
    expect(check('billing_provider')).toMatchObject({ applicable: true, present: false });
  });

  it('billing_fallback_plan: stands aside while the setup failed (t-1242)', () => {
    mockEnv.BILLING_PROVIDER = 'stripe';
    state.on = true;
    state.setupFailed = true;
    expect(check('billing_fallback_plan').applicable).toBe(false);
    state.setupFailed = false;
    expect(check('billing_fallback_plan')).toMatchObject({ applicable: true, present: false });
  });

  it('billing_single_tenant: warns when BILLING_PROVIDER is set at single', () => {
    mockEnv.BILLING_PROVIDER = 'stripe';
    mockEnv.TENANCY_MODE = 'single';
    expect(check('billing_single_tenant')).toMatchObject({ applicable: true, present: false });
    // And the provider check leaves that case to it.
    expect(check('billing_provider').applicable).toBe(false);
    mockEnv.TENANCY_MODE = 'multi';
    expect(check('billing_single_tenant').present).toBe(true);
  });

  it('billing_fallback_plan: warns while billing is on and the app names no fallback', () => {
    mockEnv.BILLING_PROVIDER = 'stripe';
    expect(check('billing_fallback_plan').applicable).toBe(false);
    state.on = true;
    expect(check('billing_fallback_plan')).toEqual({
      applicable: true,
      present: false,
      severity: 'warning',
    });
    state.fallback = { key: 'free' };
    expect(check('billing_fallback_plan').present).toBe(true);
  });

  it('billing_tax_unsupported: critical under provider tax with a provider that cannot calculate it', async () => {
    mockEnv.BILLING_PROVIDER = 'acme';
    state.on = true;
    // Under `none` it does not apply, whatever the provider can do.
    expect(check('billing_tax_unsupported').applicable).toBe(false);
    state.taxMode = 'provider';
    const none = check('billing_tax_unsupported');
    expect({ ...none, present: await none.present }).toEqual({
      applicable: true,
      present: false,
      severity: 'critical',
    });
    // A provider that calculates, or whose tax is its own, meets it.
    state.taxCapability = 'calculates';
    expect(await check('billing_tax_unsupported').present).toBe(true);
    state.taxCapability = 'own';
    expect(await check('billing_tax_unsupported').present).toBe(true);
    // And with billing off it does not apply: billing_provider says why.
    state.on = false;
    expect(check('billing_tax_unsupported').applicable).toBe(false);
  });

  describe('billing_tax_unsupported detect, with a pack taxed when spent', () => {
    beforeEach(() => {
      mockEnv.BILLING_PROVIDER = 'acme';
      state.on = true;
      state.taxMode = 'provider';
    });

    it('is false with no capability, without asking the packs rule', async () => {
      state.taxCapability = undefined;
      expect(await check('billing_tax_unsupported').present).toBe(false);
      expect(packsMocks.spendTaxedPackThroughOwnTax).not.toHaveBeenCalled();
    });

    it('is false when the provider charges its own tax and a pack is taxed when spent', async () => {
      state.taxCapability = 'own';
      state.spendTaxedThroughOwn = true;
      expect(await check('billing_tax_unsupported').present).toBe(false);
      expect(packsMocks.spendTaxedPackThroughOwnTax).toHaveBeenCalledWith('own');
    });

    it('is true when the provider has a capability and no pack is taxed when spent', async () => {
      state.taxCapability = 'own';
      state.spendTaxedThroughOwn = false;
      expect(await check('billing_tax_unsupported').present).toBe(true);
      expect(packsMocks.spendTaxedPackThroughOwnTax).toHaveBeenCalledWith('own');
    });

    it('passes the capability it read to the packs rule', async () => {
      state.taxCapability = 'calculates';
      await check('billing_tax_unsupported').present;
      expect(packsMocks.spendTaxedPackThroughOwnTax).toHaveBeenCalledWith('calculates');
    });
  });

  describe('billing_packs_unsupported', () => {
    it('is a warning', () => {
      expect(check('billing_packs_unsupported').severity).toBe('warning');
    });

    it('applies while the app charges for AI use and billing is on', () => {
      mockEnv.BILLING_PROVIDER = 'acme';
      state.on = true;
      state.charging = { way: 'prepaid_unit' };
      expect(check('billing_packs_unsupported').applicable).toBe(true);
    });

    it('does not apply when billing is off, or when the app does not charge for AI use', () => {
      state.charging = { way: 'prepaid_unit' };
      state.on = false;
      expect(check('billing_packs_unsupported').applicable).toBe(false);

      state.on = true;
      state.charging = null;
      expect(check('billing_packs_unsupported').applicable).toBe(false);
    });

    it('reports what packsSellable says: present when packs can be sold, absent when not', async () => {
      state.packsSellable = true;
      expect(await check('billing_packs_unsupported').present).toBe(true);
      state.packsSellable = false;
      expect(await check('billing_packs_unsupported').present).toBe(false);
      expect(packsMocks.packsSellable).toHaveBeenCalledTimes(2);
    });
  });

  describe('billing_top_up_unsupported (§144 t-1218)', () => {
    it('is information: packs can still be bought by hand', () => {
      expect(check('billing_top_up_unsupported').severity).toBe('info');
    });

    it('applies while the app charges for AI use and billing is on', () => {
      mockEnv.BILLING_PROVIDER = 'acme';
      state.on = true;
      state.charging = { way: 'prepaid_unit' };
      expect(check('billing_top_up_unsupported').applicable).toBe(true);
      state.on = false;
      expect(check('billing_top_up_unsupported').applicable).toBe(false);
    });

    it('reports what topUpChargeable says: present when top-up can charge, absent when not', async () => {
      topUpMocks.topUpChargeable.mockResolvedValueOnce(true);
      expect(await check('billing_top_up_unsupported').present).toBe(true);
      topUpMocks.topUpChargeable.mockResolvedValueOnce(false);
      expect(await check('billing_top_up_unsupported').present).toBe(false);
    });
  });
});
