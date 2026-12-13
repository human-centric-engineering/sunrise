/**
 * AI use whose chargeability is not known (§144 t-1240,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`): written so by
 * a process whose billing init failed, then decided once by a healthy
 * process's `aiChargeSettle` job by the app's exempt rule then, and charged
 * whatever its age. Real pricing (`priceAiCall`) and real ledger arithmetic,
 * over an in-memory database; the real lock and index are `smoke:credits`'s.
 *
 * @see lib/billing/balance/settle-unknown.ts
 * @see lib/billing/balance/charge.ts (`settleUnknownCostRow`, `chargeableAtCall`)
 */

import { Prisma, type AiCostLog } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiCharging } from '@/lib/billing/ai-charging';
import type { OrgPricing } from '@/lib/billing/price-book';
import { emptyPriceBookContent } from '@/lib/validations/price-book';
import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const state = vi.hoisted(() => ({
  db: null as FakeLedgerDb | null,
  charging: null as AiCharging | null,
  initFailed: false,
  chargingThrows: false,
  pricing: null as OrgPricing | null,
  costRows: [] as AiCostLog[],
  /** Runs inside the settle transaction, before its decision (a racing writer). */
  beforeDecide: null as (() => void) | null,
}));

vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return state.db?.client;
  },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
  runAsSystem: (_reason: string, fn: () => Promise<unknown>) => fn(),
  isMultiTenant: () => false,
  orgIdForCall: () => null,
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => {
    if (state.chargingThrows) throw new Error('charging unreadable');
    return state.charging;
  },
  billingPlansFailed: () => state.initFailed,
  pricingRuleOf: () => undefined,
}));
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  resolveOrgPricing: vi.fn(() => Promise.resolve(state.pricing)),
}));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { chargeableAtCall, settleUnknownCostRow } from '@/lib/billing/balance/charge';
import { withAccountLock } from '@/lib/billing/balance/ledger';
import { SETTLE_BATCH, settleUnknownCharges } from '@/lib/billing/balance/settle-unknown';
import { resolveOrgPricing } from '@/lib/billing/price-book';
import { AiPricingError } from '@/lib/billing/pricing-rules';
import { logger } from '@/lib/logging';

const CHARGED = 'org_charged';
const EXEMPT = 'org_exempt';
const NOW = new Date('2026-12-13T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
/** When the charged org's account was opened: charging was on from then. */
const ACCOUNT_OPENED = new Date('2026-11-01T00:00:00Z');
/** cost plus 30%, a credit a US cent: $0.0421 → 5.473 credits. */
const PRICE_MICROS = 5_473_000n;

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
    exempt: ({ orgId }) => orgId === EXEMPT,
    ...over,
  };
}

function pricing(): OrgPricing {
  return {
    version: {
      id: 'pbv_1',
      number: 1,
      effectiveFrom: new Date('2026-11-01T00:00:00Z'),
      content: {
        ...emptyPriceBookContent(),
        microsPerUsd: { unit: 100_000_000n },
        tiers: [{ key: 'standard', label: 'Standard', markupBps: 3_000 }],
        defaultTier: 'standard',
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
/** A cost row as a process whose billing init failed writes it: not known. */
function unknownRow(over: Partial<AiCostLog> = {}): AiCostLog {
  rowSeq += 1;
  const row: AiCostLog = {
    id: `cost_${String(rowSeq).padStart(4, '0')}`,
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
    chargeable: null,
    operation: 'chat',
    metadata: null,
    traceId: null,
    spanId: null,
    userId: null,
    orgId: CHARGED,
    createdAt: new Date(NOW.getTime() - 30 * 60 * 1000 - rowSeq),
    ...over,
  };
  state.costRows.push(row);
  return row;
}

function db(): FakeLedgerDb {
  if (!state.db) throw new Error('no fake db');
  return state.db;
}

function entriesFor(costLogId: string) {
  return db().entries.filter((e) => e.costLogId === costLogId);
}

function rowById(id: string): AiCostLog {
  const row = state.costRows.find((r) => r.id === id);
  if (!row) throw new Error(`no row ${id}`);
  return row;
}

interface CostWhere {
  id?: string | { in: string[] };
  orgId?: string | { not: null };
  chargeable?: null;
}

function matchesCost(row: AiCostLog, where: CostWhere): boolean {
  if (typeof where.id === 'string' && row.id !== where.id) return false;
  if (typeof where.id === 'object' && !where.id.in.includes(row.id)) return false;
  if (typeof where.orgId === 'string' && row.orgId !== where.orgId) return false;
  if (typeof where.orgId === 'object' && row.orgId === null) return false;
  if ('chargeable' in where && row.chargeable !== null) return false;
  return true;
}

const findMany = vi.fn(
  async ({ where, take }: { where: CostWhere; orderBy: unknown; take: number }) =>
    state.costRows
      .filter((row) => matchesCost(row, where))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, take)
      .map((row) => ({ ...row }))
);

const updateMany = vi.fn(
  async ({ where, data }: { where: CostWhere; data: { chargeable: boolean } }) => {
    let count = 0;
    for (const row of state.costRows) {
      if (matchesCost(row, where)) {
        row.chargeable = data.chargeable;
        count += 1;
      }
    }
    return { count };
  }
);

beforeEach(() => {
  state.db = createFakeLedgerDb({ orgs: [CHARGED, EXEMPT] });
  state.charging = charging();
  state.initFailed = false;
  state.chargingThrows = false;
  state.pricing = pricing();
  state.costRows = [];
  state.beforeDecide = null;
  findMany.mockClear();
  updateMany.mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(resolveOrgPricing).mockReset();
  vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.resolve(state.pricing));
  const inTx = {
    updateMany: async (args: { where: CostWhere; data: { chargeable: boolean } }) => {
      state.beforeDecide?.();
      return updateMany(args);
    },
  };
  Object.assign(state.db.client, { aiCostLog: { findMany, updateMany } });
  // When the install's first account opened: the job's one extra read.
  Object.assign(state.db.client.orgBillingAccount, {
    aggregate: vi.fn(async () => {
      const opened = [...db().accounts.values()]
        .map((account) => account.createdAt)
        .filter((at): at is Date => at !== undefined)
        .sort((a, b) => a.getTime() - b.getTime());
      return { _min: { createdAt: opened[0] ?? null } };
    }),
  });
  Object.assign(state.db.tx, { aiCostLog: inTx });
});

/** The charged org's account, opened while the app charged, before any row here. */
beforeEach(async () => {
  await withAccountLock(CHARGED, () => Promise.resolve(null), ACCOUNT_OPENED);
});

describe('chargeableAtCall: not known while billing setup is broken (t-1240)', () => {
  it('answers null, not known, in a process whose billing init failed', () => {
    state.initFailed = true;
    // The rolled-back setup reads as no charging; the answer must not be false.
    state.charging = null;
    expect(chargeableAtCall(CHARGED)).toBeNull();
    expect(chargeableAtCall(EXEMPT)).toBeNull();
  });

  it('answers null when reading the app’s charging throws, and logs it', () => {
    state.chargingThrows = true;
    expect(chargeableAtCall(CHARGED)).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('decided later'),
      expect.objectContaining({ orgId: CHARGED, error: 'charging unreadable' })
    );
  });

  it('answers false, as before, for an app that does not charge for AI use', () => {
    state.charging = null;
    expect(chargeableAtCall(CHARGED)).toBe(false);
  });

  it('answers false for a call with no org, broken setup or not: it is never charged', () => {
    state.initFailed = true;
    expect(chargeableAtCall(null)).toBe(false);
  });
});

describe('settleUnknownCharges: the healthy process decides by the app’s rule then', () => {
  it('charges a charged org’s not-known rows at their price, dated when the call was made', async () => {
    const row = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result).toEqual({ exempt: 0, charged: 1, settled: 0, failed: 0, waiting: false });
    expect(rowById(row.id).chargeable).toBe(true);
    const entries = entriesFor(row.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'USAGE',
      part: 0,
      amountMicros: -PRICE_MICROS,
      occurredAt: row.createdAt,
      priceBookVersionId: 'pbv_1',
    });
  });

  it('decides an exempt org’s rows not chargeable, with no entry, no pricing and no account', async () => {
    const a = unknownRow({ orgId: EXEMPT });
    const b = unknownRow({ orgId: EXEMPT });
    const result = await settleUnknownCharges(NOW);
    expect(result).toEqual({ exempt: 2, charged: 0, settled: 0, failed: 0, waiting: false });
    expect(rowById(a.id).chargeable).toBe(false);
    expect(rowById(b.id).chargeable).toBe(false);
    expect(db().entries).toHaveLength(0);
    expect(resolveOrgPricing).not.toHaveBeenCalled();
    expect(db().accounts.has(EXEMPT)).toBe(false);
  });

  it('settles both kinds in one run, each org by its own answer', async () => {
    const exempt = unknownRow({ orgId: EXEMPT });
    const charged = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ exempt: 1, charged: 1 });
    expect(rowById(exempt.id).chargeable).toBe(false);
    expect(entriesFor(exempt.id)).toHaveLength(0);
    expect(entriesFor(charged.id)).toHaveLength(1);
  });

  it('charges a row older than the sweep’s day: the fault may last a weekend', async () => {
    const old = unknownRow({ createdAt: new Date(NOW.getTime() - 3 * DAY_MS) });
    const result = await settleUnknownCharges(NOW);
    expect(result.charged).toBe(1);
    expect(entriesFor(old.id)).toEqual([
      expect.objectContaining({ amountMicros: -PRICE_MICROS, occurredAt: old.createdAt }),
    ]);
  });

  it('settles a row once when two runs race: one entry, and the second decides nothing', async () => {
    const row = unknownRow();
    const [first, second] = await Promise.all([
      settleUnknownCharges(NOW),
      settleUnknownCharges(NOW),
    ]);
    expect(entriesFor(row.id)).toHaveLength(1);
    expect(first.charged + second.charged).toBe(1);
    expect(rowById(row.id).chargeable).toBe(true);
    // And a later run finds nothing left to decide.
    expect(await settleUnknownCharges(NOW)).toEqual({
      exempt: 0,
      charged: 0,
      settled: 0,
      failed: 0,
      waiting: false,
    });
  });

  it('charges nothing for a row another process decided between the read and the lock', async () => {
    const row = unknownRow();
    state.beforeDecide = () => {
      rowById(row.id).chargeable = false;
    };
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ charged: 0, settled: 1 });
    expect(entriesFor(row.id)).toHaveLength(0);
    expect(rowById(row.id).chargeable).toBe(false);
  });

  it('never charges use from before the install first charged: no account was open then (review rounds 1, 2)', async () => {
    // A fault in a deploy that did not charge for AI; a later deploy turned it on.
    const before = unknownRow({ createdAt: new Date(ACCOUNT_OPENED.getTime() - DAY_MS) });
    const after = unknownRow({ createdAt: new Date(ACCOUNT_OPENED.getTime() + DAY_MS) });
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ charged: 1, settled: 1 });
    expect(rowById(before.id).chargeable).toBe(false);
    expect(entriesFor(before.id)).toHaveLength(0);
    expect(rowById(after.id).chargeable).toBe(true);
    expect(entriesFor(after.id)).toHaveLength(1);
  });

  it('charges a new org with no account of its own, when the install already charged (review round 2)', async () => {
    // Created while every process was broken: no sweep opened its account.
    db().orgs.add('org_new');
    const row = unknownRow({ orgId: 'org_new' });
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ charged: 1 });
    expect(rowById(row.id).chargeable).toBe(true);
    expect(entriesFor(row.id)).toHaveLength(1);
  });

  it('charges nothing, deciding every row not chargeable, when no account was ever opened', async () => {
    db().accounts.clear();
    const row = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ charged: 0, settled: 1 });
    expect(rowById(row.id).chargeable).toBe(false);
    expect(resolveOrgPricing).not.toHaveBeenCalled();
  });

  it('decides a failed charge from before the install charged not chargeable, recording nothing (review round 2)', async () => {
    vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.reject(new TypeError('bug')));
    // Pricing is skipped for it, so make the lock fail instead.
    state.beforeDecide = () => {
      throw new Error('db down');
    };
    const row = unknownRow({ createdAt: new Date(ACCOUNT_OPENED.getTime() - DAY_MS) });
    const result = await settleUnknownCharges(NOW);
    expect(result.failed).toBe(1);
    expect(db().failed).toHaveLength(0);
    expect(rowById(row.id).chargeable).toBe(false);
  });

  it('goes on to the next org when one exempt org’s update fails (review round 3)', async () => {
    // The exempt org's row is the older, so it is decided first.
    const exempt = unknownRow({ orgId: EXEMPT, createdAt: new Date(NOW.getTime() - 2 * DAY_MS) });
    const charged = unknownRow();
    updateMany.mockRejectedValueOnce(new Error('lock timeout'));
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ exempt: 0, failed: 1, charged: 1 });
    expect(rowById(exempt.id).chargeable).toBeNull();
    expect(entriesFor(charged.id)).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('exempt org'),
      expect.objectContaining({ orgId: EXEMPT, error: 'lock timeout' })
    );
  });

  it('counts a row whose org is gone as nothing decided (review round 2)', async () => {
    const row = unknownRow({ orgId: 'org_gone' });
    const result = await settleUnknownCharges(NOW);
    expect(result).toEqual({ exempt: 0, charged: 0, settled: 0, failed: 0, waiting: false });
    expect(rowById(row.id).chargeable).toBeNull();
  });

  it('charges the org when the app’s exempt() throws, as everywhere else', async () => {
    state.charging = charging({
      exempt: () => {
        throw new Error('boom');
      },
    });
    const row = unknownRow({ orgId: EXEMPT });
    const result = await settleUnknownCharges(NOW);
    expect(result.charged).toBe(1);
    expect(rowById(row.id).chargeable).toBe(true);
    expect(entriesFor(row.id)).toHaveLength(1);
  });

  it('leaves the rows not known, with no query, when the healthy app does not charge for AI use', async () => {
    state.charging = null;
    const row = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result).toEqual({ exempt: 0, charged: 0, settled: 0, failed: 0, waiting: false });
    expect(findMany).not.toHaveBeenCalled();
    expect(rowById(row.id).chargeable).toBeNull();
  });

  it('does nothing in a process whose own init failed: nothing can be decided there', async () => {
    state.initFailed = true;
    state.charging = null;
    unknownRow();
    await settleUnknownCharges(NOW);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('reads the oldest not-known rows that have an org, a batch at most, through one query', async () => {
    unknownRow({ orgId: null });
    const result = await settleUnknownCharges(NOW);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { chargeable: null, orgId: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: SETTLE_BATCH,
    });
    // A detached row is never charged, and not decided.
    expect(result).toEqual({ exempt: 0, charged: 0, settled: 0, failed: 0, waiting: false });
  });

  it('decides at most a batch a tick, oldest first; the rest wait for the next', async () => {
    const rows = Array.from({ length: SETTLE_BATCH + 2 }, (_, i) =>
      unknownRow({ orgId: EXEMPT, createdAt: new Date(NOW.getTime() - DAY_MS + i) })
    );
    const first = await settleUnknownCharges(NOW);
    expect(first.exempt).toBe(SETTLE_BATCH);
    expect(rows.slice(-2).every((row) => rowById(row.id).chargeable === null)).toBe(true);
    expect(rows[0].chargeable).toBe(false);
    const second = await settleUnknownCharges(NOW);
    expect(second.exempt).toBe(2);
  });

  it.each([
    ['a local call', { isLocal: true }],
    ['a call on the org’s own key, with no own-key fee', { ownKey: true }],
  ])('decides %s chargeable and charges it nothing, as such a row always is', async (_l, over) => {
    const row = unknownRow(over);
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ charged: 0, settled: 1 });
    expect(rowById(row.id).chargeable).toBe(true);
    expect(entriesFor(row.id)).toHaveLength(0);
    expect(resolveOrgPricing).not.toHaveBeenCalled();
  });

  it('leaves the rows not known while no price book is published, and stops the run', async () => {
    vi.mocked(resolveOrgPricing).mockImplementation(() =>
      Promise.reject(new AiPricingError('no_price_book', 'none published'))
    );
    const a = unknownRow();
    const b = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result).toEqual({ exempt: 0, charged: 0, settled: 0, failed: 0, waiting: true });
    expect(rowById(a.id).chargeable).toBeNull();
    expect(rowById(b.id).chargeable).toBeNull();
    expect(resolveOrgPricing).toHaveBeenCalledTimes(1);
  });

  it('leaves a row not known when pricing answers charging off, counting nothing', async () => {
    vi.mocked(resolveOrgPricing).mockImplementation(() =>
      Promise.reject(new AiPricingError('ai_charging_off', 'charging is off'))
    );
    const row = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result).toEqual({ exempt: 0, charged: 0, settled: 0, failed: 0, waiting: false });
    expect(rowById(row.id).chargeable).toBeNull();
  });

  it('records a failed charge as waiting for the sweep, and marks the row chargeable so it is not decided again', async () => {
    vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.reject(new TypeError('bug')));
    const row = unknownRow({ createdAt: new Date(NOW.getTime() - 2 * DAY_MS) });
    const result = await settleUnknownCharges(NOW);
    expect(result).toMatchObject({ failed: 1, charged: 0 });
    expect(db().failed).toEqual([
      expect.objectContaining({
        costLogId: row.id,
        orgId: CHARGED,
        lastError: 'TypeError',
        occurredAt: row.createdAt,
      }),
    ]);
    expect(rowById(row.id).chargeable).toBe(true);
    expect(await settleUnknownCharges(NOW)).toMatchObject({ failed: 0, charged: 0 });
  });

  it('leaves the row not known when the failure cannot be recorded either, to decide it again', async () => {
    vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.reject(new TypeError('bug')));
    db().client.failedAiCharge.upsert = () => Promise.reject(new Error('db down'));
    const row = unknownRow();
    const result = await settleUnknownCharges(NOW);
    expect(result.failed).toBe(1);
    expect(rowById(row.id).chargeable).toBeNull();
  });

  it('logs and goes on when the mark after a recorded failure fails: the next tick comes back to it', async () => {
    vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.reject(new TypeError('bug')));
    const row = unknownRow();
    updateMany.mockRejectedValueOnce(new Error('mark failed'));
    const result = await settleUnknownCharges(NOW);
    expect(result.failed).toBe(1);
    expect(db().failed).toHaveLength(1);
    expect(rowById(row.id).chargeable).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('decided again next tick'),
      expect.objectContaining({ costLogId: row.id, error: 'mark failed' })
    );
  });
});

describe('settleUnknownCostRow', () => {
  it('does nothing while the app does not charge', async () => {
    state.charging = null;
    expect(await settleUnknownCostRow(unknownRow(), ACCOUNT_OPENED)).toBe('off');
  });

  it('does nothing for a row with no org', async () => {
    expect(await settleUnknownCostRow(unknownRow({ orgId: null }), ACCOUNT_OPENED)).toBe('no_org');
  });

  it('answers already charged, and writes no second entry, when part 0 exists', async () => {
    const row = unknownRow();
    expect(await settleUnknownCostRow(row, ACCOUNT_OPENED)).toBe('charged');
    rowById(row.id).chargeable = null;
    expect(await settleUnknownCostRow(row, ACCOUNT_OPENED)).toBe('already_charged');
    expect(entriesFor(row.id)).toHaveLength(1);
    expect(rowById(row.id).chargeable).toBe(true);
  });

  it('answers already charged when the unique key refuses a racing second entry', async () => {
    const row = unknownRow();
    state.beforeDecide = () => {
      throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
    };
    expect(await settleUnknownCostRow(row, ACCOUNT_OPENED)).toBe('already_charged');
  });

  it('answers no org when the org is gone by the time the account is opened', async () => {
    const row = unknownRow({ orgId: 'org_gone' });
    expect(await settleUnknownCostRow(row, ACCOUNT_OPENED)).toBe('no_org');
    expect(entriesFor(row.id)).toHaveLength(0);
  });

  it('throws any other failure, leaving the row as it was', async () => {
    const row = unknownRow();
    state.beforeDecide = () => {
      throw new Error('db down');
    };
    await expect(settleUnknownCostRow(row, ACCOUNT_OPENED)).rejects.toThrow('db down');
    expect(rowById(row.id).chargeable).toBeNull();
  });
});
