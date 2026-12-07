/**
 * Unit Tests: the reserve check's two halves (§144 t-1216)
 *
 * Admitted work (the async-local marker the spend gate asks before it reads a
 * balance), and the balance as the gate reads it: the spendable figure, its
 * ten-second cache moved by each commit this process makes, and
 * `balanceShortfall`, which decides whether a paid call is refused as new work.
 *
 * The ledger's own writes are not exercised here: `onBalanceMoved` is mocked
 * so the test can announce a committed move the way `withAccountLock` does.
 *
 * @see lib/billing/balance/gate.ts
 * @see .context/billing/prepaid-balances.md#the-reserve-check
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  aiCharging: vi.fn(),
  runAsOrg: vi.fn(),
  findAccount: vi.fn(),
  aggregateLots: vi.fn(),
  moved: { listener: null as null | ((orgId: string, movedMicros: bigint) => void) },
  ensurePlanAllowance: vi.fn(),
}));

vi.mock('@/lib/billing/balance/expiry', () => ({
  ensurePlanAllowance: mocks.ensurePlanAllowance,
}));

vi.mock('@/lib/billing/plans', () => ({ aiCharging: mocks.aiCharging }));
vi.mock('@/lib/billing/balance/ledger', () => ({
  onBalanceMoved: (listener: (orgId: string, movedMicros: bigint) => void) => {
    mocks.moved.listener = listener;
  },
}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    orgBillingAccount: { findUnique: mocks.findAccount },
    billingLot: { aggregate: mocks.aggregateLots },
  },
}));
vi.mock('@/lib/tenancy/context', () => ({ runAsOrg: mocks.runAsOrg }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { AiCharging, AiChargingWay } from '@/lib/billing/ai-charging';
import {
  BALANCE_TTL_MS,
  admitCurrentWork,
  balanceShortfall,
  cachedSpendableBalance,
  forgetBalances,
  isAdmittedWork,
  isBelowReserve,
  isExemptOrg,
  newWorkAdmission,
  prepaidCharging,
  readSpendableBalance,
  withAdmittedWork,
  withWorkAdmission,
} from '@/lib/billing/balance/gate';
import { logger } from '@/lib/logging';

const ORG = 'cmorg0000000000000000orga';
const OTHER_ORG = 'cmorg0000000000000000orgb';

function makeCharging(overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_money',
    unit: null,
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...overrides,
  };
}

function chargingFor(way: AiChargingWay, overrides: Partial<AiCharging> = {}): AiCharging {
  return makeCharging({
    way,
    unit: way === 'prepaid_unit' ? { key: 'credits', singular: 'credit', plural: 'credits' } : null,
    ...overrides,
  });
}

/** What the database holds for the org: its counter, and what lapsed lots still hold. */
function seedBalance(balanceMicros: bigint | null, lapsedRemainder: bigint | null = null): void {
  mocks.findAccount.mockResolvedValue(balanceMicros === null ? null : { balanceMicros });
  mocks.aggregateLots.mockResolvedValue({ _sum: { remainingMicros: lapsedRemainder } });
}

async function collect<T>(gen: AsyncGenerator<T, unknown, unknown>): Promise<T[]> {
  const out: T[] = [];
  for await (const value of gen) out.push(value);
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetBalances();
  mocks.aiCharging.mockReturnValue(null);
  mocks.runAsOrg.mockImplementation((_orgId: string, fn: () => Promise<unknown>) => fn());
  seedBalance(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('admitted work', () => {
  it('is not admitted outside any work, and is inside withAdmittedWork', async () => {
    expect(isAdmittedWork()).toBe(false);

    const inside = await withAdmittedWork(async () => {
      await Promise.resolve();
      return isAdmittedWork();
    });

    expect(inside).toBe(true);
    expect(isAdmittedWork()).toBe(false);
  });

  it('newWorkAdmission starts a fresh, unadmitted marker outside admitted work', () => {
    expect(newWorkAdmission()).toEqual({ admitted: false });
  });

  it('newWorkAdmission answers null inside admitted work, which the work then belongs to', async () => {
    const marker = await withAdmittedWork(async () => newWorkAdmission());

    expect(marker).toBeNull();
  });

  it('admitCurrentWork outside any work changes nothing', () => {
    admitCurrentWork();

    expect(isAdmittedWork()).toBe(false);
  });

  describe('withWorkAdmission', () => {
    it('admits the work only when it calls admitCurrentWork, for everything it does after', async () => {
      const marker = newWorkAdmission();
      async function* work(): AsyncGenerator<boolean, void, unknown> {
        yield isAdmittedWork();
        admitCurrentWork();
        yield isAdmittedWork();
        await Promise.resolve();
        yield isAdmittedWork();
      }

      const seen = await collect(withWorkAdmission(marker, work()));

      expect(seen).toEqual([false, true, true]);
      expect(marker).toEqual({ admitted: true });
      // The store is the work's own: the caller is untouched.
      expect(isAdmittedWork()).toBe(false);
    });

    it('hands back the generator’s return value', async () => {
      async function* work(): AsyncGenerator<number, string, unknown> {
        yield 1;
        return 'finished';
      }
      const gen = withWorkAdmission(newWorkAdmission(), work());

      expect(await gen.next()).toEqual({ done: false, value: 1 });
      expect(await gen.next()).toEqual({ done: true, value: 'finished' });
    });

    it('with a null marker leaves the caller’s store in place, and admitting flips that one', async () => {
      const outer = newWorkAdmission();
      async function* inner(): AsyncGenerator<boolean, void, unknown> {
        yield isAdmittedWork();
        admitCurrentWork();
        yield isAdmittedWork();
      }
      async function* outerWork(): AsyncGenerator<boolean, void, unknown> {
        yield* withWorkAdmission(null, inner());
      }

      const seen = await collect(withWorkAdmission(outer, outerWork()));

      expect(seen).toEqual([false, true]);
      expect(outer).toEqual({ admitted: true });
    });

    it('with a null marker inside admitted work stays admitted', async () => {
      async function* inner(): AsyncGenerator<boolean, void, unknown> {
        yield isAdmittedWork();
      }

      const seen = await withAdmittedWork(() => collect(withWorkAdmission(null, inner())));

      expect(seen).toEqual([true]);
    });

    it('runs the work’s own finally when the consumer stops early', async () => {
      let cleanedUp = false;
      async function* work(): AsyncGenerator<number, void, unknown> {
        try {
          yield 1;
          yield 2;
        } finally {
          cleanedUp = true;
        }
      }

      for await (const value of withWorkAdmission(newWorkAdmission(), work())) {
        if (value === 1) break;
      }

      expect(cleanedUp).toBe(true);
    });
  });
});

describe('prepaidCharging', () => {
  it('is null at rest, when no way to charge is chosen', () => {
    expect(prepaidCharging()).toBeNull();
  });

  it('is null under postpaid, which holds no balance', () => {
    mocks.aiCharging.mockReturnValue(chargingFor('postpaid'));

    expect(prepaidCharging()).toBeNull();
  });

  it.each<AiChargingWay>(['prepaid_unit', 'prepaid_money'])(
    'is the app’s choice under %s',
    (way) => {
      const charging = chargingFor(way);
      mocks.aiCharging.mockReturnValue(charging);

      expect(prepaidCharging()).toBe(charging);
    }
  );
});

describe('isExemptOrg', () => {
  it('is true when the app’s exempt() says so, and is asked about this org', () => {
    const exempt = vi.fn(() => true);

    expect(isExemptOrg(makeCharging({ exempt }), ORG)).toBe(true);
    expect(exempt).toHaveBeenCalledWith({ orgId: ORG });
  });

  it('is false when it says no', () => {
    expect(isExemptOrg(makeCharging({ exempt: () => false }), ORG)).toBe(false);
  });

  it('is false for anything but true: a truthy non-boolean does not exempt', () => {
    const truthy = (() => 'yes') as unknown as AiCharging['exempt'];

    expect(isExemptOrg(makeCharging({ exempt: truthy }), ORG)).toBe(false);
  });

  it('charges the org when exempt() throws, and logs why', () => {
    const exempt = () => {
      throw new Error('registry down');
    };

    expect(isExemptOrg(makeCharging({ exempt }), ORG)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('exempt() threw'), {
      orgId: ORG,
      error: 'registry down',
    });
  });

  it('logs a thrown non-Error as its string', () => {
    const exempt = () => {
      // A non-Error throw is the branch under test.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'plain string';
    };

    expect(isExemptOrg(makeCharging({ exempt }), ORG)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), {
      orgId: ORG,
      error: 'plain string',
    });
  });
});

describe('readSpendableBalance', () => {
  it('is zero for an org with no account, and looks at no lot', async () => {
    seedBalance(null);

    await expect(readSpendableBalance(ORG)).resolves.toBe(0n);
    expect(mocks.aggregateLots).not.toHaveBeenCalled();
  });

  it('reads as the org, and takes the remainder of lapsed lots off the counter', async () => {
    seedBalance(1_000_000n, 300_000n);
    const now = new Date('2026-12-07T10:00:00Z');

    await expect(readSpendableBalance(ORG, now)).resolves.toBe(700_000n);

    expect(mocks.runAsOrg).toHaveBeenCalledWith(ORG, expect.any(Function));
    expect(mocks.findAccount).toHaveBeenCalledWith({
      where: { orgId: ORG },
      select: { balanceMicros: true },
    });
    // Only lots with something left, past their date as of `now`.
    expect(mocks.aggregateLots).toHaveBeenCalledWith({
      where: { orgId: ORG, remainingMicros: { gt: 0n }, expiresAt: { lte: now } },
      _sum: { remainingMicros: true },
    });
  });

  it('is the counter itself when no lot has lapsed', async () => {
    seedBalance(1_000_000n, null);

    await expect(readSpendableBalance(ORG)).resolves.toBe(1_000_000n);
  });

  it('can be negative: a shortfall is not floored at zero', async () => {
    seedBalance(-250_000n, null);

    await expect(readSpendableBalance(ORG)).resolves.toBe(-250_000n);
  });

  it('goes further negative when lapsed lots still hold part of a counter already in shortfall', async () => {
    seedBalance(100n, 400n);

    await expect(readSpendableBalance(ORG)).resolves.toBe(-300n);
  });
});

describe('the balance cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:00:00Z'));
  });

  it('reads once within the TTL, and again once it has passed', async () => {
    seedBalance(5_000_000n);
    await expect(cachedSpendableBalance(ORG)).resolves.toBe(5_000_000n);

    seedBalance(9_000_000n);
    vi.advanceTimersByTime(BALANCE_TTL_MS - 1);
    // Still served from the cache: the database has moved on and it does not know.
    await expect(cachedSpendableBalance(ORG)).resolves.toBe(5_000_000n);
    expect(mocks.findAccount).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await expect(cachedSpendableBalance(ORG)).resolves.toBe(9_000_000n);
    expect(mocks.findAccount).toHaveBeenCalledTimes(2);
  });

  it('is per org', async () => {
    seedBalance(5_000_000n);
    await cachedSpendableBalance(ORG);
    seedBalance(7_000_000n);

    await expect(cachedSpendableBalance(OTHER_ORG)).resolves.toBe(7_000_000n);

    expect(mocks.findAccount).toHaveBeenCalledTimes(2);
    expect(mocks.findAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { orgId: OTHER_ORG } })
    );
  });

  it('shares one read between callers who ask while it is in flight', async () => {
    seedBalance(5_000_000n);

    const [a, b] = await Promise.all([cachedSpendableBalance(ORG), cachedSpendableBalance(ORG)]);

    expect([a, b]).toEqual([5_000_000n, 5_000_000n]);
    expect(mocks.findAccount).toHaveBeenCalledTimes(1);
  });

  it('adds what a committed move announced, without reading again', async () => {
    seedBalance(5_000_000n);
    await cachedSpendableBalance(ORG);
    const listener = mocks.moved.listener;
    expect(listener).not.toBeNull();

    listener?.(ORG, -1_250_000n);
    listener?.(ORG, 500_000n);

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(4_250_000n);
    expect(mocks.findAccount).toHaveBeenCalledTimes(1);
  });

  it('drops an entry a move lands on while its read is in flight, and reads again', async () => {
    seedBalance(5_000_000n);
    const first = cachedSpendableBalance(ORG);
    // Committed before the read answered: it may or may not be in what it read.
    mocks.moved.listener?.(ORG, -1_000_000n);
    await first;
    seedBalance(4_000_000n);

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(4_000_000n);
    expect(mocks.findAccount).toHaveBeenCalledTimes(2);
  });

  it('applies a move only to the org it names', async () => {
    seedBalance(5_000_000n);
    await cachedSpendableBalance(ORG);

    mocks.moved.listener?.(OTHER_ORG, -5_000_000n);

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(5_000_000n);
  });

  it('forgets a move once the entry expires: the fresh read already includes it', async () => {
    seedBalance(5_000_000n);
    await cachedSpendableBalance(ORG);
    mocks.moved.listener?.(ORG, -1_000_000n);
    vi.advanceTimersByTime(BALANCE_TTL_MS);
    seedBalance(4_000_000n);

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(4_000_000n);
  });

  it('ignores a move for an org with nothing cached, so a later read is not offset by it', async () => {
    mocks.moved.listener?.(ORG, -3_000_000n);
    seedBalance(5_000_000n);

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(5_000_000n);
  });

  it('does not keep a failed read: the next caller reads again', async () => {
    mocks.findAccount.mockRejectedValueOnce(new Error('db down'));
    await expect(cachedSpendableBalance(ORG)).rejects.toThrow('db down');

    seedBalance(2_000_000n);
    await expect(cachedSpendableBalance(ORG)).resolves.toBe(2_000_000n);
    expect(mocks.findAccount).toHaveBeenCalledTimes(2);
  });

  it('forgetBalances(orgId) drops that org’s entry only', async () => {
    seedBalance(5_000_000n);
    await cachedSpendableBalance(ORG);
    await cachedSpendableBalance(OTHER_ORG);
    seedBalance(1_000_000n);

    forgetBalances(ORG);

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(1_000_000n);
    await expect(cachedSpendableBalance(OTHER_ORG)).resolves.toBe(5_000_000n);
  });

  it('forgetBalances() drops every entry', async () => {
    seedBalance(5_000_000n);
    await cachedSpendableBalance(ORG);
    await cachedSpendableBalance(OTHER_ORG);
    seedBalance(1_000_000n);

    forgetBalances();

    await expect(cachedSpendableBalance(ORG)).resolves.toBe(1_000_000n);
    await expect(cachedSpendableBalance(OTHER_ORG)).resolves.toBe(1_000_000n);
  });
});

describe('isBelowReserve', () => {
  it.each([
    ['zero, with no reserve', 0n, 0n, true],
    ['negative, with no reserve', -1n, 0n, true],
    ['negative, whatever the reserve', -5n, 10n, true],
    ['positive but under the reserve', 9_999_999n, 10_000_000n, true],
    ['exactly the reserve', 10_000_000n, 10_000_000n, false],
    ['over the reserve', 10_000_001n, 10_000_000n, false],
    ['one micro, with no reserve', 1n, 0n, false],
    ['zero, with a reserve', 0n, 10n, true],
  ])('%s', (_label, balance, reserve, expected) => {
    expect(isBelowReserve(balance, reserve)).toBe(expected);
  });
});

describe.each<AiChargingWay>(['prepaid_unit', 'prepaid_money'])('balanceShortfall (%s)', (way) => {
  beforeEach(() => {
    mocks.aiCharging.mockReturnValue(chargingFor(way, { reserveMicros: 5_000_000n }));
  });

  it('is null at rest and reads nothing', async () => {
    mocks.aiCharging.mockReturnValue(null);

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(mocks.findAccount).not.toHaveBeenCalled();
    expect(mocks.runAsOrg).not.toHaveBeenCalled();
  });

  it('is null under postpaid and reads nothing, however empty the org is', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor('postpaid'));
    seedBalance(0n);

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(mocks.findAccount).not.toHaveBeenCalled();
  });

  it('is null for no org, and reads nothing', async () => {
    await expect(balanceShortfall(null)).resolves.toBeNull();
    expect(mocks.findAccount).not.toHaveBeenCalled();
  });

  it('is null on the org’s own key when the app charges no own-key fee, and reads nothing', async () => {
    seedBalance(0n);

    await expect(balanceShortfall(ORG, { ownKey: true })).resolves.toBeNull();
    expect(mocks.findAccount).not.toHaveBeenCalled();
  });

  it('holds an own-key call to the balance when the app charges an own-key fee', async () => {
    mocks.aiCharging.mockReturnValue(
      chargingFor(way, { reserveMicros: 5_000_000n, ownKeyFee: true })
    );
    seedBalance(1_000_000n);

    await expect(balanceShortfall(ORG, { ownKey: true })).resolves.toEqual({
      balanceMicros: 1_000_000n,
      reserveMicros: 5_000_000n,
    });
    expect(mocks.findAccount).toHaveBeenCalledTimes(1);
  });

  it('passes an own-key call with a fee when the balance covers the reserve', async () => {
    mocks.aiCharging.mockReturnValue(
      chargingFor(way, { reserveMicros: 5_000_000n, ownKeyFee: true })
    );
    seedBalance(6_000_000n);

    await expect(balanceShortfall(ORG, { ownKey: true })).resolves.toBeNull();
  });

  it('is null inside admitted work, and reads nothing', async () => {
    seedBalance(0n);

    const answer = await withAdmittedWork(() => balanceShortfall(ORG));

    expect(answer).toBeNull();
    expect(mocks.findAccount).not.toHaveBeenCalled();
    // The same call outside admitted work is refused: the marker is what let it by.
    await expect(balanceShortfall(ORG)).resolves.not.toBeNull();
  });

  it('is null for an exempt org, and reads nothing', async () => {
    const exempt = vi.fn((org: { orgId: string }) => org.orgId === ORG);
    mocks.aiCharging.mockReturnValue(chargingFor(way, { reserveMicros: 5_000_000n, exempt }));
    seedBalance(0n);

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(exempt).toHaveBeenCalledWith({ orgId: ORG });
    expect(mocks.findAccount).not.toHaveBeenCalled();
  });

  it('charges an org whose exempt() throws, so it is refused when its balance is short', async () => {
    const exempt = () => {
      throw new Error('boom');
    };
    mocks.aiCharging.mockReturnValue(chargingFor(way, { reserveMicros: 5_000_000n, exempt }));
    seedBalance(0n);

    await expect(balanceShortfall(ORG)).resolves.toEqual({
      balanceMicros: 0n,
      reserveMicros: 5_000_000n,
    });
  });

  it('answers the balance and the reserve when the balance is below the reserve', async () => {
    seedBalance(4_999_999n);

    await expect(balanceShortfall(ORG)).resolves.toEqual({
      balanceMicros: 4_999_999n,
      reserveMicros: 5_000_000n,
    });
  });

  it('lets a balance exactly at the reserve through', async () => {
    seedBalance(5_000_000n);

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
  });

  it('counts only what is spendable: the remainder of lapsed lots does not clear the reserve', async () => {
    seedBalance(10_000_000n, 8_000_000n);

    await expect(balanceShortfall(ORG)).resolves.toEqual({
      balanceMicros: 2_000_000n,
      reserveMicros: 5_000_000n,
    });
  });

  it('refuses an org with no account at all', async () => {
    seedBalance(null);

    await expect(balanceShortfall(ORG)).resolves.toEqual({
      balanceMicros: 0n,
      reserveMicros: 5_000_000n,
    });
  });

  it('refuses a negative balance, reported as it is', async () => {
    seedBalance(-40n);

    await expect(balanceShortfall(ORG)).resolves.toEqual({
      balanceMicros: -40n,
      reserveMicros: 5_000_000n,
    });
  });

  it('refuses a zero balance even when the app set no reserve', async () => {
    mocks.aiCharging.mockReturnValue(chargingFor(way, { reserveMicros: 0n }));
    seedBalance(0n);

    await expect(balanceShortfall(ORG)).resolves.toEqual({ balanceMicros: 0n, reserveMicros: 0n });
  });

  it('serves a second ask from the cache', async () => {
    seedBalance(9_000_000n);

    await balanceShortfall(ORG);
    await balanceShortfall(ORG);

    expect(mocks.findAccount).toHaveBeenCalledTimes(1);
  });

  it('passes when the balance cannot be read, and warns with the cause', async () => {
    mocks.findAccount.mockRejectedValue(new Error('db down'));

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not be read'), {
      orgId: ORG,
      error: 'db down',
    });
  });

  it('warns with the string of a non-Error read failure', async () => {
    mocks.findAccount.mockRejectedValue('connection reset');

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), {
      orgId: ORG,
      error: 'connection reset',
    });
  });
});

describe('a plan allowance made at the reserve check', () => {
  beforeEach(() => {
    forgetBalances();
    mocks.runAsOrg.mockImplementation((_orgId: string, fn: () => Promise<unknown>) => fn());
    mocks.aiCharging.mockReturnValue(makeCharging({ reserveMicros: 5_000_000n }));
  });

  it('makes the period’s allowance when the balance is short, and lets the work in', async () => {
    seedBalance(0n);
    mocks.ensurePlanAllowance.mockImplementation(async () => {
      seedBalance(500_000_000n);
      return true;
    });

    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(mocks.ensurePlanAllowance).toHaveBeenCalledWith(ORG, expect.any(Date));
  });

  it('refuses as before when there is no allowance to make', async () => {
    seedBalance(0n);
    mocks.ensurePlanAllowance.mockResolvedValue(false);
    await expect(balanceShortfall(ORG)).resolves.toEqual({
      balanceMicros: 0n,
      reserveMicros: 5_000_000n,
    });
  });

  it('refuses, and says so, when making it fails', async () => {
    seedBalance(0n);
    mocks.ensurePlanAllowance.mockRejectedValue(new Error('db down'));
    await expect(balanceShortfall(ORG)).resolves.not.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'billing: making a plan allowance at the reserve check failed',
      expect.objectContaining({ orgId: ORG, error: 'db down' })
    );
  });

  it('asks nothing of the allowance when the balance is enough', async () => {
    seedBalance(50_000_000n);
    await expect(balanceShortfall(ORG)).resolves.toBeNull();
    expect(mocks.ensurePlanAllowance).not.toHaveBeenCalled();
  });
});
