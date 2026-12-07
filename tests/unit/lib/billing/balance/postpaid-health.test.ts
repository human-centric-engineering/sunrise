/**
 * Unit Tests: the postpaid config-health reads (§144 t-1221)
 *
 * `postpaidOrgsNotBilled()` and `postpaidCurrencyMismatches()` over a mocked
 * `$queryRaw`: they answer empty without a query unless the app bills AI use
 * after the period, read across orgs under the audited system scope only at
 * `multi`, drop orgs the app exempts from charging, and look back 31 days
 * for the provider in use. The SQL itself is the smoke test's.
 *
 * @see lib/billing/balance/postpaid.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiCharging } from '@/lib/billing/ai-charging';

const state = vi.hoisted(() => ({
  charging: null as AiCharging | null,
  multi: true,
  exempt: new Set<string>(),
}));

const mockQueryRaw = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/client', () => ({ prisma: { $queryRaw: mockQueryRaw } }));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => state.charging,
  // One plan bills the postpaid meter, one does not.
  registeredPlans: () => [
    { key: 'metered', meteredItems: { ai_charge_minor: {} } },
    { key: 'flat', meteredItems: {} },
  ],
}));
const mockRunAsSystem = vi.hoisted(() =>
  vi.fn(async (_reason: string, fn: () => Promise<unknown>) => fn())
);
const mockRunAsOrg = vi.hoisted(() =>
  vi.fn(async (_orgId: string, fn: () => Promise<unknown>) => fn())
);
vi.mock('@/lib/tenancy/context', () => ({
  isMultiTenant: () => state.multi,
  runAsSystem: mockRunAsSystem,
  runAsOrg: mockRunAsOrg,
}));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  POSTPAID_HEALTH_WINDOW_MS,
  postpaidCurrencyMismatches,
  postpaidOrgsNotBilled,
} from '@/lib/billing/balance/postpaid';

const NOW = new Date('2026-12-10T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function charging(
  way: AiCharging['way'],
  exempt: (ctx: { orgId: string }) => boolean = () => false
) {
  // Only the fields these reads touch; the rest of the config is not theirs.
  return { way, currencies: ['usd'], exempt } as unknown as AiCharging;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.charging = charging('postpaid', ({ orgId }) => state.exempt.has(orgId));
  state.multi = true;
  state.exempt = new Set();
  mockQueryRaw.mockReset();
  mockQueryRaw.mockResolvedValue([]);
});

describe('postpaidOrgsNotBilled', () => {
  it.each([
    ['the app charges nothing', null],
    ['the app charges before the call', charging('prepaid_unit')],
  ])('is empty and reads nothing when %s', async (_name, value) => {
    state.charging = value;

    expect(await postpaidOrgsNotBilled('stripe', NOW)).toEqual([]);

    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockRunAsSystem).not.toHaveBeenCalled();
  });

  it('reads across orgs under the audited system scope at multi', async () => {
    mockQueryRaw.mockResolvedValue([{ orgId: 'org_a' }, { orgId: 'org_b' }]);

    const orgs = await postpaidOrgsNotBilled('stripe', NOW);

    expect(orgs).toEqual(['org_a', 'org_b']);
    expect(mockRunAsSystem).toHaveBeenCalledTimes(1);
    expect(mockRunAsSystem).toHaveBeenCalledWith(
      'billing: postpaid orgs with no live subscription',
      expect.any(Function)
    );
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
  });

  it('reads without a scope at single', async () => {
    state.multi = false;
    mockQueryRaw.mockResolvedValue([{ orgId: 'org_a' }]);

    expect(await postpaidOrgsNotBilled('stripe', NOW)).toEqual(['org_a']);

    expect(mockRunAsSystem).not.toHaveBeenCalled();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
  });

  it('drops the orgs the app exempts from charging', async () => {
    state.exempt = new Set(['org_b']);
    mockQueryRaw.mockResolvedValue([{ orgId: 'org_a' }, { orgId: 'org_b' }, { orgId: 'org_c' }]);

    expect(await postpaidOrgsNotBilled('stripe', NOW)).toEqual(['org_a', 'org_c']);
  });

  it('asks about the provider in use and the 31 days before now', async () => {
    await postpaidOrgsNotBilled('stripe', NOW);

    const [, ...values] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(POSTPAID_HEALTH_WINDOW_MS).toBe(31 * DAY_MS);
    // Only a subscription on a plan billing ai_charge_minor counts as billing them.
    expect(values).toEqual([new Date(NOW.getTime() - 31 * DAY_MS), 'stripe', ['metered']]);
  });

  it('passes no provider through as null, so no subscription can match', async () => {
    await postpaidOrgsNotBilled(null, NOW);

    const [, ...values] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(values[1]).toBeNull();
  });
});

describe('postpaidCurrencyMismatches', () => {
  it.each([
    ['the app charges nothing', null],
    ['the app charges before the call', charging('prepaid_money')],
  ])('is empty and reads nothing when %s', async (_name, value) => {
    state.charging = value;

    expect(await postpaidCurrencyMismatches()).toEqual([]);

    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockRunAsSystem).not.toHaveBeenCalled();
  });

  it('returns the orgs found, reading under the audited system scope at multi', async () => {
    const found = [{ orgId: 'org_a', accountCurrency: 'usd', subscriptionCurrency: 'gbp' }];
    mockQueryRaw.mockResolvedValue(found);

    expect(await postpaidCurrencyMismatches()).toEqual(found);

    expect(mockRunAsSystem).toHaveBeenCalledWith(
      'billing: postpaid orgs whose subscription currency differs',
      expect.any(Function)
    );
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
  });

  it('compares the subscription with the account’s currency, or the app’s first while it has none', async () => {
    mockQueryRaw.mockResolvedValue([]);

    await postpaidCurrencyMismatches();

    const [strings, ...values] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?');
    expect(sql).toContain('COALESCE(a."currency", ?) IS DISTINCT FROM s."currency"');
    expect(values).toEqual(['usd', 'usd']);
  });

  it('reads without a scope at single', async () => {
    state.multi = false;

    await postpaidCurrencyMismatches();

    expect(mockRunAsSystem).not.toHaveBeenCalled();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
  });
});
