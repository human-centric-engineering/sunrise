/**
 * What a provider's state calls for (`planReversals`, pure), and the reads
 * built on the records: the pack's credits, what waits on staff, and config
 * health's two presence checks (§144 t-1239). The records' writes run
 * through `reconcilePayment` and are tested beside it (`payments.test.ts`).
 *
 * @see lib/billing/balance/refund-decisions.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  reversalFindMany: vi.fn(),
  reversalGroupBy: vi.fn(),
  lotFindMany: vi.fn(),
  entryGroupBy: vi.fn(),
  entryFindMany: vi.fn(),
}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    billingPaymentReversal: { findMany: db.reversalFindMany, groupBy: db.reversalGroupBy },
    billingLot: { findMany: db.lotFindMany },
    billingLedgerEntry: { groupBy: db.entryGroupBy, findMany: db.entryFindMany },
  },
}));

const tenancy = vi.hoisted(() => ({ multi: true, systemReasons: [] as string[] }));
vi.mock('@/lib/tenancy/context', () => ({
  isMultiTenant: () => tenancy.multi,
  runAsSystem: (reason: string, fn: () => unknown) => {
    tenancy.systemReasons.push(reason);
    return fn();
  },
  runAsOrg: (_orgId: string, fn: () => unknown) => fn(),
}));
const charging = vi.hoisted(() => ({ on: true }));
vi.mock('@/lib/billing/plans', () => ({ aiCharging: vi.fn() }));
vi.mock('@/lib/billing/balance/gate', () => ({
  prepaidCharging: () => (charging.on ? { unit: 'credits' } : null),
}));
vi.mock('@/lib/logging', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { prisma } from '@/lib/db/client';
import type { Prisma } from '@prisma/client';
import {
  decideRefund,
  orgsWithFailedRefunds,
  orgsWithUndecidedRefunds,
  packCreditsOf,
  planReversals,
  settleFailedRefund,
  staffRefundRecords,
  UNDECIDED_ALERT_MS,
} from '@/lib/billing/balance/refund-decisions';

const M = 1_000_000n;
const NOW = new Date('2026-12-12T12:00:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  tenancy.multi = true;
  tenancy.systemReasons = [];
  charging.on = true;
  db.reversalGroupBy.mockResolvedValue([]);
  db.entryGroupBy.mockResolvedValue([]);
  db.lotFindMany.mockResolvedValue([]);
  db.entryFindMany.mockResolvedValue([]);
});

function held(key: string, amountMinor: bigint, failed = false) {
  return {
    id: `rev_${key}`,
    kind: key === 'dispute' ? ('DISPUTE' as const) : ('REFUND' as const),
    key,
    amountMinor,
    failedAt: failed ? NOW : null,
  };
}

const PAID = { amountMinor: 1000n, refundedMinor: 0n, dispute: 'none' as const };

describe('planReversals', () => {
  it('asks for nothing when nothing was refunded or lost', () => {
    expect(planReversals([], PAID)).toEqual({ create: [], fail: [] });
  });

  it('makes one record per rise in a running total, capped at what was paid', () => {
    expect(planReversals([held('total:1', 300n)], { ...PAID, refundedMinor: 5000n })).toEqual({
      create: [
        {
          kind: 'REFUND',
          key: 'total:2',
          providerRef: null,
          amountMinor: 700n,
          reason: null,
          note: null,
        },
      ],
      fail: [],
    });
  });

  it('counts a listed refund’s record among what stands when only a total is given', () => {
    expect(planReversals([held('refund:re_1', 300n)], { ...PAID, refundedMinor: 300n })).toEqual({
      create: [],
      fail: [],
    });
  });

  it('marks only running-total records failed on a fall, newest first', () => {
    const plan = planReversals(
      [held('refund:re_1', 300n), held('total:1', 200n), held('total:2', 100n)],
      { ...PAID, refundedMinor: 300n }
    );
    expect(plan.fail).toEqual(['rev_total:2', 'rev_total:1']);
    expect(plan.create).toEqual([]);
  });

  it('ignores records already failed when it sums what stands', () => {
    const plan = planReversals([held('total:1', 300n, true)], { ...PAID, refundedMinor: 300n });
    expect(plan.create).toEqual([expect.objectContaining({ key: 'total:2', amountMinor: 300n })]);
  });

  it('a listed refund: one record per standing refund, a failure for one it holds', () => {
    const plan = planReversals([held('refund:re_1', 300n)], {
      ...PAID,
      refundedMinor: 400n,
      refunds: [
        { ref: 're_1', amountMinor: 300n, status: 'failed', reason: null, note: null },
        { ref: 're_2', amountMinor: 400n, status: 'standing', reason: 'duplicate', note: 'n' },
        { ref: 're_2', amountMinor: 400n, status: 'standing', reason: 'duplicate', note: 'n' },
        { ref: 're_3', amountMinor: 0n, status: 'standing', reason: null, note: null },
      ],
    });
    expect(plan.fail).toEqual(['rev_refund:re_1']);
    expect(plan.create).toEqual([
      {
        kind: 'REFUND',
        key: 'refund:re_2',
        providerRef: 're_2',
        amountMinor: 400n,
        reason: 'duplicate',
        note: 'n',
      },
    ]);
  });

  it('does not mark a listed refund failed twice', () => {
    expect(
      planReversals([held('refund:re_1', 300n, true)], {
        ...PAID,
        refunds: [{ ref: 're_1', amountMinor: 300n, status: 'failed', reason: null, note: null }],
      }).fail
    ).toEqual([]);
  });

  it('a fall marks the record that fits it, not simply the newest, and makes no record in the same pass', () => {
    const plan = planReversals([held('total:1', 200n), held('total:2', 300n)], {
      ...PAID,
      refundedMinor: 300n,
    });
    expect(plan).toEqual({ create: [], fail: ['rev_total:1'] });
  });

  it('a fall and a rise in one report: the record that fits fails, and what stands short is a new record (review round 3)', () => {
    // total:1 (300) failed and a new refund of 200 was made before the next report.
    const plan = planReversals([held('total:1', 300n)], { ...PAID, refundedMinor: 200n });
    expect(plan.fail).toEqual(['rev_total:1']);
    expect(plan.create).toEqual([expect.objectContaining({ key: 'total:2', amountMinor: 200n })]);
  });

  it('a fall no record fits exactly marks the newest that fit within it, then the newest', () => {
    expect(
      planReversals([held('total:1', 100n), held('total:2', 300n), held('total:3', 200n)], {
        ...PAID,
        refundedMinor: 150n,
      }).fail
    ).toEqual(['rev_total:3', 'rev_total:1', 'rev_total:2']);
    expect(planReversals([held('total:1', 400n)], { ...PAID, refundedMinor: 100n })).toEqual({
      create: [expect.objectContaining({ key: 'total:2', amountMinor: 100n })],
      fail: ['rev_total:1'],
    });
  });

  it('a listed refund a running-total record already stands for makes no second record', () => {
    const plan = planReversals([held('total:1', 500n)], {
      ...PAID,
      refundedMinor: 700n,
      refunds: [
        { ref: 're_1', amountMinor: 500n, status: 'standing', reason: null, note: null },
        { ref: 're_2', amountMinor: 200n, status: 'standing', reason: null, note: null },
      ],
    });
    expect(plan.create.map((r) => r.key)).toEqual(['refund:re_2']);
  });

  it('a lost dispute: one record of what was paid less what was refunded, once', () => {
    expect(
      planReversals([held('total:1', 400n)], { ...PAID, refundedMinor: 400n, dispute: 'lost' })
        .create
    ).toEqual([
      {
        kind: 'DISPUTE',
        key: 'dispute',
        providerRef: null,
        amountMinor: 600n,
        reason: null,
        note: null,
      },
    ]);
    expect(planReversals([held('dispute', 1000n)], { ...PAID, dispute: 'lost' }).create).toEqual(
      []
    );
    expect(planReversals([], { ...PAID, dispute: 'won' }).create).toEqual([]);
  });

  it('a lost dispute on a payment refunded in full is a record of nothing', () => {
    expect(
      planReversals([held('total:1', 1000n)], { ...PAID, refundedMinor: 1000n, dispute: 'lost' })
        .create
    ).toEqual([expect.objectContaining({ kind: 'DISPUTE', amountMinor: 0n })]);
  });
});

describe('packCreditsOf', () => {
  const client = prisma as unknown as Prisma.TransactionClient;

  it('reads nothing for no payments, and nothing more for payments with no lot', async () => {
    expect((await packCreditsOf(client, [], NOW)).size).toBe(0);
    expect(db.lotFindMany).not.toHaveBeenCalled();
    expect((await packCreditsOf(client, ['pay_1'], NOW)).size).toBe(0);
    expect(db.entryGroupBy).not.toHaveBeenCalled();
  });

  it('works out used, unused, expired, removed and removable', async () => {
    db.lotFindMany.mockResolvedValue([
      {
        id: 'lot_1',
        amountMicros: 500n * M,
        remainingMicros: 100n * M,
        expiresAt: null,
        paymentId: 'pay_1',
      },
      { id: 'lot_x', amountMicros: M, remainingMicros: M, expiresAt: null, paymentId: null },
    ]);
    db.entryGroupBy.mockResolvedValue([
      { lotId: 'lot_1', kind: 'EXPIRY', _sum: { amountMicros: -50n * M } },
    ]);
    // The movements this payment's own decisions wrote, and those entries on its lot.
    db.reversalFindMany.mockResolvedValue([{ paymentId: 'pay_1', movementId: 'mv_1' }]);
    db.entryFindMany.mockResolvedValue([
      { lotId: 'lot_1', movementId: 'mv_1', amountMicros: -150n * M },
    ]);
    db.reversalGroupBy.mockResolvedValue([
      { paymentId: 'pay_1', _sum: { removedMicros: 200n * M, givenBackMicros: 20n * M } },
    ]);
    const credits = (await packCreditsOf(client, ['pay_1'], NOW)).get('pay_1');
    expect(credits).toEqual({
      packMicros: 500n * M,
      unusedMicros: 100n * M,
      usedMicros: 200n * M,
      expiredMicros: 50n * M,
      removedMicros: 180n * M,
      removableMicros: 270n * M,
    });
    expect(db.entryFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ movementId: { in: ['mv_1'] } }),
      })
    );
  });

  it('counts an entry another payment’s removal drew from this lot as used, not removed', async () => {
    db.lotFindMany.mockResolvedValue([
      {
        id: 'lot_b',
        amountMicros: 100n * M,
        remainingMicros: 0n,
        expiresAt: null,
        paymentId: 'pay_b',
      },
    ]);
    db.reversalFindMany.mockResolvedValue([{ paymentId: 'pay_a', movementId: 'mv_a' }]);
    db.entryFindMany.mockResolvedValue([
      { lotId: 'lot_b', movementId: 'mv_a', amountMicros: -100n * M },
    ]);
    const credits = (await packCreditsOf(client, ['pay_b'], NOW)).get('pay_b');
    expect(credits).toMatchObject({ usedMicros: 100n * M, removedMicros: 0n });
  });

  it('counts what is left of a lot past its date, not yet lapsed, as expired and not unused', async () => {
    db.lotFindMany.mockResolvedValue([
      {
        id: 'lot_1',
        amountMicros: 500n * M,
        remainingMicros: 300n * M,
        expiresAt: new Date(NOW.getTime() - 1),
        paymentId: 'pay_1',
      },
    ]);
    db.reversalGroupBy.mockResolvedValue([
      { paymentId: 'pay_1', _sum: { removedMicros: null, givenBackMicros: null } },
    ]);
    const credits = (await packCreditsOf(client, ['pay_1'], NOW)).get('pay_1');
    expect(credits).toMatchObject({
      unusedMicros: 0n,
      usedMicros: 200n * M,
      expiredMicros: 300n * M,
      removedMicros: 0n,
      removableMicros: 200n * M,
    });
  });
});

describe('staffRefundRecords', () => {
  it('reads what waits on staff, oldest first, with each pack’s credits', async () => {
    db.reversalFindMany.mockResolvedValue([
      {
        id: 'rev_1',
        kind: 'REFUND',
        key: 'total:1',
        providerRef: null,
        amountMinor: 2000n,
        currency: 'gbp',
        reason: null,
        note: null,
        learnedAt: NOW,
        decidedAt: null,
        removedMicros: null,
        failedAt: null,
        failureSettledAt: null,
        givenBackMicros: null,
        paymentId: 'pay_1',
        orgId: 'org_1',
        payment: {
          id: 'pay_1',
          packKey: 'starter',
          topUp: false,
          currency: 'gbp',
          amountMinor: 4000n,
        },
      },
    ]);
    db.lotFindMany.mockResolvedValue([
      {
        id: 'lot_1',
        amountMicros: 500n * M,
        remainingMicros: 300n * M,
        expiresAt: null,
        paymentId: 'pay_1',
      },
    ]);
    const [record] = await staffRefundRecords('org_1', NOW);
    expect(record).toMatchObject({
      id: 'rev_1',
      amountMinor: 2000n,
      payment: { packKey: 'starter', amountMinor: 4000n },
      credits: { unusedMicros: 300n * M, removableMicros: 500n * M },
    });
    const args = db.reversalFindMany.mock.calls[0][0] as { where: unknown; take: number };
    expect(args.where).toEqual({
      orgId: 'org_1',
      OR: [
        { decidedAt: null, failedAt: null },
        { failedAt: { not: null }, failureSettledAt: null, removedMicros: { gt: 0n } },
      ],
    });
    expect(args.take).toBe(100);
  });

  it('reads nothing more when nothing waits', async () => {
    db.reversalFindMany.mockResolvedValue([]);
    expect(await staffRefundRecords('org_1')).toEqual([]);
    expect(db.lotFindMany).not.toHaveBeenCalled();
  });

  it('carries no credits for a payment with no lot', async () => {
    db.reversalFindMany.mockResolvedValue([
      {
        id: 'rev_1',
        kind: 'DISPUTE',
        amountMinor: 1n,
        currency: 'gbp',
        reason: null,
        note: null,
        learnedAt: NOW,
        failedAt: null,
        removedMicros: null,
        paymentId: 'pay_9',
        payment: { id: 'pay_9', packKey: 'p', topUp: true, currency: 'gbp', amountMinor: null },
      },
    ]);
    const [record] = await staffRefundRecords('org_1', NOW);
    expect(record.credits).toBeNull();
  });
});

describe('config health’s presence checks', () => {
  it('names orgs with a record undecided past a day, across orgs, in the system scope', async () => {
    db.reversalFindMany.mockResolvedValue([
      { orgId: 'org_a', org: { name: 'Alpha' } },
      { orgId: 'org_a', org: { name: 'Alpha' } },
      { orgId: null, org: null },
      { orgId: 'org_b', org: { name: 'Beta' } },
    ]);
    expect(await orgsWithUndecidedRefunds(NOW)).toEqual([
      { orgId: 'org_a', orgName: 'Alpha' },
      { orgId: 'org_b', orgName: 'Beta' },
    ]);
    expect(db.reversalFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          decidedAt: null,
          failedAt: null,
          learnedAt: { lt: new Date(NOW.getTime() - UNDECIDED_ALERT_MS) },
          orgId: { not: null },
        },
        distinct: ['orgId'],
        take: 100,
      })
    );
    expect(tenancy.systemReasons).toHaveLength(1);
  });

  it('names orgs with a refund that failed after a removal, unsettled; outside the system scope when single', async () => {
    tenancy.multi = false;
    db.reversalFindMany.mockResolvedValue([]);
    expect(await orgsWithFailedRefunds()).toEqual([]);
    expect(db.reversalFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          failedAt: { not: null },
          failureSettledAt: null,
          removedMicros: { gt: 0n },
          orgId: { not: null },
        },
      })
    );
    expect(tenancy.systemReasons).toHaveLength(0);
  });
});

describe('the action while the app does not charge', () => {
  it('refuses to decide or settle', async () => {
    charging.on = false;
    const actor = { kind: 'staff' as const, userId: 'u' };
    await expect(
      decideRefund('org_1', 'rev_1', { decision: { action: 'keep' }, reason: 'r', actor })
    ).rejects.toMatchObject({ code: 'NOT_PREPAID' });
    await expect(
      settleFailedRefund('org_1', 'rev_1', { giveBackMicros: 0n, reason: 'r', actor })
    ).rejects.toMatchObject({ code: 'NOT_PREPAID' });
  });
});
