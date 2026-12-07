/**
 * The ledger's write path (§144 t-1216): lot order, the draw, the shortfall
 * and its settlement, lapsing, and the three invariants after each.
 *
 * @see lib/billing/balance/ledger.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const fake = vi.hoisted(() => ({ db: null as FakeLedgerDb | null }));

vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return fake.db?.client;
  },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
}));

import {
  AccountOrgMissingError,
  Movement,
  SWEEP_SLACK_MS,
  onBalanceMoved,
  orderLotsForDraw,
  planCredit,
  planDraw,
  withAccountLock,
  type DrawableLot,
} from '@/lib/billing/balance/ledger';

const ORG = 'org_ledger';
const NOW = new Date('2026-12-07T12:00:00Z');
const M = 1_000_000n;

function db(): FakeLedgerDb {
  if (!fake.db) throw new Error('no fake db');
  return fake.db;
}

function lot(id: string, over: Partial<DrawableLot> = {}): DrawableLot {
  return {
    id,
    kind: 'GRANT',
    remainingMicros: 10n * M,
    expiresAt: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    ...over,
  };
}

/** The three invariants, asserted together. */
function expectInvariants(): void {
  const state = db().invariants(ORG);
  expect(state.balance).toBe(state.entrySum);
  expect(state.anyLotNegative).toBe(false);
  if (state.balance >= 0n) expect(state.lotRemainder).toBe(state.balance);
  else expect(state.anyLotLeft).toBe(false);
}

beforeEach(() => {
  fake.db = createFakeLedgerDb({ orgs: [ORG] });
});

describe('orderLotsForDraw', () => {
  it('draws allowance first, then the soonest to expire, never-expiring last, older on a tie', () => {
    const lots = [
      lot('never-old', { createdAt: new Date('2026-01-01') }),
      lot('expires-late', { expiresAt: new Date('2027-06-01') }),
      lot('never-new', { createdAt: new Date('2026-06-01') }),
      lot('allowance', { kind: 'ALLOWANCE', expiresAt: new Date('2027-12-01') }),
      lot('expires-soon', { expiresAt: new Date('2027-01-01') }),
    ];
    expect(orderLotsForDraw(lots).map((l) => l.id)).toEqual([
      'allowance',
      'expires-soon',
      'expires-late',
      'never-old',
      'never-new',
    ]);
  });

  it('breaks a full tie by id, so the order is stable', () => {
    const same = { createdAt: new Date('2026-01-01') };
    expect(orderLotsForDraw([lot('b', same), lot('a', same)]).map((l) => l.id)).toEqual(['a', 'b']);
  });
});

describe('planDraw', () => {
  it('takes what it can from each lot in turn', () => {
    const parts = planDraw([lot('a', { remainingMicros: 3n * M }), lot('b')], 5n * M);
    expect(parts).toEqual([
      { lotId: 'a', takeMicros: 3n * M },
      { lotId: 'b', takeMicros: 2n * M },
    ]);
  });

  it('puts what no lot holds on a part with no lot: the shortfall', () => {
    expect(planDraw([lot('a', { remainingMicros: 3n * M })], 5n * M)).toEqual([
      { lotId: 'a', takeMicros: 3n * M },
      { lotId: null, takeMicros: 2n * M },
    ]);
  });

  it('answers one part of zero for a debit of zero, so a zero charge still has an entry', () => {
    expect(planDraw([lot('a')], 0n)).toEqual([{ lotId: null, takeMicros: 0n }]);
  });

  it('skips a lot with nothing left, and refuses a negative debit', () => {
    expect(planDraw([lot('empty', { remainingMicros: 0n }), lot('b')], M)).toEqual([
      { lotId: 'b', takeMicros: M },
    ]);
    expect(() => planDraw([], -1n)).toThrow('positive');
  });
});

describe('planCredit', () => {
  it('keeps the whole amount when there is no shortfall', () => {
    expect(planCredit(4n * M, 10n * M)).toEqual({ remainingMicros: 10n * M, settledMicros: 0n });
  });

  it('settles the shortfall first', () => {
    expect(planCredit(-3n * M, 10n * M)).toEqual({
      remainingMicros: 7n * M,
      settledMicros: 3n * M,
    });
  });

  it('is wholly absorbed by a shortfall larger than it', () => {
    expect(planCredit(-30n * M, 10n * M)).toEqual({ remainingMicros: 0n, settledMicros: 10n * M });
  });

  it('refuses an amount of zero or less', () => {
    expect(() => planCredit(0n, 0n)).toThrow('positive');
  });
});

describe('withAccountLock', () => {
  it('opens the account on first need, its watermark an hour back, at zero', async () => {
    await withAccountLock(ORG, () => Promise.resolve(null), NOW);
    const account = db().accounts.get(ORG);
    expect(account?.balanceMicros).toBe(0n);
    expect(account?.chargedThrough.getTime()).toBe(NOW.getTime() - SWEEP_SLACK_MS);
  });

  it('refuses an org that does not exist', async () => {
    await expect(withAccountLock('org_gone', () => Promise.resolve(null), NOW)).rejects.toThrow(
      AccountOrgMissingError
    );
  });

  it('draws a debit across two lots as two entries, numbered from 0, in draw order', async () => {
    await withAccountLock(
      ORG,
      async (ledger) => {
        await ledger.credit('GRANT', 'GRANT', 4n * M, { expiresAt: null }, {});
        await ledger.credit(
          'ALLOWANCE',
          'ALLOWANCE',
          3n * M,
          { expiresAt: new Date('2027-01-01') },
          {}
        );
      },
      NOW
    );
    const allowance = db().lots.find((l) => l.kind === 'ALLOWANCE');
    const grant = db().lots.find((l) => l.kind === 'GRANT');

    const written = await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', 5n * M, {}), NOW);

    expect(written.map((e) => [e.lotId, e.amountMicros, e.part, e.balanceAfterMicros])).toEqual([
      [allowance?.id, -3n * M, 0, 4n * M],
      [grant?.id, -2n * M, 1, 2n * M],
    ]);
    expect(allowance?.remainingMicros).toBe(0n);
    expect(grant?.remainingMicros).toBe(2n * M);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(2n * M);
    expectInvariants();
  });

  it('leaves a shortfall past the last lot, which the next lot settles', async () => {
    await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', 2n * M, {}, {}), NOW);
    const debit = await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', 5n * M, {}), NOW);
    expect(debit.map((e) => [e.lotId === null, e.amountMicros])).toEqual([
      [false, -2n * M],
      [true, -3n * M],
    ]);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(-3n * M);
    expectInvariants();

    const { lotId, entries } = await withAccountLock(
      ORG,
      (ledger) => ledger.credit('GRANT', 'GRANT', 10n * M, {}, {}),
      NOW
    );
    const settled = db().entries.find((e) => e.kind === 'SHORTFALL_SETTLED');
    expect(entries).toHaveLength(2);
    expect(settled).toMatchObject({ lotId, amountMicros: 0n, settledMicros: 3n * M });
    expect(db().lots.find((l) => l.id === lotId)?.remainingMicros).toBe(7n * M);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(7n * M);
    expectInvariants();
  });

  it('lapses a lot past its date before anything draws, so it is never spent', async () => {
    const yesterday = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
    await withAccountLock(
      ORG,
      async (ledger) => {
        await ledger.credit(
          'GRANT',
          'GRANT',
          4n * M,
          { expiresAt: new Date(NOW.getTime() + 1000) },
          {}
        );
        await ledger.credit('GRANT', 'GRANT', 6n * M, {}, {});
      },
      yesterday
    );

    const written = await withAccountLock(
      ORG,
      async (ledger) => ({ lapsed: ledger.lapsedLots, drawn: await ledger.draw('USAGE', M, {}) }),
      new Date(NOW.getTime() + 2000)
    );

    expect(written.lapsed).toBe(1);
    const expiry = db().entries.find((e) => e.kind === 'EXPIRY');
    expect(expiry?.amountMicros).toBe(-4n * M);
    // The lapsed lot is not drawn: the debit came from the other one.
    expect(written.drawn).toHaveLength(1);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(5n * M);
    expectInvariants();
  });

  it('records a postpaid charge without moving the balance or a lot', async () => {
    await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', 2n * M, {}, {}), NOW);
    const entry = await withAccountLock(ORG, (ledger) => ledger.record('USAGE', -M, {}), NOW);
    expect(entry).toMatchObject({ amountMicros: -M, balanceAfterMicros: 2n * M, lotId: null });
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(2n * M);
  });

  it('returns an amount to a lot, settling a shortfall first', async () => {
    await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', 2n * M, {}, {}), NOW);
    const target = db().lots[0];
    await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', 5n * M, {}), NOW);

    await withAccountLock(
      ORG,
      (ledger) => ledger.returnToLot(target.id, 'ACTIVITY_REVERSED', 4n * M, new Movement(), {}),
      NOW
    );

    // -3 + 4 = 1: three of the four settled the shortfall, one went back to the lot.
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(M);
    expect(target.remainingMicros).toBe(M);
    expect(db().entries.find((e) => e.kind === 'SHORTFALL_SETTLED')?.settledMicros).toBe(3n * M);
    expectInvariants();
  });

  it('leaves a lapse out of what it tells listeners: the gate already left the lot out', async () => {
    const heard: bigint[] = [];
    onBalanceMoved((orgId, moved) => {
      if (orgId === ORG) heard.push(moved);
    });
    const yesterday = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
    await withAccountLock(
      ORG,
      (ledger) =>
        ledger.credit('GRANT', 'GRANT', 40n * M, { expiresAt: new Date(NOW.getTime() - 1) }, {}),
      yesterday
    );
    await withAccountLock(
      ORG,
      (ledger) => ledger.credit('GRANT', 'GRANT', 60n * M, {}, {}),
      yesterday
    );
    heard.length = 0;

    // The lock lapses the 40 and the draw takes 1: the counter moves by -41,
    // and listeners hear only the -1.
    await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', M, {}), NOW);

    expect(db().accounts.get(ORG)?.balanceMicros).toBe(59n * M);
    expect(heard).toEqual([-M]);
  });

  it('tells its listeners what a commit moved, and nothing when it moved nothing', async () => {
    const heard: [string, bigint][] = [];
    onBalanceMoved((orgId, moved) => heard.push([orgId, moved]));
    await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', 3n * M, {}, {}), NOW);
    await withAccountLock(ORG, () => Promise.resolve(null), NOW);
    await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', M, {}), NOW);
    expect(heard).toEqual([
      [ORG, 3n * M],
      [ORG, -M],
    ]);
  });
});
