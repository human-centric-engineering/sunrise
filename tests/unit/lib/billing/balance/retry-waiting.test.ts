/**
 * Staff trying a waiting AI charge again, now (§144 t-1237,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`):
 * `retryWaitingCharges` in `lib/billing/balance/staff.ts`, over the real
 * ledger, the real charge path and an in-memory database.
 *
 * @see lib/billing/balance/staff.ts
 */

import type { AiCostLog } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AiCharging } from '@/lib/billing/ai-charging';
import type { OrgPricing } from '@/lib/billing/price-book';
import { emptyPriceBookContent } from '@/lib/validations/price-book';
import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const state = vi.hoisted(() => ({
  db: null as FakeLedgerDb | null,
  charging: null as AiCharging | null,
  costRows: [] as AiCostLog[],
  status: 'ACTIVE',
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
  orgIdForCall: () => ORG,
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => state.charging,
  pricingRuleOf: () => undefined,
}));
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  resolveOrgPricing: vi.fn(() => Promise.resolve(PRICING)),
}));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  aiChargeSweep,
  chargeCostRow,
  chargeableAtCall,
  recordChargeFailure,
} from '@/lib/billing/balance/charge';
import { BalanceError } from '@/lib/billing/balance/debit';
import { withAccountLock } from '@/lib/billing/balance/ledger';
import {
  COST_ROW_MISSING,
  MAX_RETRY,
  retryWaitingCharges,
  writeOffWaitingCharges,
} from '@/lib/billing/balance/staff';
import { resolveOrgPricing } from '@/lib/billing/price-book';
import { logger } from '@/lib/logging';

const ORG = 'org_retry';
const NOW = new Date('2026-12-07T12:00:00Z');
const DAY = 24 * 60 * 60_000;
/** $0.03 at 30% markup, at 100 credits a dollar: 3.9 credits. */
const CHARGE = 3_900_000n;

const PRICING: OrgPricing = {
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

let seq = 0;
function costRow(over: Partial<AiCostLog> = {}): AiCostLog {
  seq += 1;
  return {
    id: `cost_${seq}`,
    agentId: null,
    conversationId: null,
    workflowExecutionId: null,
    model: 'claude-sonnet-5-5',
    provider: 'anthropic',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputCostUsd: 0.02,
    outputCostUsd: 0.01,
    totalCostUsd: 0.03,
    isLocal: false,
    ownKey: false,
    // Made while the org was charged: the use is owed (t-1235).
    chargeable: true,
    operation: 'chat',
    metadata: { activity: 'report_draft' },
    traceId: null,
    spanId: null,
    userId: null,
    orgId: ORG,
    createdAt: new Date(NOW.getTime() - 3 * DAY),
    ...over,
  };
}

function db(): FakeLedgerDb {
  if (!state.db) throw new Error('no fake db');
  return state.db;
}

const usageFor = (costLogId: string) =>
  db().entries.filter((e) => e.costLogId === costLogId && e.kind === 'USAGE');

/** A cost row whose charge failed two days ago, recorded and waiting. */
async function waiting(over: Partial<AiCostLog> = {}): Promise<AiCostLog> {
  const row = costRow(over);
  state.costRows.push(row);
  await recordChargeFailure(row, 'P2034', new Date(NOW.getTime() - 2 * DAY));
  return row;
}

async function refusal(promise: Promise<unknown>): Promise<BalanceError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(BalanceError);
  return error as BalanceError;
}

beforeEach(() => {
  vi.mocked(resolveOrgPricing).mockReset();
  vi.mocked(resolveOrgPricing).mockImplementation(() => Promise.resolve(PRICING));
  state.db = createFakeLedgerDb({ orgs: [ORG] });
  state.charging = charging();
  state.costRows = [];
  state.status = 'ACTIVE';
  // The sweep's new-rows query: none here, so only its retry pass runs.
  state.db.client.$queryRaw = async () => [];
  Object.assign(state.db.client, {
    aiCostLog: {
      findMany: async ({ where }: { where: { id: { in: string[] }; orgId?: string } }) =>
        state.costRows.filter(
          (r) =>
            where.id.in.includes(r.id) && (where.orgId === undefined || r.orgId === where.orgId)
        ),
    },
    org: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === ORG ? { id: ORG, status: state.status } : null,
    },
  });
});

describe('retryWaitingCharges', () => {
  it('charges one once, says for how much, removes its record and leaves the others waiting', async () => {
    await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', 10_000_000n, {}, {}));
    const row = await waiting();
    const other = await waiting();

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);

    expect(result.retried).toEqual([
      { costLogId: row.id, outcome: 'charged', amountMicros: CHARGE },
    ]);
    expect(usageFor(row.id)).toHaveLength(1);
    expect(usageFor(row.id)[0]).toMatchObject({ part: 0, amountMicros: -CHARGE });
    expect(result.entryIds).toEqual([usageFor(row.id)[0].id]);
    expect(result.balanceAfterMicros).toBe(10_000_000n - CHARGE);
    expect(result.lotId).toBeNull();
    expect(db().failed.map((f) => f.costLogId)).toEqual([other.id]);
    // The sweep afterwards does not charge it again.
    await aiChargeSweep(NOW);
    expect(usageFor(row.id)).toHaveLength(1);
  });

  it('charges once when a sweep races it, and the loser answers already charged', async () => {
    const row = await waiting();

    const [result] = await Promise.all([
      retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW),
      aiChargeSweep(NOW),
    ]);

    expect(usageFor(row.id)).toHaveLength(1);
    expect(['charged', 'already_charged']).toContain(result.retried?.[0]?.outcome);
    expect(db().failed).toHaveLength(0);
  });

  it('answers already charged for one the sweep charged after the check, and removes its record', async () => {
    const row = await waiting();
    // The sweep charges it between the waiting check and the charge: while
    // the retry reads the cost rows.
    const client = db().client as unknown as {
      aiCostLog: { findMany: (args: never) => Promise<AiCostLog[]> };
    };
    const read = client.aiCostLog.findMany;
    client.aiCostLog.findMany = async (args: never) => {
      expect(await chargeCostRow(row)).toBe('charged');
      return read(args);
    };

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);

    expect(result.retried).toEqual([{ costLogId: row.id, outcome: 'already_charged' }]);
    expect(usageFor(row.id)).toHaveLength(1);
    expect(result.entryIds).toEqual([]);
    expect(db().failed).toHaveLength(0);
  });

  it('says written off, not already charged, for one staff wrote off between the check and the charge', async () => {
    const row = await waiting();
    const client = db().client as unknown as {
      aiCostLog: { findMany: (args: never) => Promise<AiCostLog[]> };
    };
    const read = client.aiCostLog.findMany;
    client.aiCostLog.findMany = async (args: never) => {
      await writeOffWaitingCharges(ORG, { costLogIds: [row.id], reason: 'other admin' });
      return read(args);
    };

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);

    expect(result.retried).toEqual([{ costLogId: row.id, outcome: 'written_off' }]);
    expect(usageFor(row.id)).toEqual([expect.objectContaining({ amountMicros: 0n })]);
  });

  it('finishes and answers what it charged when a record cannot be removed after its charge', async () => {
    const first = await waiting();
    const second = await waiting();
    const failed = db().client.failedAiCharge as unknown as {
      deleteMany: (args: { where: { costLogId: string } }) => Promise<{ count: number }>;
    };
    const remove = failed.deleteMany.bind(failed);
    failed.deleteMany = async (args) => {
      if (args.where.costLogId === first.id) throw new Error('connection reset');
      return remove(args);
    };

    const result = await retryWaitingCharges(ORG, { costLogIds: [first.id, second.id] }, NOW);

    expect(result.retried?.map((r) => r.outcome)).toEqual(['charged', 'charged']);
    expect(usageFor(first.id)).toHaveLength(1);
    expect(usageFor(second.id)).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not be updated'),
      expect.objectContaining({ costLogId: first.id, code: 'Error' })
    );
    // The record left behind is settled by the sweep, never charged twice.
    await aiChargeSweep(NOW);
    expect(usageFor(first.id)).toHaveLength(1);
  });

  it('clears a record left behind on a charge that has its part-0 entry, so it cannot stay stuck', async () => {
    const row = await waiting();
    // Charged, but the record's removal failed: the record is still there.
    expect(await chargeCostRow(row)).toBe('charged');
    expect(db().failed).toHaveLength(1);
    const other = await waiting();

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id, other.id] }, NOW);

    expect(result.retried).toEqual([
      { costLogId: row.id, outcome: 'already_charged' },
      { costLogId: other.id, outcome: 'charged', amountMicros: CHARGE },
    ]);
    expect(usageFor(row.id)).toHaveLength(1);
    expect(db().failed).toHaveLength(0);
  });

  it('keeps one that fails again waiting, with its last failure moved and the code, never the message', async () => {
    const row = await waiting();
    vi.mocked(resolveOrgPricing).mockRejectedValue(new TypeError('secret prompt text'));

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);

    expect(result.retried).toEqual([{ costLogId: row.id, outcome: 'failed', code: 'TypeError' }]);
    expect(JSON.stringify(result.retried)).not.toContain('secret');
    expect(usageFor(row.id)).toHaveLength(0);
    expect(db().failed).toEqual([
      expect.objectContaining({ costLogId: row.id, lastError: 'TypeError', lastFailedAt: NOW }),
    ]);
    expect(db().failed[0].firstFailedAt).toEqual(new Date(NOW.getTime() - 2 * DAY));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed again'),
      expect.not.objectContaining({ error: expect.anything() })
    );
  });

  it('keeps one waiting for a price book, reports that code, and keeps the error that made it wait', async () => {
    const row = await waiting();
    vi.mocked(resolveOrgPricing).mockResolvedValue(null);

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);

    expect(result.retried).toEqual([
      { costLogId: row.id, outcome: 'failed', code: 'no_price_book' },
    ]);
    expect(db().failed).toEqual([
      expect.objectContaining({ lastError: 'P2034', lastFailedAt: NOW }),
    ]);
  });

  it('settles one that needs no charge (a local call) and removes its record', async () => {
    const row = await waiting({ isLocal: true });
    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);
    expect(result.retried).toEqual([{ costLogId: row.id, outcome: 'not_charged' }]);
    expect(db().failed).toHaveLength(0);
    expect(db().entries).toHaveLength(0);
  });

  it('charges an exempt org’s waiting charge, which the sweep never does, and leaves exempt use uncharged', async () => {
    const row = await waiting();
    state.charging = charging({ exempt: ({ orgId }) => orgId === ORG });
    // The sweep does not visit an exempt org: the charge keeps waiting.
    expect(await aiChargeSweep(NOW)).toEqual({ charged: 0, failed: 0, settled: 0, waiting: false });
    expect(db().failed).toHaveLength(1);
    // Use made now, while exempt, is marked so and never charged inline.
    const exemptUse = costRow({ chargeable: chargeableAtCall(ORG), createdAt: NOW });
    expect(exemptUse.chargeable).toBe(false);
    expect(await chargeCostRow(exemptUse)).toBe('not_charged');

    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);

    expect(result.retried).toEqual([
      { costLogId: row.id, outcome: 'charged', amountMicros: CHARGE },
    ]);
    expect(usageFor(row.id)).toHaveLength(1);
    expect(usageFor(exemptUse.id)).toHaveLength(0);
    // Under a prepaid way it may take the balance below zero.
    expect(result.balanceAfterMicros).toBe(-CHARGE);
  });

  it('charges a suspended org’s waiting charge', async () => {
    const row = await waiting();
    state.status = 'SUSPENDED';
    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);
    expect(result.retried?.[0]).toMatchObject({ outcome: 'charged' });
    expect(usageFor(row.id)).toHaveLength(1);
  });

  it('records it under postpaid, for the LATE rule to bill', async () => {
    state.charging = charging({ way: 'postpaid', unit: null });
    const row = await waiting();
    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id] }, NOW);
    expect(result.retried?.[0]).toMatchObject({ outcome: 'charged' });
    expect(usageFor(row.id)).toEqual([expect.objectContaining({ part: 0 })]);
  });

  it(`refuses one whose cost row is gone (${COST_ROW_MISSING}), trying none`, async () => {
    const kept = await waiting();
    const gone = await waiting();
    state.costRows = state.costRows.filter((r) => r.id !== gone.id);

    const error = await refusal(retryWaitingCharges(ORG, { costLogIds: [kept.id, gone.id] }, NOW));

    expect(error.code).toBe('INVALID');
    expect(error.message).toContain(COST_ROW_MISSING);
    expect(db().entries).toHaveLength(0);
    expect(db().failed).toHaveLength(2);
  });

  it('refuses when one stopped waiting since the page was loaded, trying none', async () => {
    const still = await waiting();
    const done = await waiting();
    await writeOffWaitingCharges(ORG, { costLogIds: [done.id], reason: 'r' });

    const error = await refusal(retryWaitingCharges(ORG, { costLogIds: [still.id, done.id] }, NOW));

    expect(error.code).toBe('INVALID');
    expect(error.message).toMatch(/no longer waiting/);
    expect(usageFor(still.id)).toHaveLength(0);
    expect(db().failed.map((f) => f.costLogId)).toEqual([still.id]);
  });

  it('takes a charge named twice once', async () => {
    const row = await waiting();
    const result = await retryWaitingCharges(ORG, { costLogIds: [row.id, row.id] }, NOW);
    expect(result.retried).toHaveLength(1);
    expect(usageFor(row.id)).toHaveLength(1);
  });

  it(`refuses none, or more than ${MAX_RETRY}`, async () => {
    expect((await refusal(retryWaitingCharges(ORG, { costLogIds: [] }))).code).toBe('INVALID');
    const many = Array.from({ length: MAX_RETRY + 1 }, (_, i) => `c${i}`);
    expect((await refusal(retryWaitingCharges(ORG, { costLogIds: many }))).code).toBe('INVALID');
    expect(MAX_RETRY).toBe(100);
  });

  it('refuses at rest, and for an org that does not exist', async () => {
    state.charging = null;
    expect((await refusal(retryWaitingCharges(ORG, { costLogIds: ['c'] }))).code).toBe(
      'NOT_PREPAID'
    );
    state.charging = charging();
    expect((await refusal(retryWaitingCharges('org_gone', { costLogIds: ['c'] }))).code).toBe(
      'ORG_NOT_FOUND'
    );
  });
});
