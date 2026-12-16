/**
 * Tests: the monthly spend caps and their call-time gate (§110 t-788).
 *
 * `assertWithinSpendCaps` runs before every paid vendor call (the provider
 * manager's Proxy), so it is what holds workflows, evaluations and jobs to the
 * org and global caps. These tests pin what it refuses, what it never refuses
 * (a local provider), which org it asks about, and the cached totals that keep
 * it from summing a month of cost rows on every call, and the chat turn's hold
 * on paid calls for its agent's own cap (`withPaidCallHold`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mockMode = vi.hoisted(() => ({ value: 'single' }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, key) =>
        key === 'TENANCY_MODE' ? mockMode.value : (Reflect.get(target, key) as unknown),
    }),
  };
});

const db = vi.hoisted(() => ({
  aiCostLog: { aggregate: vi.fn() },
  aiOrchestrationSettings: { findUnique: vi.fn() },
  org: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: db }));
const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));
// The prepaid balance (§144 t-1216) is the gate's own tests; here it is asked, and answers.
// The unrated-model check (§144 t-1224) likewise: `unrated-model.test.ts` runs it for real.
const balance = vi.hoisted(() => ({ shortfall: vi.fn(), unrated: vi.fn() }));
vi.mock('@/lib/billing/balance/gate', () => ({
  balanceShortfall: balance.shortfall,
  unratedModel: balance.unrated,
}));

import {
  SPEND_TOTAL_TTL_MS,
  CAP_SETTING_TTL_MS,
  SpendCapExceededError,
  assertWithinSpendCaps,
  forgetOrgCap,
  forgetSpendCaps,
  getMonthToDateGlobalSpend,
  getMonthToDateOrgSpend,
  getOrgCapState,
  globalCapStateOrSkip,
  noteSpend,
  orgCapStateOrSkip,
  spendCapRefusal,
  runAsOperatorPaidCall,
  orgBudgetWindow,
  utcMonthStart,
  utcMonthWindow,
  withPaidCallHold,
  type PaidCallHold,
  type SpendCap,
} from '@/lib/orchestration/llm/spend-caps';
import { invalidateOrchestrationSettingsCache } from '@/lib/orchestration/settings';
import { isRequestFault } from '@/lib/orchestration/llm/provider';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { getTenantContext, runAsOrg } from '@/lib/tenancy/context';
import {
  __resetEntitlementRegistryForTests,
  registerOrgBudgetWindow,
} from '@/lib/tenancy/entitlements';

const ORG_A = 'cmorg0000000000000000orga';
const ORG_B = 'cmorg0000000000000000orgb';

/** Spend per org; a global total is the sum of every org's. */
let spendByOrg: Record<string, number>;
/** Each org's `Org.settings`. */
let settingsByOrg: Record<string, unknown>;
let globalCap: number | null;

beforeEach(() => {
  forgetSpendCaps();
  vi.clearAllMocks();
  balance.shortfall.mockResolvedValue(null);
  balance.unrated.mockResolvedValue(null);
  mockMode.value = 'single';
  spendByOrg = {};
  settingsByOrg = {};
  globalCap = null;
  db.aiCostLog.aggregate.mockImplementation(async (args: { where: { orgId?: string } }) => {
    const total =
      args.where.orgId !== undefined
        ? (spendByOrg[args.where.orgId] ?? 0)
        : Object.values(spendByOrg).reduce((sum, v) => sum + v, 0);
    return { _sum: { totalCostUsd: total } };
  });
  db.aiOrchestrationSettings.findUnique.mockImplementation(async () => ({
    globalMonthlyBudgetUsd: globalCap,
  }));
  db.org.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
    args.where.id in settingsByOrg ? { settings: settingsByOrg[args.where.id] } : null
  );
});

afterEach(() => {
  vi.useRealTimers();
});

const capOrg = (orgId: string, monthlyBudgetUsd: number) => {
  settingsByOrg[orgId] = { quotas: { monthlyBudgetUsd } };
};

/** The cap the gate refused on, or `null` when it let the call through. */
async function refusal(run: () => Promise<void>): Promise<SpendCap | null> {
  try {
    await run();
    return null;
  } catch (err) {
    if (err instanceof SpendCapExceededError) return err.cap;
    throw err;
  }
}

describe('utcMonthStart', () => {
  it('is midnight UTC on the first of the month, whatever the time of day', () => {
    expect(utcMonthStart(new Date('2026-10-31T23:59:59.999Z')).toISOString()).toBe(
      '2026-10-01T00:00:00.000Z'
    );
    expect(utcMonthStart(new Date('2026-11-01T00:00:00.000Z')).toISOString()).toBe(
      '2026-11-01T00:00:00.000Z'
    );
  });
});

describe('assertWithinSpendCaps', () => {
  it("refuses a paid call once the org's spend reaches its cap", async () => {
    capOrg(INSTALL_ORG_ID, 50);
    spendByOrg[INSTALL_ORG_ID] = 50;

    const err = await assertWithinSpendCaps('openai', false).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SpendCapExceededError);
    expect(err).toMatchObject({ cap: 'org', code: 'org_budget_exceeded', retriable: false });
    // A request fault: not retried, not failed over, kept off the breaker.
    expect(isRequestFault(err)).toBe(true);
  });

  it('lets a paid call through below the cap', async () => {
    capOrg(INSTALL_ORG_ID, 50);
    spendByOrg[INSTALL_ORG_ID] = 49.99;

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();
  });

  it('never refuses a local provider, which costs nothing — not even under a cap of 0', async () => {
    capOrg(INSTALL_ORG_ID, 0);
    globalCap = 0;

    expect(await refusal(() => assertWithinSpendCaps('ollama', true))).toBeNull();
    // It does not even read the caps for one.
    expect(db.aiCostLog.aggregate).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a local call reads nothing
  });

  it('treats a cap of 0 as "no paid calls"', async () => {
    capOrg(INSTALL_ORG_ID, 0);

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('org');
  });

  it('refuses on the global cap, on every org’s combined spend', async () => {
    globalCap = 100;
    spendByOrg[ORG_A] = 60;
    spendByOrg[ORG_B] = 40;
    mockMode.value = 'multi';

    expect(await refusal(() => runAsOrg(ORG_A, () => assertWithinSpendCaps('openai', false)))).toBe(
      'global'
    );
  });

  it('names the global cap when both are reached: no admin of the org can lift it', async () => {
    globalCap = 10;
    capOrg(INSTALL_ORG_ID, 10);
    spendByOrg[INSTALL_ORG_ID] = 20;

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('global');
  });

  it('asks about the org the call is made for at multi, and no other', async () => {
    mockMode.value = 'multi';
    capOrg(ORG_A, 10);
    capOrg(ORG_B, 10);
    spendByOrg[ORG_A] = 15;
    spendByOrg[ORG_B] = 5;

    expect(await refusal(() => runAsOrg(ORG_A, () => assertWithinSpendCaps('openai', false)))).toBe(
      'org'
    );
    expect(
      await refusal(() => runAsOrg(ORG_B, () => assertWithinSpendCaps('openai', false)))
    ).toBeNull();
  });

  it('asks about the install org at single when no org was entered', async () => {
    capOrg(INSTALL_ORG_ID, 1);
    spendByOrg[INSTALL_ORG_ID] = 2;

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('org');
    expect(db.org.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: INSTALL_ORG_ID } })
    );
  });

  it('skips a cap it cannot read rather than stopping every call', async () => {
    capOrg(INSTALL_ORG_ID, 1);
    spendByOrg[INSTALL_ORG_ID] = 2;
    db.org.findUnique.mockRejectedValue(new Error('db down'));
    db.aiOrchestrationSettings.findUnique.mockRejectedValue(new Error('db down'));

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Spend caps: the org cap could not be read, so it is skipped',
      expect.objectContaining({ orgId: INSTALL_ORG_ID, providerSlug: 'openai', error: 'db down' })
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Spend caps: the global cap could not be read, so it is skipped',
      expect.objectContaining({ providerSlug: 'openai', error: 'db down' })
    );
  });

  it('lets everything through when no cap is set', async () => {
    spendByOrg[INSTALL_ORG_ID] = 1_000_000;

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();
  });
});

describe('getOrgCapState', () => {
  it('is null for no org, and for an org with no cap', async () => {
    settingsByOrg[ORG_A] = null;

    await expect(getOrgCapState(null)).resolves.toBeNull();
    await expect(getOrgCapState(ORG_A)).resolves.toBeNull();
  });

  it("filters the org's spend on its id from the start of the UTC month", async () => {
    capOrg(ORG_A, 25);
    spendByOrg[ORG_A] = 30;

    await expect(getOrgCapState(ORG_A)).resolves.toEqual({
      limit: 25,
      spent: 30,
      exceeded: true,
      window: utcMonthWindow(),
    });
    expect(db.aiCostLog.aggregate).toHaveBeenCalledWith({
      where: { orgId: ORG_A, createdAt: { gte: utcMonthStart() }, ownKey: false },
      _sum: { totalCostUsd: true },
    });
  });
});

describe("an org's budget window (t-1150)", () => {
  const NOW = new Date('2026-11-20T12:00:00Z');
  /** A trial that straddles two calendar months. */
  const TRIAL = { from: new Date('2026-11-10T00:00:00Z'), to: new Date('2026-12-10T00:00:00Z') };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    __resetEntitlementRegistryForTests();
  });

  afterEach(() => {
    __resetEntitlementRegistryForTests();
  });

  it('is the UTC calendar month when the app registers no window', async () => {
    await expect(orgBudgetWindow(ORG_A)).resolves.toEqual({
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-12-01T00:00:00Z'),
    });
  });

  it("sums the org's spend over the app's window, and reports it on the cap state", async () => {
    const windowFn = vi.fn(() => TRIAL);
    registerOrgBudgetWindow(windowFn);
    capOrg(ORG_A, 25);
    spendByOrg[ORG_A] = 30;

    await expect(getOrgCapState(ORG_A)).resolves.toEqual({
      limit: 25,
      spent: 30,
      exceeded: true,
      window: TRIAL,
    });
    expect(windowFn).toHaveBeenCalledWith({ orgId: ORG_A, now: NOW });
    expect(db.aiCostLog.aggregate).toHaveBeenCalledWith({
      where: {
        orgId: ORG_A,
        createdAt: { gte: TRIAL.from, lt: TRIAL.to },
        ownKey: false,
      },
      _sum: { totalCostUsd: true },
    });
  });

  it("refuses a paid call once the org's spend in its window reaches the cap", async () => {
    registerOrgBudgetWindow(() => TRIAL);
    capOrg(ORG_A, 25);
    spendByOrg[ORG_A] = 25;

    expect(await refusal(() => runAsOrg(ORG_A, () => assertWithinSpendCaps('openai', false)))).toBe(
      'org'
    );
  });

  it('runs the window function as the org it answers for, whatever org asks', async () => {
    let seenOrg: string | null | undefined;
    registerOrgBudgetWindow(() => {
      seenOrg = getTenantContext()?.orgId;
      return TRIAL;
    });

    await runAsOrg(ORG_B, () => orgBudgetWindow(ORG_A));

    expect(seenOrg).toBe(ORG_A);
  });

  it.each([
    ['throws', () => Promise.reject(new Error('trial row missing'))],
    ['answers no window', () => ({ from: 'yesterday', to: 'tomorrow' })],
    [
      'answers a window that has ended',
      () => ({ from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-11-01T00:00:00Z') }),
    ],
  ])('falls back to the month, and logs it, when the window function %s', async (_, fn) => {
    registerOrgBudgetWindow(fn as unknown as () => typeof TRIAL);

    await expect(orgBudgetWindow(ORG_A)).resolves.toEqual(utcMonthWindow(NOW));
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Spend caps: the app's budget window failed, so the org's budget counts over the calendar month",
      expect.objectContaining({ orgId: ORG_A })
    );
  });

  it('keeps the cap enforced when the window fails, over the month', async () => {
    registerOrgBudgetWindow(() => {
      throw new Error('down');
    });
    capOrg(ORG_A, 10);
    spendByOrg[ORG_A] = 12;

    await expect(getOrgCapState(ORG_A)).resolves.toMatchObject({
      exceeded: true,
      window: utcMonthWindow(NOW),
    });
  });

  it('caches the window per org, and asks again after the TTL or once now passes its end', async () => {
    const short = { from: new Date('2026-11-20T00:00:00Z'), to: new Date('2026-11-20T12:00:20Z') };
    const windowFn = vi.fn(() => short);
    registerOrgBudgetWindow(windowFn);

    await orgBudgetWindow(ORG_A);
    await orgBudgetWindow(ORG_A);
    await orgBudgetWindow(ORG_B);
    expect(windowFn).toHaveBeenCalledTimes(2); // once per org

    // Past the window's end, inside the TTL: asked again.
    vi.setSystemTime(new Date('2026-11-20T12:00:25Z'));
    windowFn.mockReturnValue({ from: short.to, to: new Date('2026-11-21T00:00:00Z') });
    await orgBudgetWindow(ORG_A);
    expect(windowFn).toHaveBeenCalledTimes(3);

    // Past the TTL: asked again.
    vi.setSystemTime(new Date(Date.now() + CAP_SETTING_TTL_MS));
    await orgBudgetWindow(ORG_A);
    expect(windowFn).toHaveBeenCalledTimes(4);
  });

  it('asks once, not once per caller, when concurrent callers find the cached window ended', async () => {
    const first = { from: new Date('2026-11-20T00:00:00Z'), to: new Date('2026-11-20T12:00:10Z') };
    const next = { from: first.to, to: new Date('2026-11-21T00:00:00Z') };
    const windowFn = vi.fn(() => first);
    registerOrgBudgetWindow(windowFn);
    await orgBudgetWindow(ORG_A);

    vi.setSystemTime(new Date('2026-11-20T12:00:15Z')); // past `first`, inside the TTL
    windowFn.mockReturnValue(next);
    const answers = await Promise.all([
      orgBudgetWindow(ORG_A),
      orgBudgetWindow(ORG_A),
      orgBudgetWindow(ORG_A),
    ]);

    expect(answers).toEqual([next, next, next]);
    expect(windowFn).toHaveBeenCalledTimes(2);
  });

  it('asks for the window again after forgetOrgCap, as a plan change can start a new cycle', async () => {
    const windowFn = vi.fn(() => TRIAL);
    registerOrgBudgetWindow(windowFn);
    await orgBudgetWindow(ORG_A);

    forgetOrgCap(ORG_A);
    await orgBudgetWindow(ORG_A);

    expect(windowFn).toHaveBeenCalledTimes(2);
  });

  it("adds this process's spend to the org's total only when it falls inside the window", async () => {
    registerOrgBudgetWindow(() => TRIAL);
    spendByOrg[ORG_A] = 10;
    await getMonthToDateOrgSpend(ORG_A);

    noteSpend(ORG_A, 2, NOW);
    noteSpend(ORG_A, 5, new Date('2026-11-05T00:00:00Z')); // before the trial began

    expect(await getMonthToDateOrgSpend(ORG_A)).toBe(12);
  });
});

describe('the cached month-to-date totals', () => {
  it('serves repeat reads from the cache within the TTL, and reads again after it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-13T12:00:00Z'));
    spendByOrg[ORG_A] = 5;

    expect(await getMonthToDateGlobalSpend()).toBe(5);
    spendByOrg[ORG_A] = 9; // another process's spend
    expect(await getMonthToDateGlobalSpend()).toBe(5);
    expect(db.aiCostLog.aggregate).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(Date.now() + SPEND_TOTAL_TTL_MS));
    expect(await getMonthToDateGlobalSpend()).toBe(9);
    expect(db.aiCostLog.aggregate).toHaveBeenCalledTimes(2);
  });

  it('shares one query between concurrent misses', async () => {
    spendByOrg[ORG_A] = 3;

    const totals = await Promise.all([
      getMonthToDateOrgSpend(ORG_A),
      getMonthToDateOrgSpend(ORG_A),
      getMonthToDateOrgSpend(ORG_A),
    ]);

    expect(totals).toEqual([3, 3, 3]);
    expect(db.aiCostLog.aggregate).toHaveBeenCalledTimes(1);
  });

  it("adds this process's own spend at once, to its org and to the global total", async () => {
    spendByOrg[ORG_A] = 10;
    await getMonthToDateGlobalSpend();
    await getMonthToDateOrgSpend(ORG_A);
    await getMonthToDateOrgSpend(ORG_B);

    noteSpend(ORG_A, 2.5);

    expect(await getMonthToDateGlobalSpend()).toBe(12.5);
    expect(await getMonthToDateOrgSpend(ORG_A)).toBe(12.5);
    expect(await getMonthToDateOrgSpend(ORG_B)).toBe(0);
    // Still from the cache: the row was counted without a query.
    expect(db.aiCostLog.aggregate).toHaveBeenCalledTimes(3);
  });

  it('counts a NULL-org row towards the global total only, and ignores a free one', async () => {
    await getMonthToDateGlobalSpend();
    await getMonthToDateOrgSpend(ORG_A);

    noteSpend(null, 4);
    noteSpend(ORG_A, 0);

    expect(await getMonthToDateGlobalSpend()).toBe(4);
    expect(await getMonthToDateOrgSpend(ORG_A)).toBe(0);
  });

  it('lets the gate refuse on spend this process has just made', async () => {
    capOrg(INSTALL_ORG_ID, 10);
    spendByOrg[INSTALL_ORG_ID] = 9;
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();

    noteSpend(INSTALL_ORG_ID, 1);

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('org');
  });

  it('starts again at a new month rather than carrying last month’s total', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-31T23:59:59Z'));
    spendByOrg[ORG_A] = 50;
    expect(await getMonthToDateOrgSpend(ORG_A)).toBe(50);

    vi.setSystemTime(new Date('2026-11-01T00:00:01Z'));
    spendByOrg[ORG_A] = 0;
    expect(await getMonthToDateOrgSpend(ORG_A)).toBe(0);
    expect(db.aiCostLog.aggregate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          orgId: ORG_A,
          createdAt: { gte: new Date('2026-11-01T00:00:00Z') },
          ownKey: false,
        },
      })
    );
  });

  it('does not keep a failed read: the next caller asks again', async () => {
    db.aiCostLog.aggregate.mockRejectedValueOnce(new Error('timeout'));

    await expect(getMonthToDateOrgSpend(ORG_A)).rejects.toThrow('timeout');
    spendByOrg[ORG_A] = 7;
    await expect(getMonthToDateOrgSpend(ORG_A)).resolves.toBe(7);
  });
});

describe('the cached caps', () => {
  it('reads each cap once while warm, so a gated call makes no database read', async () => {
    capOrg(INSTALL_ORG_ID, 100);
    globalCap = 1000;

    await assertWithinSpendCaps('openai', false);
    await assertWithinSpendCaps('openai', false);
    await assertWithinSpendCaps('openai', false);

    expect(db.org.findUnique).toHaveBeenCalledTimes(1);
    expect(db.aiOrchestrationSettings.findUnique).toHaveBeenCalledTimes(1);
    // One org total and one global total, both still within their TTL.
    expect(db.aiCostLog.aggregate).toHaveBeenCalledTimes(2);
  });

  it("enforces an org's new cap at once after forgetOrgCap", async () => {
    capOrg(INSTALL_ORG_ID, 100);
    spendByOrg[INSTALL_ORG_ID] = 50;
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();

    capOrg(INSTALL_ORG_ID, 40); // lowered by an admin
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();
    forgetOrgCap(INSTALL_ORG_ID);

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('org');
  });

  it('reads the global cap from the settings cache, so clearing that enforces a new one at once', async () => {
    spendByOrg[INSTALL_ORG_ID] = 50;
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();

    globalCap = 10;
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();
    // What the settings PATCH and the backup importer call after a write.
    invalidateOrchestrationSettingsCache();

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('global');
  });

  it('reads a cap again once its TTL has passed, for a write made in another process', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-13T12:00:00Z'));
    spendByOrg[INSTALL_ORG_ID] = 50;
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();

    capOrg(INSTALL_ORG_ID, 40);
    vi.setSystemTime(new Date(Date.now() + CAP_SETTING_TTL_MS));

    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBe('org');
  });
});

describe('spendCapRefusal', () => {
  it('returns the refusal rather than throwing it, for provider selection', async () => {
    capOrg(INSTALL_ORG_ID, 5);
    spendByOrg[INSTALL_ORG_ID] = 5;

    const refused = await spendCapRefusal('openai', false);

    expect(refused).toBeInstanceOf(SpendCapExceededError);
    expect(refused).toMatchObject({ cap: 'org', providerSlug: 'openai' });
    await expect(spendCapRefusal('ollama', true)).resolves.toBeNull();
  });

  it('with `quiet`, refuses the same but logs no refused call, as an ask ahead of any call (§137 t-1057)', async () => {
    capOrg(INSTALL_ORG_ID, 5);
    spendByOrg[INSTALL_ORG_ID] = 5;

    await expect(spendCapRefusal('openai', false, { quiet: true })).resolves.toMatchObject({
      cap: 'org',
    });
    const refusedCall = (message: unknown) =>
      typeof message === 'string' && message.startsWith('Refusing a');
    expect(mockLogger.warn.mock.calls.filter(([m]) => refusedCall(m))).toHaveLength(0);

    // Without it, the same refusal is logged.
    await spendCapRefusal('openai', false);
    expect(mockLogger.warn.mock.calls.filter(([m]) => refusedCall(m))).toHaveLength(1);
  });

  it('with `quiet`, logs no refused own-key call either', async () => {
    const hold: PaidCallHold = { cap: 'org', agentCapReached: true };
    const asked = await drainOne(
      withPaidCallHold(
        hold,
        (async function* () {
          yield await spendCapRefusal('anthropic', false, { ownKey: true, quiet: true });
        })()
      )
    );

    expect(asked).toMatchObject({ cap: 'agent' });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});

describe('a call the operator pays for (§132 t-1252)', () => {
  it("is not held to the org's cap", async () => {
    mockMode.value = 'multi';
    capOrg(ORG_A, 10);
    spendByOrg[ORG_A] = 15;
    // As the real gate answers: no org, no balance to fall short of.
    balance.shortfall.mockImplementation(async (orgId: string | null) =>
      orgId === null ? null : { balanceMicros: 0n, reserveMicros: 5_000_000n }
    );

    expect(await refusal(() => runAsOrg(ORG_A, () => assertWithinSpendCaps('openai', false)))).toBe(
      'org'
    );

    expect(
      await refusal(() =>
        runAsOrg(ORG_A, () => runAsOperatorPaidCall(() => assertWithinSpendCaps('openai', false)))
      )
    ).toBeNull();
    expect(balance.shortfall).toHaveBeenLastCalledWith(null);
  });

  it('is still held to the global cap: the spend is the operator’s', async () => {
    mockMode.value = 'multi';
    globalCap = 10;
    spendByOrg[ORG_A] = 15;
    expect(
      await refusal(() =>
        runAsOrg(ORG_A, () => runAsOperatorPaidCall(() => assertWithinSpendCaps('openai', false)))
      )
    ).toBe('global');
  });
});

describe('a call the operator pays for, and the balance (§132 t-1252)', () => {
  it("is not held to the org's prepaid balance", async () => {
    mockMode.value = 'multi';
    balance.shortfall.mockImplementation(async (orgId: string | null) =>
      orgId === null ? null : { balanceMicros: 0n, reserveMicros: 5_000_000n }
    );

    expect(await refusal(() => runAsOrg(ORG_B, () => assertWithinSpendCaps('openai', false)))).toBe(
      'balance'
    );
    expect(
      await refusal(() =>
        runAsOrg(ORG_B, () => runAsOperatorPaidCall(() => assertWithinSpendCaps('openai', false)))
      )
    ).toBeNull();
  });
});

describe('the balance cap (§144 t-1216)', () => {
  const SHORT = { balanceMicros: 1_000_000n, reserveMicros: 5_000_000n };
  const balanceRefusals = () =>
    mockLogger.warn.mock.calls.filter(([m]) => typeof m === 'string' && m.includes('prepaid'));

  it('refuses a paid call with the balance cap and code when the balance is short', async () => {
    balance.shortfall.mockResolvedValue(SHORT);

    const err = await assertWithinSpendCaps('openai', false).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SpendCapExceededError);
    expect(err).toMatchObject({
      cap: 'balance',
      code: 'balance_too_low',
      providerSlug: 'openai',
      retriable: false,
    });
    expect(isRequestFault(err)).toBe(true);
    expect(balance.shortfall).toHaveBeenCalledWith(INSTALL_ORG_ID);
  });

  it('asks the balance about the org the call runs as', async () => {
    balance.shortfall.mockResolvedValue(null);

    await runAsOrg(ORG_A, () => spendCapRefusal('openai', false));

    expect(balance.shortfall).toHaveBeenCalledWith(ORG_A);
  });

  it('logs the refused call with the figures as decimal strings, unless quiet', async () => {
    balance.shortfall.mockResolvedValue(SHORT);

    await spendCapRefusal('openai', false);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Refusing a paid provider call: the prepaid balance is below the reserve',
      {
        providerSlug: 'openai',
        cap: 'balance',
        orgId: INSTALL_ORG_ID,
        balanceMicros: '1000000',
        reserveMicros: '5000000',
      }
    );
  });

  it('with `quiet`, refuses the same and logs nothing', async () => {
    balance.shortfall.mockResolvedValue(SHORT);

    await expect(spendCapRefusal('openai', false, { quiet: true })).resolves.toMatchObject({
      cap: 'balance',
    });
    expect(balanceRefusals()).toHaveLength(0);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('never asks about a local call', async () => {
    balance.shortfall.mockResolvedValue(SHORT);

    await expect(spendCapRefusal('ollama', true)).resolves.toBeNull();
    expect(balance.shortfall).not.toHaveBeenCalled();
  });

  it('is named after the global cap, and the balance is not asked', async () => {
    globalCap = 10;
    spendByOrg[ORG_B] = 10;
    balance.shortfall.mockResolvedValue(SHORT);

    const refused = await spendCapRefusal('openai', false);

    expect(refused).toMatchObject({ cap: 'global', code: 'global_budget_exceeded' });
    expect(balance.shortfall).not.toHaveBeenCalled();
    expect(balanceRefusals()).toHaveLength(0);
  });

  it('is named after the org’s cap, and the balance is not asked', async () => {
    capOrg(INSTALL_ORG_ID, 5);
    spendByOrg[INSTALL_ORG_ID] = 5;
    balance.shortfall.mockResolvedValue(SHORT);

    const refused = await spendCapRefusal('openai', false);

    expect(refused).toMatchObject({ cap: 'org', code: 'org_budget_exceeded' });
    expect(balance.shortfall).not.toHaveBeenCalled();
    expect(balanceRefusals()).toHaveLength(0);
  });

  it('is named before the chat turn’s hold for its agent’s cap', async () => {
    balance.shortfall.mockResolvedValue(SHORT);
    const hold: PaidCallHold = { cap: 'agent' };
    async function* turn(): AsyncGenerator<SpendCap | null, void, unknown> {
      const refused = await spendCapRefusal('openai', false);
      yield refused?.cap ?? null;
    }

    expect(await drainOne(withPaidCallHold(hold, turn()))).toBe('balance');
  });

  it('leaves the turn’s hold to name the agent’s cap when the balance has no objection', async () => {
    balance.shortfall.mockResolvedValue(null);
    const hold: PaidCallHold = { cap: 'agent' };
    async function* turn(): AsyncGenerator<SpendCap | null, void, unknown> {
      const refused = await spendCapRefusal('openai', false);
      yield refused?.cap ?? null;
    }

    expect(await drainOne(withPaidCallHold(hold, turn()))).toBe('agent');
  });

  describe('on the org’s own key', () => {
    it('refuses a short balance when the app charges an own-key fee, asking as an own-key call', async () => {
      balance.shortfall.mockResolvedValue(SHORT);

      const refused = await spendCapRefusal('anthropic', false, { ownKey: true });

      expect(refused).toMatchObject({ cap: 'balance', code: 'balance_too_low' });
      expect(balance.shortfall).toHaveBeenCalledWith(INSTALL_ORG_ID, { ownKey: true });
      // No monthly cap is read for an own-key call.
      expect(db.aiCostLog.aggregate).not.toHaveBeenCalled();
    });

    it('with `quiet`, refuses a short balance without logging', async () => {
      balance.shortfall.mockResolvedValue(SHORT);

      await expect(
        spendCapRefusal('anthropic', false, { ownKey: true, quiet: true })
      ).resolves.toMatchObject({ cap: 'balance' });
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('names the balance before the agent’s cap', async () => {
      balance.shortfall.mockResolvedValue(SHORT);
      const hold: PaidCallHold = { cap: 'agent', agentCapReached: true };
      async function* turn(): AsyncGenerator<SpendCap | null, void, unknown> {
        const refused = await spendCapRefusal('anthropic', false, { ownKey: true });
        yield refused?.cap ?? null;
      }

      expect(await drainOne(withPaidCallHold(hold, turn()))).toBe('balance');
    });

    it('passes when the balance has no objection (no fee charged), whatever the monthly caps say', async () => {
      capOrg(INSTALL_ORG_ID, 5);
      spendByOrg[INSTALL_ORG_ID] = 5;
      balance.shortfall.mockResolvedValue(null);

      await expect(spendCapRefusal('anthropic', false, { ownKey: true })).resolves.toBeNull();
    });
  });

  describe('with the balance answering null (at rest, admitted work)', () => {
    it('passes a call nothing else holds', async () => {
      await expect(spendCapRefusal('openai', false)).resolves.toBeNull();
      await expect(assertWithinSpendCaps('openai', false)).resolves.toBeUndefined();
    });

    it('still refuses on the org’s cap exactly as before', async () => {
      capOrg(INSTALL_ORG_ID, 5);
      spendByOrg[INSTALL_ORG_ID] = 5;

      await expect(spendCapRefusal('openai', false)).resolves.toMatchObject({ cap: 'org' });
    });

    it('still refuses on the global cap exactly as before', async () => {
      globalCap = 10;
      spendByOrg[ORG_A] = 10;

      await expect(spendCapRefusal('openai', false)).resolves.toMatchObject({ cap: 'global' });
    });

    it('still refuses an own-key call on the agent’s cap exactly as before', async () => {
      const hold: PaidCallHold = { cap: null, agentCapReached: true };
      async function* turn(): AsyncGenerator<SpendCap | null, void, unknown> {
        const refused = await spendCapRefusal('anthropic', false, { ownKey: true });
        yield refused?.cap ?? null;
      }

      expect(await drainOne(withPaidCallHold(hold, turn()))).toBe('agent');
    });
  });
});

describe('the unrated-model cap (§144 t-1224)', () => {
  const UNRATED = { model: 'some-new-model', priceBookVersionId: 'cmversion0000000000000001' };

  it('asks about the call’s model, as the org the call runs as, and refuses with its code', async () => {
    balance.unrated.mockResolvedValue(UNRATED);

    const refused = await runAsOrg(ORG_A, () =>
      spendCapRefusal('openai', false, { model: 'some-new-model' })
    );

    expect(balance.unrated).toHaveBeenCalledWith(ORG_A, 'some-new-model');
    expect(refused).toMatchObject({ cap: 'unrated', code: 'model_unrated' });
    // Named before the balance, which is then not asked.
    expect(balance.shortfall).not.toHaveBeenCalled();
  });

  it('is not asked for an own-key call, whose model is never priced by a token rate', async () => {
    balance.unrated.mockResolvedValue(UNRATED);

    await expect(
      spendCapRefusal('anthropic', false, { ownKey: true, model: 'some-new-model' })
    ).resolves.toBeNull();
    expect(balance.unrated).not.toHaveBeenCalled();
  });

  it('passes the call to the balance when the model has a rate', async () => {
    await expect(spendCapRefusal('openai', false, { model: 'rated' })).resolves.toBeNull();

    expect(balance.unrated).toHaveBeenCalledWith(INSTALL_ORG_ID, 'rated');
    expect(balance.shortfall).toHaveBeenCalledWith(INSTALL_ORG_ID);
  });
});

/** The one value `gen` yields. */
async function drainOne<T>(gen: AsyncGenerator<T, void, unknown>): Promise<T | undefined> {
  for await (const value of gen) return value;
  return undefined;
}

describe('globalCapStateOrSkip / orgCapStateOrSkip', () => {
  it("answers null for a cap that cannot be read, logged with the caller's context", async () => {
    db.aiOrchestrationSettings.findUnique.mockRejectedValue(new Error('settings down'));
    db.org.findUnique.mockRejectedValue(new Error('org down'));

    await expect(globalCapStateOrSkip({ route: 'agents list' })).resolves.toBeNull();
    await expect(orgCapStateOrSkip(ORG_A, { route: 'agents list' })).resolves.toBeNull();

    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Spend caps: the global cap could not be read, so it is skipped',
      { route: 'agents list', error: 'settings down' }
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Spend caps: the org cap could not be read, so it is skipped',
      { orgId: ORG_A, route: 'agents list', error: 'org down' }
    );
  });

  it('passes a readable cap through unchanged', async () => {
    globalCap = 100;
    capOrg(ORG_A, 10);
    spendByOrg[ORG_A] = 12;

    await expect(globalCapStateOrSkip({})).resolves.toEqual({
      cap: 100,
      spent: 12,
      exceeded: false,
    });
    await expect(orgCapStateOrSkip(ORG_A, {})).resolves.toEqual({
      limit: 10,
      spent: 12,
      exceeded: true,
      window: utcMonthWindow(),
    });
  });
});

describe('the paid-call hold (withPaidCallHold)', () => {
  /** Drain `gen`, returning what it yielded. */
  async function drain<T>(gen: AsyncGenerator<T, void, unknown>): Promise<T[]> {
    const out: T[] = [];
    for await (const value of gen) out.push(value);
    return out;
  }

  it('refuses every paid call in the turn once the turn sets it, and no local one', async () => {
    const hold: PaidCallHold = { cap: null };
    async function* turn(): AsyncGenerator<SpendCap | 'allowed' | null, void, unknown> {
      yield (await refusal(() => assertWithinSpendCaps('openai', false))) ?? 'allowed';
      hold.cap = 'agent'; // the turn found its agent's cap reached
      yield await refusal(() => assertWithinSpendCaps('openai', false));
      yield (await refusal(() => assertWithinSpendCaps('ollama', true))) ?? 'allowed';
    }

    expect(await drain(withPaidCallHold(hold, turn()))).toEqual(['allowed', 'agent', 'allowed']);
  });

  it('refuses with the agent code, a request fault', async () => {
    const hold: PaidCallHold = { cap: 'agent' };
    async function* turn(): AsyncGenerator<unknown, void, unknown> {
      yield await assertWithinSpendCaps('openai', false).catch((e: unknown) => e);
    }

    const [err] = await drain(withPaidCallHold(hold, turn()));

    expect(err).toMatchObject({ cap: 'agent', code: 'budget_exceeded', retriable: false });
    expect(isRequestFault(err)).toBe(true);
  });

  it('reaches work the turn starts and leaves running, such as a queued embedding', async () => {
    const hold: PaidCallHold = { cap: null };
    let late: Promise<SpendCap | null> = Promise.resolve(null);
    async function* turn(): AsyncGenerator<string, void, unknown> {
      hold.cap = 'agent';
      // Fire-and-forget: settles after the turn has yielded and finished.
      late = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return refusal(() => assertWithinSpendCaps('openai', false));
      })();
      yield 'done';
    }

    await drain(withPaidCallHold(hold, turn()));

    expect(await late).toBe('agent');
  });

  it('does not reach a call made outside the turn, or a nested turn under its own hold', async () => {
    const outer: PaidCallHold = { cap: 'agent' };
    const inner: PaidCallHold = { cap: null };
    async function* nested(): AsyncGenerator<SpendCap | null, void, unknown> {
      yield await refusal(() => assertWithinSpendCaps('openai', false));
    }
    async function* turn(): AsyncGenerator<SpendCap | null, void, unknown> {
      // An agent calling another agent: that turn answers to its own cap.
      for await (const value of withPaidCallHold(inner, nested())) yield value;
      yield await refusal(() => assertWithinSpendCaps('openai', false));
    }

    expect(await drain(withPaidCallHold(outer, turn()))).toEqual([null, 'agent']);
    expect(await refusal(() => assertWithinSpendCaps('openai', false))).toBeNull();
  });

  it("runs the turn's own finally when the consumer stops early", async () => {
    let cleanedUp = false;
    async function* turn(): AsyncGenerator<number, void, unknown> {
      try {
        yield 1;
        yield 2;
      } finally {
        cleanedUp = true;
      }
    }

    for await (const value of withPaidCallHold({ cap: null }, turn())) {
      if (value === 1) break;
    }

    expect(cleanedUp).toBe(true);
  });
});
