/**
 * Unit Tests: refusing a call on a model with no rate (§144 t-1224)
 *
 * Under per native token with no fallback markup, a call on the platform's
 * key on a model the org's price list version has no rate for has no price,
 * so the spend gate refuses it before the vendor call (`unrated`,
 * `model_unrated`). These run the real gate (`unratedModel`) under the real
 * `spendCapRefusal`, with the database, the app's charging choice and the
 * org's resolved pricing scripted.
 *
 * @see lib/billing/balance/gate.ts — unratedModel
 * @see lib/orchestration/llm/spend-caps.ts — spendCapRefusal
 * @see .context/billing/prepaid-balances.md#the-reserve-check
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  aiCharging: vi.fn(),
  resolveOrgPricing: vi.fn(),
  findAccount: vi.fn(),
  aggregateLots: vi.fn(),
  aggregateCost: vi.fn(),
  settings: vi.fn(),
  findOrg: vi.fn(),
}));

vi.mock('@/lib/billing/plans', () => ({ aiCharging: mocks.aiCharging }));
vi.mock('@/lib/billing/price-book', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/price-book')>();
  return { ...actual, resolveOrgPricing: mocks.resolveOrgPricing };
});
vi.mock('@/lib/billing/balance/expiry', () => ({ ensurePlanAllowance: vi.fn() }));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    orgBillingAccount: { findUnique: mocks.findAccount },
    billingLot: { aggregate: mocks.aggregateLots },
    aiCostLog: { aggregate: mocks.aggregateCost },
    aiOrchestrationSettings: { findUnique: mocks.settings },
    org: { findUnique: mocks.findOrg },
  },
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { AiCharging, AiChargingWay } from '@/lib/billing/ai-charging';
import {
  BALANCE_TTL_MS,
  forgetBalances,
  forgetRatedModels,
  unratedModel,
  withAdmittedWork,
} from '@/lib/billing/balance/gate';
import type { OrgPricing } from '@/lib/billing/price-book';
import { logger } from '@/lib/logging';
import { isRequestFault, SPEND_CAP_CODES } from '@/lib/orchestration/llm/provider';
import {
  SpendCapExceededError,
  assertWithinSpendCaps,
  forgetSpendCaps,
  spendCapRefusal,
} from '@/lib/orchestration/llm/spend-caps';
import { runAsOrg } from '@/lib/tenancy/context';
import { emptyPriceBookContent, type PriceBookContent } from '@/lib/validations/price-book';

const ORG = 'cmorg0000000000000000orga';
const RATED = 'claude-sonnet-5-5';
const UNRATED = 'some-new-model';
const VERSION_ID = 'cmversion0000000000000001';

function chargingFor(way: AiChargingWay, overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way,
    unit: way === 'prepaid_unit' ? { key: 'credits', singular: 'credit', plural: 'credits' } : null,
    currencies: way === 'prepaid_unit' ? [] : ['gbp', 'usd'],
    rule: 'per_native_token',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...overrides,
  };
}

/** A per-token version rating {@link RATED} in gbp and in the unit, with no fallback markup. */
function content(overrides: Partial<PriceBookContent> = {}): PriceBookContent {
  return {
    ...emptyPriceBookContent(),
    microsPerUsd: { gbp: 790_000n, unit: 100_000_000n },
    tiers: [{ key: 'standard', label: 'Standard', markupBps: 0 }],
    defaultTier: 'standard',
    fallbackMarkupBps: null,
    tokenRates: {
      [RATED]: {
        gbp: { input: 2_800_000n, output: 14_000_000n },
        unit: { input: 300_000_000n, output: 1_500_000_000n },
      },
    },
    ...overrides,
  };
}

function pricing(versionContent: PriceBookContent): OrgPricing {
  return {
    version: { id: VERSION_ID, number: 1, effectiveFrom: new Date(0), content: versionContent },
    lateVersion: false,
    pinned: false,
    tierKey: 'standard',
    missingTierKey: null,
    markupBps: 0,
    markupOverridden: false,
    ownKeyFeeBps: versionContent.ownKeyFeeBps,
  };
}

/** The refusal `spendCapRefusal` answers for a paid call on `model` as the org, or null. */
function refusalFor(
  model: string | undefined,
  options: { ownKey?: boolean; isLocal?: boolean; quiet?: boolean } = {}
): Promise<SpendCapExceededError | null> {
  return runAsOrg(ORG, () =>
    spendCapRefusal('anthropic', options.isLocal === true, {
      ownKey: options.ownKey,
      quiet: options.quiet,
      model,
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetBalances();
  forgetRatedModels();
  forgetSpendCaps();
  mocks.aiCharging.mockReturnValue(chargingFor('prepaid_money'));
  mocks.resolveOrgPricing.mockResolvedValue(pricing(content()));
  // An account in gbp with plenty of balance: the balance never refuses here.
  mocks.findAccount.mockResolvedValue({ currency: 'gbp', balanceMicros: 1_000_000_000n });
  mocks.aggregateLots.mockResolvedValue({ _sum: { remainingMicros: null } });
  mocks.aggregateCost.mockResolvedValue({ _sum: { totalCostUsd: 0 } });
  mocks.settings.mockResolvedValue({ globalMonthlyBudgetUsd: null });
  mocks.findOrg.mockResolvedValue({ settings: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the unrated-model refusal at the spend gate', () => {
  it('refuses a call on the platform’s key on a model with no rate, before the vendor call', async () => {
    const refused = await refusalFor(UNRATED);

    expect(refused).toBeInstanceOf(SpendCapExceededError);
    expect(refused).toMatchObject({
      cap: 'unrated',
      code: 'model_unrated',
      providerSlug: 'anthropic',
      retriable: false,
    });
    expect(SPEND_CAP_CODES.unrated).toBe('model_unrated');
    expect(isRequestFault(refused)).toBe(true);
    expect(mocks.resolveOrgPricing).toHaveBeenCalledWith(ORG, expect.any(Date));
  });

  it('throws the refusal from the call-time gate', async () => {
    await expect(
      runAsOrg(ORG, () => assertWithinSpendCaps('anthropic', false, { model: UNRATED }))
    ).rejects.toMatchObject({ cap: 'unrated', code: 'model_unrated' });
  });

  it('lets a rated model through', async () => {
    await expect(refusalFor(RATED)).resolves.toBeNull();
  });

  it('refuses a model rated only in another currency than the org’s', async () => {
    mocks.findAccount.mockResolvedValue({ currency: 'usd', balanceMicros: 1_000_000_000n });

    await expect(refusalFor(RATED)).resolves.toMatchObject({ cap: 'unrated' });
  });

  it('reads an account with no currency in the app’s first currency', async () => {
    mocks.findAccount.mockResolvedValue(null);

    // gbp is the app's first currency and rates RATED: no refusal on it.
    await expect(unratedModel(ORG, RATED)).resolves.toBeNull();
    forgetRatedModels();
    await expect(unratedModel(ORG, UNRATED)).resolves.toEqual({
      model: UNRATED,
      priceBookVersionId: VERSION_ID,
    });
  });

  it('reads the unit’s rates under prepaid_unit', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor('prepaid_unit'));
    mocks.resolveOrgPricing.mockResolvedValue(
      pricing(content({ tokenRates: { [RATED]: { unit: { input: 1n, output: 1n } } } }))
    );

    await expect(refusalFor(RATED)).resolves.toBeNull();
    await expect(refusalFor(UNRATED)).resolves.toMatchObject({ cap: 'unrated' });
  });

  it('refuses inside admitted work too: there is no price to charge it at', async () => {
    const refused = await withAdmittedWork(() => refusalFor(UNRATED));

    expect(refused).toMatchObject({ cap: 'unrated' });
  });

  it('logs the refused call with the model and version, unless quiet', async () => {
    await refusalFor(UNRATED);
    expect(logger.warn).toHaveBeenCalledWith(
      'Refusing a paid provider call: the price list has no rate for the model',
      {
        providerSlug: 'anthropic',
        cap: 'unrated',
        orgId: ORG,
        model: UNRATED,
        priceBookVersionId: VERSION_ID,
      }
    );

    vi.mocked(logger.warn).mockClear();
    await expect(refusalFor(UNRATED, { quiet: true })).resolves.toMatchObject({ cap: 'unrated' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  describe('on the platform’s key only', () => {
    it('never refuses a call on the org’s own key, even with an own-key fee', async () => {
      mocks.aiCharging.mockReturnValue(chargingFor('prepaid_money', { ownKeyFee: true }));

      await expect(refusalFor(UNRATED, { ownKey: true })).resolves.toBeNull();
      await expect(unratedModel(ORG, UNRATED, { ownKey: true })).resolves.toBeNull();
      expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    });

    it('never refuses a local call', async () => {
      await expect(refusalFor(UNRATED, { isLocal: true })).resolves.toBeNull();
      expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    });
  });

  describe('nothing changes elsewhere', () => {
    it('with a fallback markup, an unrated model is let through (charged at cost plus it)', async () => {
      mocks.resolveOrgPricing.mockResolvedValue(pricing(content({ fallbackMarkupBps: 2000 })));

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
    });

    it('with a fallback markup of zero, it is let through too', async () => {
      mocks.resolveOrgPricing.mockResolvedValue(pricing(content({ fallbackMarkupBps: 0 })));

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
    });

    it('under cost plus markup nothing is read and nothing refused', async () => {
      mocks.aiCharging.mockReturnValue(chargingFor('prepaid_money', { rule: 'cost_plus_markup' }));

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
      expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    });

    it('under an app’s own rule nothing is refused', async () => {
      mocks.aiCharging.mockReturnValue(chargingFor('prepaid_money', { rule: 'per_document' }));

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
    });

    it('under postpaid nothing is refused', async () => {
      mocks.aiCharging.mockReturnValue(chargingFor('postpaid'));

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
      expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    });

    it('at rest (no way to charge) nothing is refused', async () => {
      mocks.aiCharging.mockReturnValue(null);

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
    });

    it('a caller that names no model is not refused (the gate cannot tell)', async () => {
      await expect(refusalFor(undefined)).resolves.toBeNull();
      expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    });

    it('an exempt org is not refused', async () => {
      mocks.aiCharging.mockReturnValue(chargingFor('prepaid_money', { exempt: () => true }));

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
    });

    it('a call with no org is not refused', async () => {
      await expect(unratedModel(null, UNRATED)).resolves.toBeNull();
    });

    it('with no version published it is not refused (the price book check says why)', async () => {
      mocks.resolveOrgPricing.mockResolvedValue(null);

      await expect(refusalFor(UNRATED)).resolves.toBeNull();
    });
  });

  describe('the order of the refusals', () => {
    it('names the global cap first, and does not read the price list', async () => {
      mocks.settings.mockResolvedValue({ globalMonthlyBudgetUsd: 10 });
      mocks.aggregateCost.mockResolvedValue({ _sum: { totalCostUsd: 10 } });

      await expect(refusalFor(UNRATED)).resolves.toMatchObject({ cap: 'global' });
      expect(mocks.resolveOrgPricing).not.toHaveBeenCalled();
    });

    it('names the org’s cap before it', async () => {
      mocks.findOrg.mockResolvedValue({ settings: { quotas: { monthlyBudgetUsd: 5 } } });
      mocks.aggregateCost.mockResolvedValue({ _sum: { totalCostUsd: 5 } });

      await expect(refusalFor(UNRATED)).resolves.toMatchObject({ cap: 'org' });
    });

    it('names itself before a short balance: a top-up would not make the call priced', async () => {
      mocks.findAccount.mockResolvedValue({ currency: 'gbp', balanceMicros: 0n });

      await expect(refusalFor(UNRATED)).resolves.toMatchObject({ cap: 'unrated' });
      await expect(refusalFor(RATED)).resolves.toMatchObject({ cap: 'balance' });
    });
  });

  describe('its read of the org’s pricing', () => {
    it('is cached per org for the balance’s TTL', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));

      await unratedModel(ORG, UNRATED);
      await unratedModel(ORG, RATED);
      expect(mocks.resolveOrgPricing).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + BALANCE_TTL_MS);
      await unratedModel(ORG, UNRATED);
      expect(mocks.resolveOrgPricing).toHaveBeenCalledTimes(2);
    });

    it('is read again once forgotten, for the org or for all', async () => {
      await unratedModel(ORG, UNRATED);
      forgetRatedModels(ORG);
      await unratedModel(ORG, UNRATED);
      forgetRatedModels();
      await unratedModel(ORG, UNRATED);

      expect(mocks.resolveOrgPricing).toHaveBeenCalledTimes(3);
    });

    it('that fails is skipped and logged, and not kept as an answer', async () => {
      mocks.resolveOrgPricing.mockRejectedValueOnce(new Error('database down'));

      await expect(unratedModel(ORG, UNRATED)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        "Spend caps: the org's price list could not be read, so the model is not checked",
        { orgId: ORG, model: UNRATED, error: 'database down' }
      );

      await expect(unratedModel(ORG, UNRATED)).resolves.toMatchObject({ model: UNRATED });
      expect(mocks.resolveOrgPricing).toHaveBeenCalledTimes(2);
    });

    it('that fails with something not an Error still logs it', async () => {
      mocks.resolveOrgPricing.mockRejectedValueOnce('boom');

      await expect(unratedModel(ORG, UNRATED)).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.any(String), {
        orgId: ORG,
        model: UNRATED,
        error: 'boom',
      });
    });
  });
});
