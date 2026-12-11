/**
 * Unit Tests: the AI charging config-health checks (§144 t-1215)
 *
 * Two checks, each applying only once the app chose a way to charge, so an
 * install that does not charge sees neither: no price list published, and an
 * org pinned to a version that lacks its tier. Each reports presence only.
 *
 * @see lib/config-health/checks.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/env', () => ({ env: { TENANCY_MODE: 'multi' } }));
vi.mock('@/lib/logging', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

type ProviderState =
  { on: true; providerKey: string } | { on: false; reason: string; providerKey: string | null };

const state = vi.hoisted(() => ({
  charging: null as null | { way: string; rule?: string },
  unrated: [] as string[],
  published: false,
  notBilled: [] as string[],
  mismatches: [] as { orgId: string; accountCurrency: string; subscriptionCurrency: string }[],
  provider: ((): ProviderState => ({ on: true, providerKey: 'stripe' }))(),
  missing: [] as { orgId: string; versionId: string; tierKey: string }[],
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => state.charging,
  fallbackPlan: () => null,
}));
vi.mock('@/lib/billing/price-book', () => ({
  hasPublishedPriceBook: vi.fn(async () => state.published),
  orgsMissingTier: vi.fn(async () => state.missing),
  modelsWithoutTokenRate: vi.fn(async () => state.unrated),
}));

const mockFailingSweeps = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/charge', () => ({ failingChargeSweeps: mockFailingSweeps }));

const mockFailedRefunds = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/payments', () => ({ orgsWithFailedRefunds: mockFailedRefunds }));

const mockNotBilled = vi.hoisted(() => vi.fn());
const mockMismatches = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/postpaid', () => ({
  postpaidOrgsNotBilled: mockNotBilled,
  postpaidCurrencyMismatches: mockMismatches,
}));
vi.mock('@/lib/billing/config', () => ({
  billingEnabled: () => state.provider.on,
  billingProviderState: () => state.provider,
}));

import { CONFIG_HEALTH_CHECKS } from '@/lib/config-health/checks';

async function check(key: string) {
  const found = CONFIG_HEALTH_CHECKS.find((c) => c.key === key);
  if (!found) throw new Error(`no check ${key}`);
  return {
    applicable: found.applicable ? found.applicable() : true,
    present: await found.detect(),
    severity: found.severity,
  };
}

beforeEach(() => {
  state.charging = null;
  state.published = false;
  state.missing = [];
  state.unrated = [];
  state.notBilled = [];
  state.mismatches = [];
  state.provider = { on: true, providerKey: 'stripe' };
  mockNotBilled.mockReset();
  mockNotBilled.mockImplementation(async () => state.notBilled);
  mockFailingSweeps.mockReset();
  mockFailingSweeps.mockResolvedValue([]);
  mockFailedRefunds.mockReset();
  mockFailedRefunds.mockResolvedValue([]);
  mockMismatches.mockReset();
  mockMismatches.mockImplementation(async () => state.mismatches);
});

describe('AI charging config-health checks', () => {
  it('none applies while the app charges nothing', async () => {
    expect((await check('ai_charging_unrated_model')).applicable).toBe(false);
    expect((await check('ai_charging_sweep_failing')).applicable).toBe(false);
    expect((await check('ai_charging_price_book')).applicable).toBe(false);
    expect((await check('ai_charging_missing_tier')).applicable).toBe(false);
    expect((await check('ai_charging_postpaid_unbilled')).applicable).toBe(false);
    expect((await check('ai_charging_currency_mismatch')).applicable).toBe(false);
  });

  it('ai_charging_price_book: critical while charging is chosen and nothing is published', async () => {
    state.charging = { way: 'prepaid_unit' };
    expect(await check('ai_charging_price_book')).toEqual({
      applicable: true,
      present: false,
      severity: 'critical',
    });
    state.published = true;
    expect((await check('ai_charging_price_book')).present).toBe(true);
  });

  it('ai_charging_missing_tier: warns while any org’s tier is missing from the version it is on', async () => {
    state.charging = { way: 'prepaid_unit' };
    expect(await check('ai_charging_missing_tier')).toEqual({
      applicable: true,
      present: true,
      severity: 'warning',
    });
    state.missing = [{ orgId: 'o', versionId: 'v', tierKey: 'partner' }];
    expect((await check('ai_charging_missing_tier')).present).toBe(false);
  });

  it('ai_charging_unrated_model: applies only per native token, and warns while a model in use has no rate', async () => {
    state.charging = { way: 'prepaid_unit', rule: 'cost_plus_markup' };
    expect((await check('ai_charging_unrated_model')).applicable).toBe(false);
    state.charging = { way: 'prepaid_money', rule: 'per_native_token' };
    expect(await check('ai_charging_unrated_model')).toEqual({
      applicable: true,
      present: true,
      severity: 'warning',
    });
    state.unrated = ['brand-new-model'];
    expect((await check('ai_charging_unrated_model')).present).toBe(false);
  });

  it('the postpaid checks apply only to postpaid, not to a prepaid way', async () => {
    state.charging = { way: 'prepaid_unit' };
    expect((await check('ai_charging_postpaid_unbilled')).applicable).toBe(false);
    expect((await check('ai_charging_currency_mismatch')).applicable).toBe(false);
    state.charging = { way: 'postpaid' };
    expect((await check('ai_charging_postpaid_unbilled')).applicable).toBe(true);
    expect((await check('ai_charging_currency_mismatch')).applicable).toBe(true);
  });

  it('ai_charging_postpaid_unbilled: warns while an org is charged and not billed, asking about the provider in use', async () => {
    state.charging = { way: 'postpaid' };
    expect(await check('ai_charging_postpaid_unbilled')).toEqual({
      applicable: true,
      present: true,
      severity: 'warning',
    });
    expect(mockNotBilled).toHaveBeenCalledWith('stripe');
    state.notBilled = ['org_a'];
    expect((await check('ai_charging_postpaid_unbilled')).present).toBe(false);
  });

  it('ai_charging_postpaid_unbilled: asks about no provider while billing is off', async () => {
    state.charging = { way: 'postpaid' };
    state.provider = { on: false, reason: 'not_configured', providerKey: 'stripe' };
    await check('ai_charging_postpaid_unbilled');
    expect(mockNotBilled).toHaveBeenCalledWith(null);
  });

  it('ai_charging_currency_mismatch: warns while a subscription is in another currency than the charges', async () => {
    state.charging = { way: 'postpaid' };
    expect(await check('ai_charging_currency_mismatch')).toEqual({
      applicable: true,
      present: true,
      severity: 'warning',
    });
    state.mismatches = [{ orgId: 'org_a', accountCurrency: 'usd', subscriptionCurrency: 'gbp' }];
    expect((await check('ai_charging_currency_mismatch')).present).toBe(false);
  });

  it('ai_charging_sweep_failing (t-1224, t-1233): critical while an org has a charge waiting the level', async () => {
    state.charging = { way: 'prepaid_unit' };
    expect(await check('ai_charging_sweep_failing')).toEqual({
      applicable: true,
      present: true,
      severity: 'critical',
    });
    mockFailingSweeps.mockResolvedValue([{ orgId: 'org_a', orgName: 'Alpha' }]);
    expect((await check('ai_charging_sweep_failing')).present).toBe(false);
  });

  it('ai_charging_sweep_failing applies under postpaid too: its charges are swept the same way', async () => {
    state.charging = { way: 'postpaid' };
    expect((await check('ai_charging_sweep_failing')).applicable).toBe(true);
  });

  it('ai_charging_sweep_failing says nothing of amounts: presence only', () => {
    const found = CONFIG_HEALTH_CHECKS.find((c) => c.key === 'ai_charging_sweep_failing');
    // The level is the app's (t-1233): an hour by default, never "24 hours".
    expect(found?.description).toContain("app's warning level");
    expect(found?.description).toContain('an hour');
    expect(found?.description).not.toContain('24 hours');
    expect(found?.remediation).toContain('write it off');
    expect(`${found?.description} ${found?.remediation}`).not.toMatch(/micros|£|\$\d/);
  });

  it('ai_charging_refund_failed (t-1232): a warning while an org holds a pack refund that failed, clearing once resolved', async () => {
    expect((await check('ai_charging_refund_failed')).applicable).toBe(false);
    state.charging = { way: 'prepaid_money' };
    expect(await check('ai_charging_refund_failed')).toEqual({
      applicable: true,
      present: true,
      severity: 'warning',
    });
    mockFailedRefunds.mockResolvedValue([{ orgId: 'org_a', orgName: 'Alpha' }]);
    expect((await check('ai_charging_refund_failed')).present).toBe(false);
    mockFailedRefunds.mockResolvedValue([]);
    expect((await check('ai_charging_refund_failed')).present).toBe(true);
  });

  it('ai_charging_refund_failed says nothing of amounts: presence only', () => {
    const found = CONFIG_HEALTH_CHECKS.find((c) => c.key === 'ai_charging_refund_failed');
    expect(found?.remediation).toContain('/admin/orgs/[id]');
    expect(`${found?.description} ${found?.remediation}`).not.toMatch(/micros|£|\$\d/);
  });
});
