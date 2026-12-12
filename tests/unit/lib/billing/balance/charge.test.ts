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
  SWEEP_MAX_LOOKBACK_MS,
  SWEEP_RETRY_BATCH,
  SWEEP_TRAIL_MS,
  activityOf,
  aiChargeSweep,
  chargeCostRow,
  chargeCostRowQuietly,
  chargeableAtCall,
  costRowOf,
  failingChargeSweeps,
  failureCodeOf,
  recordChargeFailure,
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
    // Made while the org was charged (t-1235): the rows these tests charge.
    chargeable: true,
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

/** Put the org's watermark at `at`, as if its sweep had run then. */
function watermarkAt(at: Date): void {
  const account = db().accounts.get(ORG);
  if (account) account.chargedThrough = at;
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
          // Only a row chargeable when made (t-1235).
          (!sql.includes('"chargeable" = true') || r.chargeable) &&
          !r.isLocal &&
          (ownKeyFee || !r.ownKey) &&
          !db().entries.some((e) => e.costLogId === r.id && e.part === 0) &&
          // A row with a failed charge recorded is the retry pass's (t-1233).
          !db().failed.some((f) => f.costLogId === r.id)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
  }) as unknown as typeof state.db.client.$queryRaw;
  // The retry pass reads its rows by id (t-1233); config health reads org names.
  Object.assign(state.db.client, {
    aiCostLog: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        state.costRows.filter((r) => where.id.in.includes(r.id)),
    },
    org: {
      ...state.db.client.org,
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, name: `Name of ${id}` })),
    },
  });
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

  it('settles a call not chargeable when made (the org was exempt) with no entry and no pricing', async () => {
    expect(await chargeCostRow(costRow({ chargeable: false }))).toBe('not_charged');
    expect(resolveOrgPricing).not.toHaveBeenCalled();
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

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe('aiChargeSweep records whether its runs fail as a whole (t-1224, narrowed by t-1233)', () => {
  const failingSince = () => db().accounts.get(ORG)?.chargeSweepFailingSince ?? null;

  it('records a run that throws outside a row’s charge, and the error still reaches the job', async () => {
    await openAccount(NOW);
    db().client.$queryRaw = async () => {
      throw new Error('query failed');
    };

    await expect(aiChargeSweep(NOW)).rejects.toThrow('query failed');
    expect(failingSince()).toEqual(NOW);
  });

  it('does not record a run as failing when only a row’s charge failed: the row is recorded instead', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    state.costRows.push(row);
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });

    expect(failingSince()).toBeNull();
    expect(db().failed).toEqual([expect.objectContaining({ costLogId: row.id, orgId: ORG })]);
  });

  it('clears it when a run next completes, even one in which a row’s charge failed', async () => {
    await openAccount(NOW);
    db().accounts.get(ORG)!.chargeSweepFailingSince = new Date(NOW.getTime() - HOUR);
    state.costRows.push(costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) }));
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });
    expect(failingSince()).toBeNull();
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
    const earlier = new Date(NOW.getTime() - HOUR);
    db().accounts.get(ORG)!.chargeSweepFailingSince = earlier;
    db().client.$queryRaw = async () => {
      throw new Error('query failed');
    };
    const updateMany = vi.spyOn(db().client.orgBillingAccount, 'updateMany');
    const upsert = vi.spyOn(db().client.orgBillingAccount, 'upsert');

    await expect(aiChargeSweep(NOW)).rejects.toThrow('query failed');
    expect(failingSince()).toEqual(earlier);
    expect(updateMany).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no write while already failing
    expect(upsert).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no write while already failing
  });

  it('writes nothing on a run that completes with no failure to clear', async () => {
    await openAccount(NOW);
    const updateMany = vi.spyOn(db().client.orgBillingAccount, 'updateMany');

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 0 });
    expect(updateMany.mock.calls.some(([args]) => 'chargeSweepFailingSince' in args.data)).toBe(
      false
    );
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

describe('a failed charge is remembered (t-1233)', () => {
  it('records an inline failure once: first and last failure, and the error’s code, never its message', async () => {
    const row = costRow({ metadata: { activity: 'report_draft' } });
    vi.mocked(resolveOrgPricing).mockRejectedValue(new Error('secret prompt text'));

    expect(await chargeCostRowQuietly(row)).toBe('failed');
    const first = db().failed[0]?.firstFailedAt;
    expect(await chargeCostRowQuietly(row)).toBe('failed');

    expect(db().failed).toHaveLength(1);
    const [record] = db().failed;
    expect(record).toMatchObject({
      costLogId: row.id,
      orgId: ORG,
      operation: 'chat',
      activityKey: 'report_draft',
      ownKey: false,
      occurredAt: row.createdAt,
      lastError: 'Error',
    });
    expect(record.firstFailedAt).toEqual(first);
    expect(record.lastFailedAt.getTime()).toBeGreaterThanOrEqual(first.getTime());
    expect(JSON.stringify(record)).not.toContain('secret');
  });

  it('records a sweep failure, and the sweep does not take the recorded row again as a new one', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    state.costRows.push(row);
    vi.mocked(resolveOrgPricing).mockRejectedValue(new Error('db down'));

    await aiChargeSweep(NOW);
    const later = new Date(NOW.getTime() + 60_000);
    // Tried once a run: by the retry pass, not again by the new rows' pass.
    vi.mocked(resolveOrgPricing).mockClear();
    expect(await aiChargeSweep(later)).toMatchObject({ failed: 1 });
    expect(resolveOrgPricing).toHaveBeenCalledTimes(1);
    expect(db().failed).toHaveLength(1);
    expect(db().failed[0]).toMatchObject({ firstFailedAt: NOW, lastFailedAt: later });
  });

  it('retries a failed charge past the day’s look-back until it succeeds, then charges it once', async () => {
    await grant(10n * M);
    const row = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    state.costRows.push(row);
    vi.mocked(resolveOrgPricing).mockRejectedValue(new Error('db down'));
    await chargeCostRowQuietly(row);

    // A day, two days and three days on, it still fails: it is still tried.
    for (const after of [HOUR, DAY + HOUR, 2 * DAY + HOUR, 3 * DAY]) {
      vi.mocked(resolveOrgPricing).mockClear();
      expect(await aiChargeSweep(new Date(NOW.getTime() + after))).toMatchObject({ failed: 1 });
      expect(resolveOrgPricing).toHaveBeenCalledTimes(1);
    }
    expect(entriesFor(row.id)).toHaveLength(0);

    // The cause is fixed.
    vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.resolve(state.pricing));
    const fixed = new Date(NOW.getTime() + 3 * DAY + HOUR);
    expect(await aiChargeSweep(fixed)).toMatchObject({ charged: 1, failed: 0 });
    expect(await aiChargeSweep(new Date(fixed.getTime() + HOUR))).toMatchObject({ charged: 0 });

    expect(entriesFor(row.id)).toEqual([
      expect.objectContaining({ kind: 'USAGE', part: 0, amountMicros: -5_473_000n }),
    ]);
    // Dated when the call was made, three days before it was charged.
    expect(entriesFor(row.id)[0].occurredAt).toEqual(row.createdAt);
    expect(db().failed).toHaveLength(0);
  });

  it('takes a late charge past zero under a prepaid way: use already had is never refused', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 2 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - 2 * DAY));

    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 1 });

    expect(db().accounts.get(ORG)?.balanceMicros).toBe(-5_473_000n);
    expect(entriesFor(row.id)).toEqual([
      expect.objectContaining({
        amountMicros: -5_473_000n,
        lotId: null,
        occurredAt: row.createdAt,
      }),
    ]);
  });

  it('records a late charge under postpaid dated when the call was made, as the LATE rule reads it', async () => {
    state.charging = charging({ way: 'postpaid', unit: null });
    const row = costRow({ createdAt: new Date(NOW.getTime() - 40 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - 40 * DAY));

    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 1 });

    // A USAGE entry whose occurredAt is in a period already counted and whose
    // createdAt is now: the existing LATE rule (postpaid.ts) bills it in the
    // period it is written in. No balance moves.
    const [entry] = entriesFor(row.id);
    expect(entry).toMatchObject({ kind: 'USAGE', amountMicros: -43_237n, lotId: null });
    expect(entry.occurredAt).toEqual(row.createdAt);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(0n);
  });

  it('charges a recorded row once under racing sweeps: the part-0 unique entry holds', async () => {
    await grant(10n * M);
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - 2 * DAY));
    // Neither sweep sees the other's part 0 before it writes: the unique key decides.
    vi.spyOn(db().tx.billingLedgerEntry, 'findUnique').mockResolvedValue(null);

    const [a, b] = await Promise.all([aiChargeSweep(NOW), aiChargeSweep(NOW)]);

    expect(a.charged + b.charged).toBe(1);
    expect(a.settled + b.settled).toBe(1);
    expect(entriesFor(row.id)).toHaveLength(1);
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(10n * M - 5_473_000n);
    expect(db().failed).toHaveLength(0);
  });

  it(`retries what the new rows left of the batch, at least ${SWEEP_RETRY_BATCH}, longest since tried first`, async () => {
    await grant(10_000n * M);
    const waiting = Array.from({ length: SWEEP_RETRY_BATCH + 10 }, (_, i) =>
      costRow({ createdAt: new Date(NOW.getTime() - 5 * DAY + i) })
    );
    state.costRows.push(...waiting);
    for (const [i, row] of waiting.entries()) {
      // The last ten were tried longest ago: they come first.
      const at = i >= SWEEP_RETRY_BATCH ? NOW.getTime() - 3 * DAY + i : NOW.getTime() - DAY + i;
      await recordChargeFailure(row, 'P2034', new Date(at));
    }
    // A full batch of new rows: the retries get their floor, no more.
    watermarkAt(new Date(NOW.getTime() - 2 * HOUR));
    const fresh = Array.from({ length: SWEEP_BATCH }, (_, i) =>
      costRow({ createdAt: new Date(NOW.getTime() - HOUR + i) })
    );
    state.costRows.push(...fresh);

    const first = await aiChargeSweep(NOW);

    expect(first.charged).toBe(SWEEP_BATCH + SWEEP_RETRY_BATCH);
    expect(fresh.every((row) => entriesFor(row.id).length === 1)).toBe(true);
    expect(waiting.slice(SWEEP_RETRY_BATCH).every((row) => entriesFor(row.id).length === 1)).toBe(
      true
    );
    expect(db().failed).toHaveLength(10);
    // With no new rows, the rest are retried in one run.
    expect((await aiChargeSweep(new Date(NOW.getTime() + 60_000))).charged).toBe(10);
    expect(db().failed).toHaveLength(0);
  });

  it('retries more than the floor when the new rows leave room', async () => {
    await grant(10_000n * M);
    const waiting = Array.from({ length: SWEEP_RETRY_BATCH + 30 }, (_, i) =>
      costRow({ createdAt: new Date(NOW.getTime() - 5 * DAY + i) })
    );
    state.costRows.push(...waiting);
    for (const row of waiting)
      await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    await openAccount(NOW);

    expect((await aiChargeSweep(NOW)).charged).toBe(SWEEP_RETRY_BATCH + 30);
    expect(db().failed).toHaveLength(0);
  });

  it('keeps a record whose cost row was pruned, for staff to write off', async () => {
    const gone = costRow({ createdAt: new Date(NOW.getTime() - 100 * DAY) });
    await recordChargeFailure(gone, 'P2034', new Date(NOW.getTime() - DAY));

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });
    expect(db().failed).toEqual([
      expect.objectContaining({
        costLogId: gone.id,
        lastError: 'cost_row_missing',
        lastFailedAt: NOW,
      }),
    ]);
  });

  it('leaves the records alone while no price book is published', async () => {
    state.pricing = null;
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    state.costRows.push(costRow());

    expect(await aiChargeSweep(NOW)).toMatchObject({ waiting: true });
    expect(db().failed).toEqual([
      expect.objectContaining({ costLogId: row.id, lastError: 'P2034' }),
    ]);
  });

  it('deletes the record when the org was erased meanwhile: nothing is left to charge', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    await openAccount(NOW);
    db().orgs.delete(ORG);

    expect(await aiChargeSweep(NOW)).toMatchObject({ settled: 1 });
    expect(db().failed).toHaveLength(0);
  });

  it('does not retry while the org is exempt: the record waits for staff or the exemption’s end', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    state.charging = charging({ exempt: () => true });

    await aiChargeSweep(NOW);
    expect(db().failed).toHaveLength(1);
    expect(resolveOrgPricing).not.toHaveBeenCalled();

    state.charging = charging();
    expect(await aiChargeSweep(new Date(NOW.getTime() + DAY))).toMatchObject({ charged: 1 });
    expect(db().failed).toHaveLength(0);
  });

  it('logs and swallows a record that cannot be written', async () => {
    const row = costRow();
    vi.spyOn(db().tx.failedAiCharge, 'upsert').mockRejectedValueOnce(new Error('write failed'));

    await recordChargeFailure(row, 'P2034', NOW);

    expect(db().failed).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith('billing: a failed AI charge could not be recorded', {
      costLogId: row.id,
      orgId: ORG,
      error: 'write failed',
    });
  });

  it('updates the record another failure made first when two race to create it', async () => {
    const row = costRow();
    await recordChargeFailure(row, 'P2034', NOW);
    vi.spyOn(db().tx.failedAiCharge, 'upsert').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' })
    );
    const later = new Date(NOW.getTime() + 60_000);

    await recordChargeFailure(row, 'P1001', later);

    expect(db().failed).toEqual([
      expect.objectContaining({ firstFailedAt: NOW, lastFailedAt: later, lastError: 'P1001' }),
    ]);
  });

  it('records nothing for a row with no org', async () => {
    await recordChargeFailure(costRow({ orgId: null }), 'P2034', NOW);
    expect(db().failed).toHaveLength(0);
  });
});

describe('use from a period the org was exempt is never charged (t-1233: the floor is unchanged)', () => {
  it('charges none of a week’s exempt use older than the day’s look-back when the exemption ends', async () => {
    await openAccount(new Date(NOW.getTime() - 8 * DAY));
    state.charging = charging({ exempt: () => true });
    // Logged while exempt, so marked not chargeable (t-1235), as logCost marks them.
    const week = Array.from({ length: 7 }, (_, day) =>
      costRow({ chargeable: false, createdAt: new Date(NOW.getTime() - (8 - day) * DAY) })
    );
    state.costRows.push(...week);
    // While exempt the inline charge settles each with no entry and no record.
    for (const row of week) expect(await chargeCostRowQuietly(row)).toBe('not_charged');
    expect(db().failed).toHaveLength(0);

    state.charging = charging();
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 0, failed: 0 });

    expect(db().entries.filter((e) => e.kind === 'USAGE')).toHaveLength(0);
  });
});

describe('chargeableAtCall: decided when the call is made (t-1235)', () => {
  it('is true only when a way to charge is chosen and the org is not exempt', () => {
    expect(chargeableAtCall(ORG)).toBe(true);
    state.charging = null;
    expect(chargeableAtCall(ORG)).toBe(false);
    state.charging = charging({ exempt: ({ orgId }) => orgId === ORG });
    expect(chargeableAtCall(ORG)).toBe(false);
    expect(chargeableAtCall('org_other')).toBe(true);
    expect(chargeableAtCall(null)).toBe(false);
  });

  it('charges the org when the app’s exempt() throws, as everywhere else', () => {
    state.charging = charging({
      exempt: () => {
        throw new Error('boom');
      },
    });
    expect(chargeableAtCall(ORG)).toBe(true);
  });
});

describe('use made while exempt, or before charging was on, is never charged (t-1235)', () => {
  /** A cost row as logCost writes it now: marked by chargeableAtCall at the call. */
  function logged(createdAt: Date, over: Partial<AiCostLog> = {}): AiCostLog {
    const row = costRow({ createdAt, chargeable: chargeableAtCall(ORG), ...over });
    state.costRows.push(row);
    return row;
  }
  const at = (ms: number) => new Date(NOW.getTime() - ms);
  const usage = () => db().entries.filter((e) => e.kind === 'USAGE');

  it('charges none of a week’s exempt use when it ends, the last minute included, and charges the first call after', async () => {
    await grant(1_000n * M);
    watermarkAt(at(8 * DAY));
    state.charging = charging({ exempt: () => true });
    // A call every hour of the week, up to the minute before the exemption ends.
    const exemptRows: AiCostLog[] = [];
    for (let ms = 7 * DAY; ms >= 2 * 60_000; ms -= HOUR) exemptRows.push(logged(at(ms)));
    const lastMinute = logged(at(2 * 60_000));
    // One whose inline charge never ran (the process died after the row).
    const crashed = logged(at(3 * 60_000));
    for (const row of exemptRows) expect(await chargeCostRowQuietly(row)).toBe('not_charged');
    expect(await chargeCostRowQuietly(lastMinute)).toBe('not_charged');
    // While exempt the sweep visits nothing.
    expect(await aiChargeSweep(NOW)).toEqual({ charged: 0, failed: 0, settled: 0, waiting: false });

    // The exemption ends, a minute before NOW.
    state.charging = charging();
    const first = logged(at(90_000));
    // The exempt rows are not even selected: none is settled, none priced.
    expect(await aiChargeSweep(NOW)).toEqual({ charged: 1, failed: 0, settled: 0, waiting: false });
    expect(usage().map((e) => e.costLogId)).toEqual([first.id]);
    expect(entriesFor(lastMinute.id)).toHaveLength(0);
    expect(entriesFor(crashed.id)).toHaveLength(0);
    // Nothing else charges them either: not the inline charge, not a later run.
    expect(await chargeCostRow(lastMinute)).toBe('not_charged');
    expect(await chargeCostRow(crashed)).toBe('not_charged');
    expect(await aiChargeSweep(new Date(NOW.getTime() + DAY))).toMatchObject({ charged: 0 });
    expect(usage()).toHaveLength(1);
  });

  it('charges nothing made before the app chose a way to charge, the hour before included', async () => {
    state.charging = null;
    const before = [logged(at(59 * 60_000)), logged(at(30 * 60_000)), logged(at(2 * 60_000))];
    expect(await chargeCostRowQuietly(before[2])).toBe('off');

    // Charging is turned on: the sweep's first visit opens the account an hour back.
    state.charging = charging();
    expect(db().accounts.get(ORG)).toBeUndefined();
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 0, failed: 0 });
    expect(db().accounts.get(ORG)?.chargedThrough.getTime()).toBeLessThanOrEqual(NOW.getTime());
    for (const row of before) expect(await chargeCostRow(row)).toBe('not_charged');
    expect(usage()).toHaveLength(0);

    const after = logged(at(90_000));
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 1 });
    expect(usage().map((e) => e.costLogId)).toEqual([after.id]);
  });

  it('charges a call made while charged once, when the org is exempt for most of a day in between', async () => {
    await grant(1_000n * M);
    // The watermark well behind, so the sweep reaches the row when it returns.
    watermarkAt(at(2 * DAY));
    const row = logged(at(23 * HOUR));
    expect(await chargeCostRowQuietly(row)).toBe('charged');
    state.charging = charging({ exempt: () => true });
    expect(await aiChargeSweep(at(10 * 60_000))).toMatchObject({ charged: 0 });
    state.charging = charging();
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 0 });
    expect(entriesFor(row.id)).toHaveLength(1);
    expect(usage()).toHaveLength(1);
  });

  it('keeps a call made while charged owed when the org is exempt now, in either direction', async () => {
    await grant(1_000n * M);
    const owed = logged(at(5 * 60_000));
    state.charging = charging({ exempt: () => true });
    // Not forgiven by the exemption that began after it.
    expect(await chargeCostRow(owed)).toBe('charged');
    expect(entriesFor(owed.id)).toHaveLength(1);
  });

  it('keeps a failed charge from before an exemption waiting through it, and charges it once after', async () => {
    await grant(1_000n * M);
    watermarkAt(at(2 * DAY));
    const row = logged(at(DAY + 10 * 60_000));
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('down'));
    expect(await chargeCostRowQuietly(row)).toBe('failed');
    state.charging = charging({ exempt: () => true });
    expect(await aiChargeSweep(at(10 * 60_000))).toMatchObject({ charged: 0, failed: 0 });
    expect(db().failed).toHaveLength(1);
    state.charging = charging();
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 1 });
    expect(db().failed).toHaveLength(0);
    expect(entriesFor(row.id)).toHaveLength(1);
  });

  it('retries a recorded failure on a row written without the mark (an older process mid-deploy), and charges it once', async () => {
    await grant(1_000n * M);
    // Written by code from before the mark, so false; its charge was tried and failed.
    const row = costRow({ chargeable: false, createdAt: at(10 * 60_000) });
    state.costRows.push(row);
    expect(await recordChargeFailure(row, 'P2034', at(9 * 60_000))).toBe(true);

    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 1 });

    expect(entriesFor(row.id)).toHaveLength(1);
    expect(db().failed).toHaveLength(0);
  });

  it('sweeps a call made while charged whose inline charge never ran, as before', async () => {
    await grant(1_000n * M);
    watermarkAt(at(HOUR));
    const crashed = logged(at(5 * 60_000));
    expect(crashed.chargeable).toBe(true);
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 1 });
    expect(entriesFor(crashed.id)).toHaveLength(1);
  });
});

describe('failureCodeOf (t-1233)', () => {
  it('keeps a Prisma error’s code, else the error’s name, never its message', () => {
    expect(
      failureCodeOf(
        new Prisma.PrismaClientKnownRequestError('deadlock on order 42', {
          code: 'P2034',
          clientVersion: 'test',
        })
      )
    ).toBe('P2034');
    expect(failureCodeOf(new TypeError('cannot read x of y'))).toBe('TypeError');
    const nameless = new Error('m');
    nameless.name = '';
    expect(failureCodeOf(nameless)).toBe('unknown');
    expect(failureCodeOf('a string')).toBe('unknown');
    const long = new Error('m');
    long.name = 'X'.repeat(100);
    expect(failureCodeOf(long)).toHaveLength(64);
  });
});

describe('failingChargeSweeps: charges waiting the app’s level (t-1233)', () => {
  const at = (ms: number) => new Date(NOW.getTime() - ms);

  async function waitSince(orgId: string, since: Date): Promise<void> {
    await recordChargeFailure(costRow({ orgId }), 'P2034', since);
  }

  it('lists an org with a charge waiting an hour or more, by id and name only, longest first', async () => {
    await waitSince('org_b', at(HOUR));
    await waitSince('org_a', at(3 * HOUR));
    await waitSince('org_c', at(HOUR - 1));

    expect(await failingChargeSweeps(NOW)).toEqual([
      { orgId: 'org_a', orgName: 'Name of org_a' },
      { orgId: 'org_b', orgName: 'Name of org_b' },
    ]);
  });

  it('reports a lone failing row among charging ones at an hour, and keeps reporting it', async () => {
    await grant(1_000n * M);
    watermarkAt(new Date(NOW.getTime() - HOUR));
    const lone = costRow({ createdAt: new Date(NOW.getTime() - 2 * 60_000 - 1) });
    state.costRows.push(lone);
    // Only the lone row fails: pricing is asked as of each row's own time.
    vi.mocked(resolveOrgPricing).mockImplementation((_orgId, when) =>
      when.getTime() === lone.createdAt.getTime()
        ? Promise.reject(new Error('bad row'))
        : Promise.resolve(state.pricing)
    );

    // Every ten minutes for thirty hours, a new row charges and the lone one fails.
    const listedAt: Record<string, boolean> = {};
    for (let t = 0; t <= 30 * HOUR; t += 10 * 60_000) {
      const tick = new Date(NOW.getTime() + t);
      state.costRows.push(costRow({ createdAt: new Date(tick.getTime() - 2 * 60_000) }));
      expect((await aiChargeSweep(tick)).charged).toBe(1);
      listedAt[t] = (await failingChargeSweeps(tick)).some((org) => org.orgId === ORG);
    }

    expect(listedAt[50 * 60_000]).toBe(false);
    expect(listedAt[HOUR]).toBe(true);
    expect(listedAt[25 * HOUR]).toBe(true);
    expect(listedAt[30 * HOUR]).toBe(true);
    expect(entriesFor(lone.id)).toHaveLength(0);

    // Fixed: charged, and no longer reported.
    vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.resolve(state.pricing));
    const fixed = new Date(NOW.getTime() + 31 * HOUR);
    await aiChargeSweep(fixed);
    expect(entriesFor(lone.id)).toHaveLength(1);
    expect(await failingChargeSweeps(fixed)).toEqual([]);
  });

  it('uses the app’s level both ways: three hours, and fifteen minutes', async () => {
    await waitSince('org_a', at(2 * HOUR));
    state.charging = charging({ waitingChargeAlertMinutes: 180 });
    expect(await failingChargeSweeps(NOW)).toEqual([]);
    expect(await failingChargeSweeps(new Date(NOW.getTime() + HOUR))).toHaveLength(1);

    state.charging = charging({ waitingChargeAlertMinutes: 15 });
    await waitSince('org_b', at(20 * 60_000));
    expect((await failingChargeSweeps(NOW)).map((org) => org.orgId)).toEqual(['org_a', 'org_b']);
  });

  it('lists a waiting charge whatever the org’s status or exemption: only a person ends its wait', async () => {
    await waitSince('org_a', at(2 * HOUR));
    state.charging = charging({ exempt: ({ orgId }) => orgId === 'org_a' });
    expect(await failingChargeSweeps(NOW)).toEqual([{ orgId: 'org_a', orgName: 'Name of org_a' }]);
  });

  it('also lists an active, charged org whose runs have failed as a whole for the level', async () => {
    const findMany = vi.fn(async () => [
      { orgId: 'org_run', chargeSweepFailingSince: at(2 * HOUR) },
      { orgId: 'org_exempt', chargeSweepFailingSince: at(5 * HOUR) },
    ]);
    Object.assign(db().client.orgBillingAccount, { findMany });
    await waitSince('org_a', at(HOUR));
    await waitSince('org_run', at(HOUR));
    state.charging = charging({ exempt: ({ orgId }) => orgId === 'org_exempt' });

    expect(await failingChargeSweeps(NOW)).toEqual([
      { orgId: 'org_run', orgName: 'Name of org_run' },
      { orgId: 'org_a', orgName: 'Name of org_a' },
    ]);
    // A suspended org is never visited by the job, so its run record would never clear.
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { chargeSweepFailingSince: { lte: at(HOUR) }, org: { status: 'ACTIVE' } },
      })
    );
  });

  it('answers nothing at rest, and drops an org gone before its name was read', async () => {
    await waitSince('org_a', at(2 * HOUR));
    Object.assign(db().client.org, { findMany: async () => [] });
    expect(await failingChargeSweeps(NOW)).toEqual([]);
    state.charging = null;
    expect(await failingChargeSweeps(NOW)).toEqual([]);
  });

  it('reads across orgs at multi, and lists at most 100', async () => {
    state.multi = true;
    state.systemReads = 0;
    for (let i = 0; i < 101; i++) await waitSince(`org_${i}`, at(HOUR + i));

    const listed = await failingChargeSweeps(NOW);

    expect(listed).toHaveLength(100);
    expect(listed[0].orgId).toBe('org_100');
    expect(state.systemReads).toBe(1);
  });
});

describe('review round 1 (t-1233)', () => {
  it('marks the run failing when a row failed and its record could not be written', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    state.costRows.push(row);
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(db().tx.failedAiCharge, 'upsert').mockRejectedValueOnce(new Error('write failed'));

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });

    expect(db().failed).toHaveLength(0);
    expect(db().accounts.get(ORG)?.chargeSweepFailingSince).toEqual(NOW);
  });

  it('moves a retried record that could not be priced to the back of the queue', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    await openAccount(NOW);
    state.pricing = null;

    await aiChargeSweep(NOW);

    // To the back of the queue; the error that made it wait is kept.
    expect(db().failed).toEqual([
      expect.objectContaining({ lastError: 'P2034', lastFailedAt: NOW }),
    ]);
  });

  it('does not bring back a record staff wrote off while its retry was failing', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    await openAccount(NOW);
    vi.mocked(resolveOrgPricing).mockImplementationOnce(() => {
      // Staff write it off meanwhile: the record is deleted.
      db().failed.splice(0, db().failed.length);
      return Promise.reject(new Error('db down'));
    });

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });

    expect(db().failed).toHaveLength(0);
  });
});

describe('review round 2 (t-1233)', () => {
  it('does not mark the run failing when only a retried record’s update fails: the record is still there', async () => {
    const row = costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) });
    state.costRows.push(row);
    await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    await openAccount(NOW);
    vi.mocked(resolveOrgPricing).mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(db().tx.failedAiCharge, 'updateMany').mockRejectedValueOnce(new Error('lock timeout'));

    expect(await aiChargeSweep(NOW)).toMatchObject({ failed: 1 });

    expect(db().failed).toHaveLength(1);
    expect(db().accounts.get(ORG)?.chargeSweepFailingSince).toBeNull();
  });
});

describe('review round 3 (t-1233)', () => {
  it('goes on to the next record when a record’s delete fails after its charge, and the run is not failing', async () => {
    await grant(100n * M);
    const rows = [
      costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY) }),
      costRow({ createdAt: new Date(NOW.getTime() - 3 * DAY + 1) }),
    ];
    state.costRows.push(...rows);
    for (const row of rows) await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - DAY));
    await openAccount(NOW);
    vi.spyOn(db().tx.failedAiCharge, 'deleteMany').mockRejectedValueOnce(new Error('reset'));

    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 2 });

    expect(rows.every((row) => entriesFor(row.id).length === 1)).toBe(true);
    expect(db().accounts.get(ORG)?.chargeSweepFailingSince).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      'billing: a waiting AI charge’s record could not be updated',
      expect.objectContaining({ error: 'reset' })
    );
    // The record left behind is found charged next run and removed.
    expect(db().failed).toHaveLength(1);
    expect(await aiChargeSweep(new Date(NOW.getTime() + 60_000))).toMatchObject({ settled: 1 });
    expect(db().failed).toHaveLength(0);
  });
});
