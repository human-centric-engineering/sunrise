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

const state = vi.hoisted(() => ({
  charging: null as null | { way: string },
  published: false,
  missing: [] as { orgId: string; versionId: string; tierKey: string }[],
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => state.charging,
  fallbackPlan: () => null,
}));
vi.mock('@/lib/billing/price-book', () => ({
  hasPublishedPriceBook: vi.fn(async () => state.published),
  orgsMissingTier: vi.fn(async () => state.missing),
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
});

describe('AI charging config-health checks', () => {
  it('neither applies while the app charges nothing', async () => {
    expect((await check('ai_charging_price_book')).applicable).toBe(false);
    expect((await check('ai_charging_missing_tier')).applicable).toBe(false);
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
});
