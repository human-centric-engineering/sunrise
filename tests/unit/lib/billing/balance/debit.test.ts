/**
 * The general debit and its refund (§144 t-1216,
 * `.context/billing/prepaid-balances.md#the-general-debit`), on the real
 * ledger arithmetic over an in-memory database.
 *
 * @see lib/billing/balance/debit.ts
 */

import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiCharging } from '@/lib/billing/ai-charging';
import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const state = vi.hoisted(() => ({
  db: null as FakeLedgerDb | null,
  charging: null as AiCharging | null,
}));

vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return state.db?.client;
  },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/billing/plans', () => ({ aiCharging: () => state.charging }));

import { BalanceError, debitBalance, refundDebit } from '@/lib/billing/balance/debit';
import { withAccountLock } from '@/lib/billing/balance/ledger';

const ORG = 'org_debit';
const M = 1_000_000n;

function charging(over: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...over,
  };
}

function db(): FakeLedgerDb {
  if (!state.db) throw new Error('no fake db');
  return state.db;
}

function expectInvariants(): void {
  const s = db().invariants(ORG);
  expect(s.balance).toBe(s.entrySum);
  expect(s.anyLotNegative).toBe(false);
  if (s.balance >= 0n) expect(s.lotRemainder).toBe(s.balance);
  else expect(s.anyLotLeft).toBe(false);
}

async function grant(amount: bigint, expiresAt: Date | null = null): Promise<string> {
  const { lotId } = await withAccountLock(ORG, (ledger) =>
    ledger.credit('GRANT', 'GRANT', amount, { expiresAt }, {})
  );
  return lotId;
}

const debit = (key: string, amountMicros: bigint) =>
  debitBalance(ORG, {
    activity: 'export_pdf',
    amountMicros,
    idempotencyKey: key,
    reason: 'PDF export',
  });

beforeEach(() => {
  state.db = createFakeLedgerDb({ orgs: [ORG] });
  state.charging = charging();
});

describe('debitBalance', () => {
  it('throws NOT_PREPAID while the app does not charge for AI use', async () => {
    state.charging = null;
    await expect(debit('k', M)).rejects.toMatchObject({
      code: 'NOT_PREPAID',
      message: 'The balance is not in use: the app does not charge for AI use',
    });
    expect(db().entries).toHaveLength(0);
  });

  it('refuses what is not a debit: a bad activity key, or an amount of zero', async () => {
    await expect(
      debitBalance(ORG, {
        activity: 'Export PDF',
        amountMicros: M,
        idempotencyKey: 'k',
        reason: 'r',
      })
    ).rejects.toBeInstanceOf(BalanceError);
    await expect(debit('k', 0n)).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('debits an ACTIVITY entry carrying the key and reason, and the balance after', async () => {
    await grant(10n * M);
    const result = await debit('export-1', 2n * M);
    expect(result).toMatchObject({ status: 'debited', balanceAfterMicros: 8n * M });
    const entry = db().entries.find((e) => e.kind === 'ACTIVITY');
    expect(entry).toMatchObject({
      amountMicros: -2n * M,
      activityKey: 'export_pdf',
      idempotencyKey: 'export-1',
      reason: 'PDF export',
    });
    expectInvariants();
  });

  it('answers a repeat of the same key with the first debit, and debits nothing more', async () => {
    await grant(10n * M);
    const first = await debit('export-1', 2n * M);
    const again = await debit('export-1', 2n * M);
    expect(first.status).toBe('debited');
    expect(again).toEqual({
      status: 'already_debited',
      entryId: first.status === 'debited' ? first.entryId : '',
    });
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(8n * M);
  });

  it('spans two lots as two entries, the key on the first only', async () => {
    await grant(3n * M);
    await grant(5n * M);
    const result = await debit('span', 4n * M);
    const parts = db().entries.filter((e) => e.kind === 'ACTIVITY');
    expect(parts.map((e) => [e.part, e.amountMicros, e.idempotencyKey])).toEqual([
      [0, -3n * M, 'span'],
      [1, -M, null],
    ]);
    expect(result.status === 'debited' && result.entryId).toBe(parts[0].id);
    expectInvariants();
  });

  it('refuses no_balance at zero or below, and below_reserve past the reserve', async () => {
    expect(await debit('a', M)).toEqual({ status: 'refused', why: 'no_balance' });
    state.charging = charging({ reserveMicros: 5n * M });
    await grant(10n * M);
    expect(await debit('b', 6n * M)).toEqual({ status: 'refused', why: 'below_reserve' });
    // Down to the reserve exactly is allowed.
    expect((await debit('c', 5n * M)).status).toBe('debited');
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(5n * M);
  });

  it('never takes the balance below zero, with no reserve', async () => {
    await grant(2n * M);
    expect(await debit('big', 3n * M)).toEqual({ status: 'refused', why: 'below_reserve' });
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(2n * M);
  });

  it('answers the first debit when the unique index refuses a racing second', async () => {
    await grant(10n * M);
    const first = await debit('race', M);
    // The racing call read no earlier debit before the first committed.
    const findFirst = vi.spyOn(db().tx.billingLedgerEntry, 'findFirst');
    findFirst.mockResolvedValueOnce(null);
    const second = await debit('race', M);
    expect(second).toEqual({
      status: 'already_debited',
      entryId: first.status === 'debited' ? first.entryId : '',
    });
  });

  it('answers ORG_NOT_FOUND when the org is erased between a racing debit and its retry (t-1243)', async () => {
    await grant(10n * M);
    await debit('race', M);
    // The racing call read no earlier debit, and the org went before it retried.
    vi.spyOn(db().tx.billingLedgerEntry, 'findFirst').mockImplementationOnce(() => {
      db().orgs.delete(ORG);
      return Promise.resolve(null);
    });
    await expect(debit('race', M)).rejects.toMatchObject({ code: 'ORG_NOT_FOUND' });
  });

  it('rethrows a failure that is not the unique index', async () => {
    await grant(10n * M);
    vi.spyOn(db().tx.billingLedgerEntry, 'findFirst').mockRejectedValueOnce(new Error('db down'));
    await expect(debit('x', M)).rejects.toThrow('db down');
  });

  it('answers ORG_NOT_FOUND for an org that does not exist, debit and refund alike', async () => {
    await expect(
      debitBalance('org_gone', { activity: 'x', amountMicros: M, idempotencyKey: 'k', reason: 'r' })
    ).rejects.toMatchObject({ code: 'ORG_NOT_FOUND' });
    await expect(refundDebit('org_gone', { entryId: 'e' })).rejects.toMatchObject({
      code: 'ORG_NOT_FOUND',
    });
  });

  it('names the limit when an amount is over it', async () => {
    await expect(debit('huge', 10n ** 19n)).rejects.toThrow(/at most/);
  });

  it('debits down to the app’s reserve, and refuses a debit that would go below it', async () => {
    state.charging = charging({ reserveMicros: M });
    await grant(10n * M);
    expect((await debit('to-reserve', 9n * M)).status).toBe('debited');
    expect(await debit('below-reserve', M)).toEqual({ status: 'refused', why: 'below_reserve' });
  });
});

describe('refundDebit', () => {
  it('gives each part back to its lot while the lot has not lapsed', async () => {
    const lotA = await grant(3n * M);
    const lotB = await grant(5n * M);
    const result = await debit('refund-me', 4n * M);
    const entryId = result.status === 'debited' ? result.entryId : '';

    const refund = await refundDebit(ORG, { entryId });

    expect(refund).toMatchObject({ status: 'refunded', balanceAfterMicros: 8n * M });
    const reversals = db().entries.filter((e) => e.kind === 'ACTIVITY_REVERSED');
    expect(reversals.map((e) => [e.lotId, e.amountMicros])).toEqual([
      [lotA, 3n * M],
      [lotB, M],
    ]);
    expect(db().lots.map((l) => l.remainingMicros)).toEqual([3n * M, 5n * M]);
    expectInvariants();
  });

  it('takes any entry of the debit, and a second call does nothing', async () => {
    await grant(3n * M);
    await grant(5n * M);
    await debit('two-parts', 4n * M);
    const second = db().entries.filter((e) => e.kind === 'ACTIVITY')[1];
    expect((await refundDebit(ORG, { entryId: second.id })).status).toBe('refunded');
    expect(await refundDebit(ORG, { entryId: second.id })).toEqual({ status: 'already_refunded' });
    expect(db().entries.filter((e) => e.kind === 'ACTIVITY_REVERSED')).toHaveLength(2);
  });

  it('makes a never-expiring grant lot when the lot has lapsed', async () => {
    const soon = new Date(Date.now() + 60_000);
    const lapsing = await grant(5n * M, soon);
    const result = await debit('lapse', 2n * M);
    const entryId = result.status === 'debited' ? result.entryId : '';
    // The lot lapses before the refund.
    vi.useFakeTimers({ now: soon.getTime() + 1000 });
    try {
      const refund = await refundDebit(ORG, { entryId });
      expect(refund.status).toBe('refunded');
    } finally {
      vi.useRealTimers();
    }
    const newLot = db().lots.find((l) => l.id !== lapsing);
    expect(newLot).toMatchObject({ kind: 'GRANT', expiresAt: null, remainingMicros: 2n * M });
    expectInvariants();
  });

  it('answers already_refunded when the unique index refuses a racing second', async () => {
    await grant(5n * M);
    const result = await debit('r', M);
    const entryId = result.status === 'debited' ? result.entryId : '';
    vi.spyOn(db().tx.billingLedgerEntry, 'create').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
    );
    expect(await refundDebit(ORG, { entryId })).toEqual({ status: 'already_refunded' });
  });

  it('refuses an entry that is not one of this org’s activity debits', async () => {
    await grant(5n * M);
    await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', M, {}));
    const usage = db().entries.find((e) => e.kind === 'USAGE');
    await expect(refundDebit(ORG, { entryId: usage?.id ?? '' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(refundDebit(ORG, { entryId: 'nope' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('settles a shortfall first when the refunded part drew from no lot', async () => {
    await grant(2n * M);
    // Allowed by the reserve check at the time; a usage debit then takes the balance negative.
    const result = await debit('pre', 2n * M);
    await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', 3n * M, {}));
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(-3n * M);
    const entryId = result.status === 'debited' ? result.entryId : '';

    await refundDebit(ORG, { entryId });

    // +2 against -3: the lot's return settles two of the three.
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(-M);
    expectInvariants();
  });
});
