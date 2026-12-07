/**
 * Unit Tests: whether new work may start (§144 t-1216)
 *
 * `mayStartWork` asks, once per piece of work, what the spend gate asks per
 * call: the global monthly cap, the org's monthly cap, then the prepaid
 * balance. The first reached is the one named; admitted work is never held.
 *
 * @see lib/billing/balance/start.ts
 * @see .context/billing/prepaid-balances.md#the-reserve-check
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  globalCapStateOrSkip: vi.fn(),
  orgCapStateOrSkip: vi.fn(),
  balanceShortfall: vi.fn(),
  isAdmittedWork: vi.fn(),
}));

vi.mock('@/lib/orchestration/llm/spend-caps', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/llm/spend-caps')>()),
  globalCapStateOrSkip: mocks.globalCapStateOrSkip,
  orgCapStateOrSkip: mocks.orgCapStateOrSkip,
}));
vi.mock('@/lib/billing/balance/gate', () => ({
  balanceShortfall: mocks.balanceShortfall,
  isAdmittedWork: mocks.isAdmittedWork,
}));

import { mayStartWork } from '@/lib/billing/balance/start';
import { SPEND_CAP_CODES } from '@/lib/orchestration/llm/provider';

const ORG = 'cmorg0000000000000000orga';
const SHORT = { balanceMicros: 0n, reserveMicros: 5_000_000n };

const global = (exceeded: boolean) => ({ cap: 100, spent: exceeded ? 100 : 1, exceeded });
const org = (exceeded: boolean) => ({
  limit: 10,
  spent: exceeded ? 10 : 1,
  exceeded,
  window: { start: new Date(0), end: new Date(1) },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isAdmittedWork.mockReturnValue(false);
  mocks.globalCapStateOrSkip.mockResolvedValue(global(false));
  mocks.orgCapStateOrSkip.mockResolvedValue(org(false));
  mocks.balanceShortfall.mockResolvedValue(null);
});

describe('mayStartWork', () => {
  it('allows work nothing holds, having asked all three limits', async () => {
    await expect(mayStartWork(ORG)).resolves.toEqual({ allowed: true });

    expect(mocks.globalCapStateOrSkip).toHaveBeenCalledWith({ mayStartWork: true });
    expect(mocks.orgCapStateOrSkip).toHaveBeenCalledWith(ORG, { mayStartWork: true });
    expect(mocks.balanceShortfall).toHaveBeenCalledWith(ORG, {});
  });

  it('allows admitted work without reading anything', async () => {
    mocks.isAdmittedWork.mockReturnValue(true);
    // Every limit is reached, so only the admission can be what lets it by.
    mocks.globalCapStateOrSkip.mockResolvedValue(global(true));
    mocks.orgCapStateOrSkip.mockResolvedValue(org(true));
    mocks.balanceShortfall.mockResolvedValue(SHORT);

    await expect(mayStartWork(ORG)).resolves.toEqual({ allowed: true });

    expect(mocks.globalCapStateOrSkip).not.toHaveBeenCalled();
    expect(mocks.orgCapStateOrSkip).not.toHaveBeenCalled();
    expect(mocks.balanceShortfall).not.toHaveBeenCalled();
  });

  it('names the global cap when it is reached, with its code', async () => {
    mocks.globalCapStateOrSkip.mockResolvedValue(global(true));

    const answer = await mayStartWork(ORG);

    expect(answer).toEqual({ allowed: false, cap: 'global', code: SPEND_CAP_CODES.global });
    expect(SPEND_CAP_CODES.global).toBe('global_budget_exceeded');
  });

  it('names the org’s cap when it is reached, with its code', async () => {
    mocks.orgCapStateOrSkip.mockResolvedValue(org(true));

    const answer = await mayStartWork(ORG);

    expect(answer).toEqual({ allowed: false, cap: 'org', code: SPEND_CAP_CODES.org });
    expect(SPEND_CAP_CODES.org).toBe('org_budget_exceeded');
  });

  it('names the balance when only it is short, with its code', async () => {
    mocks.balanceShortfall.mockResolvedValue(SHORT);

    const answer = await mayStartWork(ORG);

    expect(answer).toEqual({ allowed: false, cap: 'balance', code: SPEND_CAP_CODES.balance });
    expect(SPEND_CAP_CODES.balance).toBe('balance_too_low');
  });

  it('names the global cap before the org’s when both are reached', async () => {
    mocks.globalCapStateOrSkip.mockResolvedValue(global(true));
    mocks.orgCapStateOrSkip.mockResolvedValue(org(true));

    await expect(mayStartWork(ORG)).resolves.toMatchObject({ cap: 'global' });
  });

  it('names the org’s cap, not the balance, when both are reached', async () => {
    mocks.orgCapStateOrSkip.mockResolvedValue(org(true));
    mocks.balanceShortfall.mockResolvedValue(SHORT);

    await expect(mayStartWork(ORG)).resolves.toEqual({
      allowed: false,
      cap: 'org',
      code: SPEND_CAP_CODES.org,
    });
    // The balance is not even read once a monthly limit has answered.
    expect(mocks.balanceShortfall).not.toHaveBeenCalled();
  });

  it('names the global cap, not the balance, when both are reached', async () => {
    mocks.globalCapStateOrSkip.mockResolvedValue(global(true));
    mocks.balanceShortfall.mockResolvedValue(SHORT);

    await expect(mayStartWork(ORG)).resolves.toMatchObject({ cap: 'global' });
    expect(mocks.balanceShortfall).not.toHaveBeenCalled();
  });

  it('treats a monthly cap that cannot be read as not reached, and goes on to the balance', async () => {
    mocks.globalCapStateOrSkip.mockResolvedValue(null);
    mocks.orgCapStateOrSkip.mockResolvedValue(null);
    mocks.balanceShortfall.mockResolvedValue(SHORT);

    await expect(mayStartWork(ORG)).resolves.toMatchObject({ allowed: false, cap: 'balance' });
  });

  describe('on the org’s own key', () => {
    it('reads no monthly cap, whatever they say', async () => {
      mocks.globalCapStateOrSkip.mockResolvedValue(global(true));
      mocks.orgCapStateOrSkip.mockResolvedValue(org(true));

      await expect(mayStartWork(ORG, { ownKey: true })).resolves.toEqual({ allowed: true });

      expect(mocks.globalCapStateOrSkip).not.toHaveBeenCalled();
      expect(mocks.orgCapStateOrSkip).not.toHaveBeenCalled();
    });

    it('still asks the balance, as an own-key call, which refuses only with an own-key fee', async () => {
      mocks.balanceShortfall.mockResolvedValue(SHORT);

      await expect(mayStartWork(ORG, { ownKey: true })).resolves.toEqual({
        allowed: false,
        cap: 'balance',
        code: SPEND_CAP_CODES.balance,
      });
      expect(mocks.balanceShortfall).toHaveBeenCalledWith(ORG, { ownKey: true });
    });
  });

  it('passes no org through to the limits and the balance, which skip it', async () => {
    await expect(mayStartWork(null)).resolves.toEqual({ allowed: true });

    expect(mocks.orgCapStateOrSkip).toHaveBeenCalledWith(null, { mayStartWork: true });
    expect(mocks.balanceShortfall).toHaveBeenCalledWith(null, {});
  });
});
