/**
 * Charging AI use to the ledger (§144 t-1216,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`): the inline
 * charge, exactly once per cost row, and the sweep behind it. Real pricing
 * (`priceAiCall`) and real ledger arithmetic, over an in-memory database.
 *
 * @see lib/billing/balance/charge.ts
 */

import { Prisma, type AiCostLog } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiCharging } from '@/lib/billing/ai-charging';
import type { OrgPricing } from '@/lib/billing/price-book';
import { emptyPriceBookContent, type PriceBookContent } from '@/lib/validations/price-book';
import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const state = vi.hoisted(() => ({
  db: null as FakeLedgerDb | null,
  charging: null as AiCharging | null,
  pricing: null as OrgPricing | null,
  orgId: null as string | null,
  costRows: [] as AiCostLog[],
  multi: false,
  systemReads: 0,
}));

vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return state.db?.client;
  },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
  runAsSystem: (_reason: string, fn: () => Promise<unknown>) => {
    state.systemReads += 1;
    return fn();
  },
  isMultiTenant: () => state.multi,
  orgIdForCall: () => state.orgId,
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => state.charging,
  pricingRuleOf: () => undefined,
}));
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  resolveOrgPricing: vi.fn(() => Promise.resolve(state.pricing)),
}));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  SWEEP_BATCH,
  SWEEP_FAILING_ALERT_MS,
  SWEEP_MAX_LOOKBACK_MS,
  SWEEP_TRAIL_MS,
  activityOf,
  aiChargeSweep,
  chargeCostRow,
  chargeCostRowQuietly,
  costRowOf,
  failingChargeSweeps,
} from '@/lib/billing/balance/charge';
import { withAccountLock } from '@/lib/billing/balance/ledger';
import { resolveOrgPricing } from '@/lib/billing/price-book';
import { logger } from '@/lib/logging';

const ORG = 'org_charge';
const M = 1_000_000n;
const NOW = new Date('2026-12-07T12:00:00Z');

function charging(over: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...over,
  };
}

/** ConQuest's version 1: a credit is a US cent, `standard` at 3,000 bps. */
function pricing(content: Partial<PriceBookContent> = {}): OrgPricing {
  return {
    version: {
      id: 'pbv_1',
      number: 1,
      effectiveFrom: new Date('2026-12-01T00:00:00Z'),
      content: {
        ...emptyPriceBookContent(),
        microsPerUsd: { unit: 100_000_000n, gbp: 790_000n },
        tiers: [{ key: 'standard', label: 'Standard', markupBps: 3_000 }],
        defaultTier: 'standard',
        ...content,
      },
    },
    lateVersion: false,
    pinned: false,
    tierKey: 'standard',
    missingTierKey: null,
    markupBps: 3_000,
    markupOverridden: false,
    ownKeyFeeBps: null,
  };
}

let rowSeq = 0;
function costRow(over: Partial<AiCostLog> = {}): AiCostLog {
  rowSeq += 1;
  return {
    id: `cost_${rowSeq}`,
    agentId: null,
    conversationId: null,
    workflowExecutionId: null,
    model: 'claude-sonnet-5-5',
    provider: 'anthropic',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputCostUsd: 0.03,
    outputCostUsd: 0.0121,
    totalCostUsd: 0.0421,
    isLocal: false,
    ownKey: false,
    operation: 'chat',
    metadata: null,
    traceId: null,
    spanId: null,
    userId: null,
    orgId: ORG,
    createdAt: new Date(NOW.getTime() - 5 * 60 * 1000),
    ...over,
  };
}

function db(): FakeLedgerDb {
  if (!state.db) throw new Error('no fake db');
  return state.db;
}

function entriesFor(costLogId: string) {
  return db().entries.filter((e) => e.costLogId === costLogId);
}

/** Open the org's account as of `at`: its watermark starts an hour before. */
async function openAccount(at: Date): Promise<void> {
  await withAccountLock(ORG, () => Promise.resolve(null), at);
}

async function grant(amount: bigint): Promise<void> {
  await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', amount, {}, {}));
}

beforeEach(() => {
  state.db = createFakeLedgerDb({ orgs: [ORG] });
  state.charging = charging();
  state.pricing = pricing();
  state.orgId = ORG;
  state.costRows = [];
  state.multi = false;
  vi.mocked(resolveOrgPricing).mockReset();
  vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.resolve(state.pricing));
  // The sweep's one raw query: the org's rows after the watermark with no part 0.
  state.db.client.$queryRaw = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (!sql.includes('FROM "ai_cost_log"')) throw new Error(`unexpected ${sql}`);
    const [orgId, after, upTo, ownKeyFee, limit] = values as [string, Date, Date, boolean, number];
    return state.costRows
      .filter(
        (r) =>
          r.orgId === orgId &&
          r.createdAt > after &&
          r.createdAt <= upTo &&
          !r.isLocal &&
          (ownKeyFee || !r.ownKey) &&
          !db().entries.some((e) => e.costLogId === r.id && e.part === 0)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }) as unknown as typeof state.db.client.$queryRaw;
});

describe('chargeCostRow', () => {
  it('does nothing at rest: no way to charge chosen', async () => {
    state.charging = null;
    expect(await chargeCostRow(costRow())).toBe('off');
    expect(resolveOrgPricing).not.toHaveBeenCalled();
    expect(db().accounts.size).toBe(0);
  });

  it('does nothing for a row with no org', async () => {
    expect(await chargeCostRow(costRow({ orgId: null }))).toBe('no_org');
  });

  it.each([
    ['a local call', { isLocal: true }],
    ['a call on the org’s own key, with no own-key fee', { ownKey: true }],
  ])('settles %s with no entry and no pricing', async (_label, over) => {
    expect(await chargeCostRow(costRow(over))).toBe('not_charged');
    expect(resolveOrgPricing).not.toHaveBeenCalled();
    expect(db().entries).toHaveLength(0);
  });

  it('settles an exempt org’s call with no entry', async () => {
    state.charging = charging({ exempt: ({ orgId }) => orgId === ORG });
    expect(await chargeCostRow(costRow())).toBe('not_charged');
    expect(db().entries).toHaveLength(0);
  });

  it('debits a unit balance by cost plus markup: $0.0421 at 30% is 5.473 credits', async () => {
    await grant(1_000n * M);
    const row = costRow({ metadata: { activity: 'report_draft' } });

    expect(await chargeCostRow(row)).toBe('charged');

    const [entry] = entriesFor(row.id);
    expect(entry).toMatchObject({
      kind: 'USAGE',
      part: 0,
      amountMicros: -5_473_000n,
      priceBookVersionId: 'pbv_1',
      ruleKey: 'cost_plus_markup',
      tierKey: 'standard',
      markupBps: 3_000,
      activityKey: 'report_draft',
      operation: 'chat',
      notCharged: null,
    });
    // Dated when the call happened, not when it was charged.
    expect(entry.occurredAt).toEqual(row.createdAt);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(1_000n * M - 5_473_000n);
  });

  it('debits a money balance in the account’s currency: $0.01 at 20% is 0.948 pence', async () => {
    state.charging = charging({ way: 'prepaid_money', unit: null });
    state.pricing = { ...pricing(), markupBps: 2_000 };
    await grant(50n * M);
    await withAccountLock(ORG, (ledger) =>
      ledger.tx.orgBillingAccount.update({ where: { orgId: ORG }, data: { currency: 'gbp' } })
    );
    const row = costRow({ totalCostUsd: 0.01 });

    await chargeCostRow(row);

    expect(entriesFor(row.id)[0].amountMicros).toBe(-9_480n);
  });

  it('charges a row exactly once: the second try finds part 0 and writes nothing', async () => {
    await grant(100n * M);
    const row = costRow();
    expect(await chargeCostRow(row)).toBe('charged');
    expect(await chargeCostRow(row)).toBe('already_charged');
    expect(entriesFor(row.id)).toHaveLength(1);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(100n * M - 5_473_000n);
  });

  it('answers already_charged when the unique key refuses a racing writer', async () => {
    await grant(100n * M);
    vi.spyOn(db().tx.billingLedgerEntry, 'findUnique').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
    );
    expect(await chargeCostRow(costRow())).toBe('already_charged');
  });

  it('records a zero entry with the reason when the version cannot price the call', async () => {
    state.pricing = pricing({ microsPerUsd: {} });
    const row = costRow();
    expect(await chargeCostRow(row)).toBe('charged');
    expect(entriesFor(row.id)).toEqual([
      expect.objectContaining({ amountMicros: 0n, notCharged: 'refused_unpriced', lotId: null }),
    ]);
  });

  it('waits when no price book is published', async () => {
    state.pricing = null;
    expect(await chargeCostRow(costRow())).toBe('no_price_book');
    expect(db().entries).toHaveLength(0);
  });

  it('under postpaid records the charge in the currency and moves no balance', async () => {
    state.charging = charging({ way: 'postpaid', unit: null });
    const row = costRow();
    expect(await chargeCostRow(row)).toBe('charged');
    // 42,100 × 13,000 × 790,000 ÷ 10¹⁰ = 43,236.7, rounded half up.
    expect(entriesFor(row.id)).toEqual([
      expect.objectContaining({ kind: 'USAGE', amountMicros: -43_237n, lotId: null }),
    ]);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(0n);
  });

  it('leaves a call to the sweep when the billing currency was fixed while it was priced (t-1221)', async () => {
    state.charging = charging({ way: 'postpaid', unit: null });
    // The account exists with no currency; while the call is being priced (in
    // the app's first), a subscription's webhook fixes another.
    await withAccountLock(ORG, () => Promise.resolve(null));
    vi.mocked(resolveOrgPricing).mockImplementationOnce(() => {
      const account = db().accounts.get(ORG);
      if (account) account.currency = 'usd';
      return Promise.resolve(state.pricing);
    });
    const row = costRow();

    await expect(chargeCostRow(row)).rejects.toThrow(/currency changed/);
    expect(entriesFor(row.id)).toHaveLength(0);
    // The sweep's attempt prices it in the currency the account holds now.
    expect(await chargeCostRow(row)).toBe('charged');
  });

  it('takes a debit past the balance into a shortfall: running work is never stopped', async () => {
    await grant(M);
    await chargeCostRow(costRow());
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(M - 5_473_000n);
    expect(entriesFor(`cost_${rowSeq}`).map((e) => e.lotId === null)).toEqual([false, true]);
  });

  it('answers no_org when the org was erased between the call and the charge', async () => {
    db().orgs.delete(ORG);
    expect(await chargeCostRow(costRow())).toBe('no_org');
  });
});

describe('chargeCostRowQuietly', () => {
  it('never throws: a failure is logged and left to the sweep', async () => {
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));
    expect(await chargeCostRowQuietly(costRow())).toBe('failed');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('the sweep will charge it'),
      expect.objectContaining({ orgId: ORG, error: 'db down' })
    );
  });
});

describe('aiChargeSweep', () => {
  it('makes no query at rest, for no org, or for an exempt org', async () => {
    state.charging = null;
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 0 });
    state.charging = charging({ exempt: () => true });
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 0 });
    state.charging = charging();
    state.orgId = null;
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 0 });
    expect(db().accounts.size).toBe(0);
  });

  it('charges a row the inline debit missed, once, and opens the account an hour back', async () => {
    const missed = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60 * 1000) });
    state.costRows.push(missed);

    const first = await aiChargeSweep(NOW);
    const second = await aiChargeSweep(NOW);

    expect(first).toEqual({ charged: 1, failed: 0, settled: 0, waiting: false });
    expect(second.charged).toBe(0);
    expect(entriesFor(missed.id)).toHaveLength(1);
  });

  it('does not charge a row the inline debit already charged', async () => {
    await grant(10n * M);
    const row = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60 * 1000) });
    state.costRows.push(row);
    await chargeCostRow(row);

    expect((await aiChargeSweep(NOW)).charged).toBe(0);
    expect(entriesFor(row.id)).toHaveLength(1);
  });

  it('leaves a row younger than a minute to the inline charge', async () => {
    state.costRows.push(costRow({ createdAt: new Date(NOW.getTime() - 10_000) }));
    expect((await aiChargeSweep(NOW)).charged).toBe(0);
  });

  it('moves the watermark forward to an hour behind what it looked at, never back', async () => {
    await aiChargeSweep(NOW);
    // Opened now, an hour back: an hour behind a minute ago is earlier, so it stays.
    expect(db().accounts.get(ORG)?.chargedThrough.getTime()).toBe(NOW.getTime() - SWEEP_TRAIL_MS);
    const later = new Date(NOW.getTime() + 2 * SWEEP_TRAIL_MS);
    await aiChargeSweep(later);
    expect(db().accounts.get(ORG)?.chargedThrough.getTime()).toBe(
      later.getTime() - 60 * 1000 - SWEEP_TRAIL_MS
    );
  });

  it('never moves the watermark past a row that failed, and retries it next tick', async () => {
    const failing = costRow({ createdAt: new Date(NOW.getTime() - 50 * 60 * 1000) });
    const fine = costRow({ createdAt: new Date(NOW.getTime() - 40 * 60 * 1000) });
    state.costRows.push(failing, fine);
    await openAccount(new Date(NOW.getTime() - 2 * SWEEP_TRAIL_MS));
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));

    const first = await aiChargeSweep(new Date(NOW.getTime() + 3 * SWEEP_TRAIL_MS));

    expect(first).toMatchObject({ charged: 1, failed: 1 });
    expect(db().accounts.get(ORG)?.chargedThrough.getTime()).toBe(failing.createdAt.getTime() - 1);
    const retry = await aiChargeSweep(new Date(NOW.getTime() + 3 * SWEEP_TRAIL_MS));
    expect(retry.charged).toBe(1);
    expect(entriesFor(failing.id)).toHaveLength(1);
  });

  it('stops for the org when no price book is published: the rows wait', async () => {
    state.pricing = null;
    const row = costRow();
    state.costRows.push(row);
    expect(await aiChargeSweep(NOW)).toMatchObject({ waiting: true, charged: 0 });
    expect(db().accounts.get(ORG)?.chargedThrough.getTime()).toBeLessThan(row.createdAt.getTime());
  });

  it('counts a row priced as never charged as settled', async () => {
    state.charging = charging({ ownKeyFee: true });
    state.pricing = pricing();
    // An own-key row reaches pricing when the app charges a fee; with no fee
    // rate in the version it prices as not charged.
    state.costRows.push(costRow({ ownKey: true }));
    expect(await aiChargeSweep(NOW)).toMatchObject({ settled: 1, charged: 0 });
  });

  it('stops at the last row of a full batch, so the next tick continues from it', async () => {
    await openAccount(new Date(NOW.getTime() - 3 * SWEEP_TRAIL_MS));
    for (let i = 0; i < SWEEP_BATCH + 1; i++) {
      state.costRows.push(costRow({ createdAt: new Date(NOW.getTime() - 2 * 3_600_000 + i) }));
    }
    const first = await aiChargeSweep(NOW);
    expect(first.charged).toBe(SWEEP_BATCH);
    const second = await aiChargeSweep(NOW);
    expect(second.charged).toBe(1);
  });
});

describe('aiChargeSweep past rows settled with no entry', () => {
  it('moves past a full batch of them within the trail, so rows behind it are reached', async () => {
    state.charging = charging({ ownKeyFee: true });
    // Own-key rows with no fee rate in the version: settled, no entry, so the
    // query finds them again every tick.
    await openAccount(new Date(NOW.getTime() - 3 * SWEEP_TRAIL_MS));
    const base = NOW.getTime() - 2 * SWEEP_TRAIL_MS;
    for (let i = 0; i < SWEEP_BATCH; i++) {
      state.costRows.push(costRow({ ownKey: true, createdAt: new Date(base + i) }));
    }
    const paid = costRow({ createdAt: new Date(base + SWEEP_BATCH + 10) });
    state.costRows.push(paid);

    const first = await aiChargeSweep(NOW);
    const second = await aiChargeSweep(NOW);

    expect(first.settled).toBe(SWEEP_BATCH);
    expect(second.charged).toBe(1);
    expect(entriesFor(paid.id)).toHaveLength(1);
  });
});

describe('aiChargeSweep’s furthest look back', () => {
  it('leaves rows older than a day uncharged, so time charging did not apply is not charged later', async () => {
    // The watermark was left far behind (the org was exempt for a month).
    await openAccount(new Date(NOW.getTime() - 30 * 24 * 3_600_000));
    const old = costRow({ createdAt: new Date(NOW.getTime() - SWEEP_MAX_LOOKBACK_MS - 60_000) });
    const recent = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    state.costRows.push(old, recent);

    expect((await aiChargeSweep(NOW)).charged).toBe(1);
    expect(entriesFor(old.id)).toHaveLength(0);
    expect(entriesFor(recent.id)).toHaveLength(1);
  });
});

describe('the cost row as pricing reads it', () => {
  it('takes the row’s own fields and the activity from its metadata', () => {
    const row = costRow({ metadata: { activity: 'x', other: 1 } });
    expect(costRowOf(row)).toMatchObject({ model: row.model, totalCostUsd: 0.0421, ownKey: false });
    expect(activityOf(row.metadata)).toBe('x');
    expect(activityOf(null)).toBeNull();
    expect(activityOf(['activity'])).toBeNull();
    expect(activityOf({ activity: '' })).toBeNull();
  });
});

describe('aiChargeSweep records whether it is failing (t-1224)', () => {
  const failingSince = () => db().accounts.get(ORG)?.chargeSweepFailingSince ?? null;

  it('sets the time of the first failed run, and keeps it while runs keep failing', async () => {
    state.costRows.push(costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) }));
    vi.mocked(resolveOrgPricing).mockRejectedValue(new Error('db down'));

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });
    expect(failingSince()).toEqual(NOW);

    const later = new Date(NOW.getTime() + 5 * 60_000);
    expect(await aiChargeSweep(later)).toMatchObject({ failed: 1 });
    expect(failingSince()).toEqual(NOW);
  });

  it('clears it when a run next succeeds, and the failed row is then charged', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    state.costRows.push(row);
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));
    await aiChargeSweep(NOW);
    expect(failingSince()).toEqual(NOW);

    const next = await aiChargeSweep(new Date(NOW.getTime() + 60_000));

    expect(next).toMatchObject({ charged: 1, failed: 0 });
    expect(failingSince()).toBeNull();
    expect(entriesFor(row.id)).toHaveLength(1);
  });

  it('records a run that throws outside a row’s charge, and the error still reaches the job', async () => {
    await openAccount(NOW);
    db().client.$queryRaw = async () => {
      throw new Error('query failed');
    };

    await expect(aiChargeSweep(NOW)).rejects.toThrow('query failed');
    expect(failingSince()).toEqual(NOW);
  });

  it('records a failure for an org with no account yet by opening one, an hour back', async () => {
    db().client.orgBillingAccount.findUnique = async () => {
      throw new Error('read failed');
    };

    await expect(aiChargeSweep(NOW)).rejects.toThrow('read failed');

    const account = db().accounts.get(ORG);
    expect(account?.chargeSweepFailingSince).toEqual(NOW);
    expect(account?.chargedThrough.getTime()).toBe(NOW.getTime() - SWEEP_TRAIL_MS);
  });

  it('leaves an earlier failure time as it is when the record is already set', async () => {
    await openAccount(NOW);
    const earlier = new Date(NOW.getTime() - 3_600_000);
    db().accounts.get(ORG)!.chargeSweepFailingSince = earlier;
    db().client.$queryRaw = async () => {
      throw new Error('query failed');
    };

    const updateMany = vi.spyOn(db().client.orgBillingAccount, 'updateMany');
    const upsert = vi.spyOn(db().client.orgBillingAccount, 'upsert');

    await expect(aiChargeSweep(NOW)).rejects.toThrow('query failed');
    expect(failingSince()).toEqual(earlier);
    // Already failing: nothing is written.
    expect(updateMany).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no write while already failing
    expect(upsert).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no write while already failing
  });

  it('writes nothing on a run that succeeds with no failure to clear', async () => {
    await openAccount(NOW);
    const updateMany = vi.spyOn(db().client.orgBillingAccount, 'updateMany');

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 0 });
    expect(updateMany.mock.calls.some(([args]) => 'chargeSweepFailingSince' in args.data)).toBe(
      false
    );
  });

  it('keeps the record through a run that stopped waiting for a price book', async () => {
    await openAccount(NOW);
    db().accounts.get(ORG)!.chargeSweepFailingSince = NOW;
    state.pricing = null;
    state.costRows.push(costRow());

    expect(await aiChargeSweep(NOW)).toMatchObject({ waiting: true, failed: 0 });
    expect(failingSince()).toEqual(NOW);
  });

  it('does not count rows waiting for a price book as a failure', async () => {
    state.pricing = null;
    state.costRows.push(costRow());

    expect(await aiChargeSweep(NOW)).toMatchObject({ waiting: true, failed: 0 });
    expect(failingSince()).toBeNull();
  });

  it('does not touch the record for an exempt org (the sweep does not visit it)', async () => {
    await openAccount(NOW);
    db().accounts.get(ORG)!.chargeSweepFailingSince = NOW;
    state.charging = charging({ exempt: () => true });

    await aiChargeSweep(new Date(NOW.getTime() + 60_000));

    expect(failingSince()).toEqual(NOW);
  });

  it('logs and swallows a record that cannot be written: the run’s answer stands', async () => {
    await openAccount(NOW);
    db().accounts.get(ORG)!.chargeSweepFailingSince = NOW;
    db().client.orgBillingAccount.updateMany = async () => {
      throw new Error('write failed');
    };

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 0 });
    expect(logger.error).toHaveBeenCalledWith(
      'billing: whether the charge sweep failed could not be recorded',
      { orgId: ORG, succeeded: true, error: 'write failed' }
    );
  });
});

describe('failingChargeSweeps (t-1224)', () => {
  interface FindManyArgs {
    where: { chargeSweepFailingSince: { lte: Date } };
    orderBy: unknown;
    select: unknown;
  }
  let accounts: { orgId: string; name: string; failingSince: Date | null }[];
  let findMany: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    accounts = [];
    findMany = vi.fn(async ({ where }: FindManyArgs) =>
      accounts
        .filter(
          (a) =>
            a.failingSince !== null &&
            a.failingSince.getTime() <= where.chargeSweepFailingSince.lte.getTime()
        )
        .sort((a, b) => (a.failingSince?.getTime() ?? 0) - (b.failingSince?.getTime() ?? 0))
        .map((a) => ({ orgId: a.orgId, org: { name: a.name } }))
    );
    Object.assign(db().client.orgBillingAccount, { findMany });
    state.systemReads = 0;
  });

  const at = (msBeforeNow: number) => new Date(NOW.getTime() - msBeforeNow);

  it('lists an org failing for 24 hours or more, by id and name only, oldest first', async () => {
    accounts.push(
      { orgId: 'org_b', name: 'Beta', failingSince: at(SWEEP_FAILING_ALERT_MS) },
      { orgId: 'org_a', name: 'Alpha', failingSince: at(3 * SWEEP_FAILING_ALERT_MS) }
    );

    expect(await failingChargeSweeps(NOW)).toEqual([
      { orgId: 'org_a', orgName: 'Alpha' },
      { orgId: 'org_b', orgName: 'Beta' },
    ]);
    // A suspended org is never visited by the job, so it would never clear.
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ org: { status: 'ACTIVE' } }),
      })
    );
    expect(SWEEP_FAILING_ALERT_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('does not list an org failing for less than 24 hours, or not failing', async () => {
    accounts.push(
      { orgId: 'org_a', name: 'Alpha', failingSince: at(SWEEP_FAILING_ALERT_MS - 1) },
      { orgId: 'org_b', name: 'Beta', failingSince: null }
    );

    expect(await failingChargeSweeps(NOW)).toEqual([]);
  });

  it('leaves out an exempt org, and answers nothing at rest', async () => {
    accounts.push({ orgId: 'org_a', name: 'Alpha', failingSince: at(SWEEP_FAILING_ALERT_MS) });
    state.charging = charging({ exempt: ({ orgId }) => orgId === 'org_a' });
    expect(await failingChargeSweeps(NOW)).toEqual([]);

    state.charging = null;
    expect(await failingChargeSweeps(NOW)).toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('reads across orgs at multi, and lists at most 100', async () => {
    state.multi = true;
    for (let i = 0; i < 101; i++) {
      accounts.push({
        orgId: `org_${i}`,
        name: `Org ${i}`,
        failingSince: at(SWEEP_FAILING_ALERT_MS + i),
      });
    }

    const listed = await failingChargeSweeps(NOW);

    expect(listed).toHaveLength(100);
    expect(state.systemReads).toBe(1);
    state.multi = false;
  });
});
