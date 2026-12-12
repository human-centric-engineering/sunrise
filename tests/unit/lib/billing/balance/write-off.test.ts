/**
 * Writing off AI charges that failed and wait (§144 t-1233,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`):
 * `writeOffWaitingCharges` in `lib/billing/balance/staff.ts`, over the real
 * ledger and an in-memory database, and the sweep afterwards.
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

import { aiChargeSweep, recordChargeFailure } from '@/lib/billing/balance/charge';
import { BalanceError } from '@/lib/billing/balance/debit';
import { withAccountLock } from '@/lib/billing/balance/ledger';
import { MAX_WRITE_OFF, WRITTEN_OFF, writeOffWaitingCharges } from '@/lib/billing/balance/staff';

const ORG = 'org_write_off';
const NOW = new Date('2026-12-07T12:00:00Z');
const DAY = 24 * 60 * 60_000;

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
    inputCostUsd: 0.03,
    outputCostUsd: 0.0121,
    totalCostUsd: 0.0421,
    isLocal: false,
    ownKey: false,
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
  state.db = createFakeLedgerDb({ orgs: [ORG] });
  state.charging = charging();
  state.costRows = [];
  state.db.client.$queryRaw = async () => [];
  Object.assign(state.db.client, {
    aiCostLog: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        state.costRows.filter((r) => where.id.in.includes(r.id)),
    },
  });
});

describe('writeOffWaitingCharges', () => {
  it('writes off one: a zero USAGE entry, not charged as written off, with the reason', async () => {
    await withAccountLock(ORG, (ledger) => ledger.credit('GRANT', 'GRANT', 10_000_000n, {}, {}));
    const row = await waiting({ ownKey: true });
    const other = await waiting();

    const result = await writeOffWaitingCharges(ORG, {
      costLogIds: [row.id],
      reason: 'Provider outage, not billed',
    });

    expect(result).toMatchObject({ lotId: null, writtenOff: [row.id] });
    expect(result.balanceAfterMicros).toBe(10_000_000n);
    expect(db().entries.filter((e) => e.costLogId === row.id)).toEqual([
      expect.objectContaining({
        id: result.entryIds[0],
        kind: 'USAGE',
        part: 0,
        amountMicros: 0n,
        lotId: null,
        notCharged: WRITTEN_OFF,
        reason: 'Provider outage, not billed',
        operation: 'chat',
        activityKey: 'report_draft',
        ownKey: true,
        occurredAt: row.createdAt,
        orgId: ORG,
      }),
    ]);
    expect(WRITTEN_OFF).toBe('written_off');
    expect(db().accounts.get(ORG)?.balanceMicros).toBe(10_000_000n);
    // Only the one named.
    expect(db().failed.map((f) => f.costLogId)).toEqual([other.id]);
  });

  it('writes off every one listed, and the sweep never charges them afterwards', async () => {
    const rows = [await waiting(), await waiting(), await waiting()];

    const result = await writeOffWaitingCharges(ORG, {
      costLogIds: rows.map((r) => r.id),
      reason: 'Goodwill',
    });

    expect(result.entryIds).toHaveLength(3);
    expect(db().failed).toHaveLength(0);
    expect(await aiChargeSweep(new Date(NOW.getTime() + DAY))).toMatchObject({
      charged: 0,
      failed: 0,
    });
    for (const row of rows) {
      expect(db().entries.filter((e) => e.costLogId === row.id)).toEqual([
        expect.objectContaining({ amountMicros: 0n, notCharged: WRITTEN_OFF }),
      ]);
    }
  });

  it('writes one off under postpaid, where a charge waits as well', async () => {
    state.charging = charging({ way: 'postpaid', unit: null });
    const row = await waiting();

    await writeOffWaitingCharges(ORG, { costLogIds: [row.id], reason: 'r' });

    expect(db().entries).toEqual([
      expect.objectContaining({ costLogId: row.id, amountMicros: 0n, notCharged: WRITTEN_OFF }),
    ]);
  });

  it('writes off none when one of them was charged since the page was loaded', async () => {
    const charged = await waiting();
    const still = await waiting();
    // The sweep charged the first meanwhile.
    expect(await aiChargeSweep(NOW)).toMatchObject({ charged: 2 });
    await recordChargeFailure(still, 'P2034', NOW);
    // …and its record was written again by a racing failure: the part-0 entry still refuses.
    await recordChargeFailure(charged, 'P2034', NOW);

    const error = await refusal(
      writeOffWaitingCharges(ORG, { costLogIds: [charged.id, still.id], reason: 'r' })
    );

    expect(error.code).toBe('INVALID');
    expect(error.message).toMatch(/no longer waiting/);
    expect(db().entries.filter((e) => e.notCharged === WRITTEN_OFF)).toHaveLength(0);
    expect(db().failed).toHaveLength(2);
  });

  it('writes off none when one of them is no longer recorded (written off already)', async () => {
    const row = await waiting();
    await writeOffWaitingCharges(ORG, { costLogIds: [row.id], reason: 'r' });
    const next = await waiting();

    const error = await refusal(
      writeOffWaitingCharges(ORG, { costLogIds: [row.id, next.id], reason: 'again' })
    );

    expect(error.code).toBe('INVALID');
    expect(db().failed.map((f) => f.costLogId)).toEqual([next.id]);
  });

  it('takes a charge named twice once', async () => {
    const row = await waiting();
    const result = await writeOffWaitingCharges(ORG, {
      costLogIds: [row.id, row.id],
      reason: 'r',
    });
    expect(result.entryIds).toHaveLength(1);
  });

  it(`refuses none, or more than ${MAX_WRITE_OFF}`, async () => {
    expect((await refusal(writeOffWaitingCharges(ORG, { costLogIds: [], reason: 'r' }))).code).toBe(
      'INVALID'
    );
    const many = Array.from({ length: MAX_WRITE_OFF + 1 }, (_, i) => `c${i}`);
    expect(
      (await refusal(writeOffWaitingCharges(ORG, { costLogIds: many, reason: 'r' }))).code
    ).toBe('INVALID');
  });

  it('refuses at rest, and for an org that does not exist', async () => {
    state.charging = null;
    expect(
      (await refusal(writeOffWaitingCharges(ORG, { costLogIds: ['c'], reason: 'r' }))).code
    ).toBe('NOT_PREPAID');
    state.charging = charging();
    expect(
      (await refusal(writeOffWaitingCharges('org_gone', { costLogIds: ['c'], reason: 'r' }))).code
    ).toBe('ORG_NOT_FOUND');
  });
});
