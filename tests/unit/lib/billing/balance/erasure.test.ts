/**
 * Unit Tests: what an org's balance held when it was erased (§144 t-1216)
 *
 * The `org.erase` audit row records the counter and the value of the unspent
 * paid lots, so the operator can refund them at the provider. Grants have no
 * money value: they count as unspent lots but add no value.
 *
 * @see lib/billing/balance/erasure.ts
 * @see .context/billing/prepaid-balances.md#privacy-export-and-erasure
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findAccount: vi.fn(),
  findLots: vi.fn(),
  runAsOrg: vi.fn(),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    orgBillingAccount: { findUnique: mocks.findAccount },
    billingLot: { findMany: mocks.findLots },
  },
}));
vi.mock('@/lib/tenancy/context', () => ({ runAsOrg: mocks.runAsOrg }));

import { balanceAtErasure } from '@/lib/billing/balance/erasure';

const ORG = 'cmorg0000000000000000orga';

interface Lot {
  amountMicros: bigint;
  remainingMicros: bigint;
  moneyValueMinor: bigint;
  currency: string | null;
}

const lot = (overrides: Partial<Lot>): Lot => ({
  amountMicros: 10_000_000n,
  remainingMicros: 10_000_000n,
  moneyValueMinor: 900n,
  currency: 'gbp',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runAsOrg.mockImplementation((_orgId: string, fn: () => Promise<unknown>) => fn());
  mocks.findAccount.mockResolvedValue({ balanceMicros: 0n });
  mocks.findLots.mockResolvedValue([]);
});

describe('balanceAtErasure', () => {
  it('is null for an org with no account, and reads no lot', async () => {
    mocks.findAccount.mockResolvedValue(null);

    await expect(balanceAtErasure(ORG)).resolves.toBeNull();
    expect(mocks.findLots).not.toHaveBeenCalled();
  });

  it('reads as the org, only lots with something left', async () => {
    await balanceAtErasure(ORG);

    expect(mocks.runAsOrg).toHaveBeenCalledWith(ORG, expect.any(Function));
    expect(mocks.findLots).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: ORG, remainingMicros: { gt: 0n } } })
    );
  });

  it('records the counter as a decimal string, past 2^53, and no value for an empty org', async () => {
    mocks.findAccount.mockResolvedValue({ balanceMicros: 9_007_199_254_740_993n });

    await expect(balanceAtErasure(ORG)).resolves.toEqual({
      balanceMicros: '9007199254740993',
      unspentLots: 0,
      unspentValueMinor: {},
    });
  });

  it('records a negative counter as it is', async () => {
    mocks.findAccount.mockResolvedValue({ balanceMicros: -1_500_000n });

    await expect(balanceAtErasure(ORG)).resolves.toMatchObject({ balanceMicros: '-1500000' });
  });

  it('values a part-spent paid lot at what was paid for what is left of it', async () => {
    // 4 of 10 micros-units left of a lot paid 900 pence for: 360 pence.
    mocks.findLots.mockResolvedValue([lot({ remainingMicros: 4_000_000n })]);

    await expect(balanceAtErasure(ORG)).resolves.toMatchObject({
      unspentLots: 1,
      unspentValueMinor: { gbp: '360' },
    });
  });

  it('rounds the value of a lot down to a whole minor unit', async () => {
    // 1 of 3 left of 100 pence: 33.33 pence, owed as 33.
    mocks.findLots.mockResolvedValue([
      lot({ amountMicros: 3_000_000n, remainingMicros: 1_000_000n, moneyValueMinor: 100n }),
    ]);

    await expect(balanceAtErasure(ORG)).resolves.toMatchObject({
      unspentValueMinor: { gbp: '33' },
    });
  });

  it('rounds each lot down before summing, so two part-pennies do not make a penny', async () => {
    mocks.findLots.mockResolvedValue([
      lot({ amountMicros: 3_000_000n, remainingMicros: 2_000_000n, moneyValueMinor: 1n }),
      lot({ amountMicros: 3_000_000n, remainingMicros: 2_000_000n, moneyValueMinor: 1n }),
    ]);

    await expect(balanceAtErasure(ORG)).resolves.toMatchObject({
      unspentLots: 2,
      unspentValueMinor: { gbp: '0' },
    });
  });

  it('sums lots of one currency and keeps currencies apart', async () => {
    mocks.findLots.mockResolvedValue([
      lot({ remainingMicros: 10_000_000n, moneyValueMinor: 900n, currency: 'gbp' }),
      lot({ remainingMicros: 5_000_000n, moneyValueMinor: 900n, currency: 'gbp' }),
      lot({ remainingMicros: 10_000_000n, moneyValueMinor: 1_100n, currency: 'usd' }),
    ]);

    await expect(balanceAtErasure(ORG)).resolves.toEqual({
      balanceMicros: '0',
      unspentLots: 3,
      unspentValueMinor: { gbp: '1350', usd: '1100' },
    });
  });

  it('counts a grant as an unspent lot but gives it no value', async () => {
    mocks.findLots.mockResolvedValue([
      lot({ moneyValueMinor: 0n, currency: null }),
      lot({ moneyValueMinor: 0n, currency: 'gbp' }),
      lot({ remainingMicros: 10_000_000n, moneyValueMinor: 500n, currency: 'gbp' }),
    ]);

    const result = await balanceAtErasure(ORG);

    expect(result?.unspentLots).toBe(3);
    // Only the paid lot is valued; a currency named by a grant is not listed on its own.
    expect(result?.unspentValueMinor).toEqual({ gbp: '500' });
  });

  it('lists no currency at all when every unspent lot is a grant', async () => {
    mocks.findLots.mockResolvedValue([
      lot({ moneyValueMinor: 0n, currency: 'gbp' }),
      lot({ moneyValueMinor: 0n, currency: null }),
    ]);

    await expect(balanceAtErasure(ORG)).resolves.toEqual({
      balanceMicros: '0',
      unspentLots: 2,
      unspentValueMinor: {},
    });
  });

  it('leaves out a lot with no currency even when it names a money value', async () => {
    mocks.findLots.mockResolvedValue([lot({ moneyValueMinor: 700n, currency: null })]);

    await expect(balanceAtErasure(ORG)).resolves.toEqual({
      balanceMicros: '0',
      unspentLots: 1,
      unspentValueMinor: {},
    });
  });

  it('does not divide by a lot that holds no amount', async () => {
    mocks.findLots.mockResolvedValue([lot({ amountMicros: 0n, remainingMicros: 5n })]);

    await expect(balanceAtErasure(ORG)).resolves.toEqual({
      balanceMicros: '0',
      unspentLots: 1,
      unspentValueMinor: {},
    });
  });
});
