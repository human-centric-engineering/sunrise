/**
 * Refunds and lost disputes, and what they do to credits (§144 t-1239,
 * `.context/billing/prepaid-balances.md#refunds-and-disputes`).
 *
 * Sunrise hears a refund's amount and never why, so a refund has no fixed
 * effect on credits. Sunrise supplies three things and defaults a fork can
 * replace:
 *
 * 1. **The record.** Each refund it learns of, and each lost dispute, is a
 *    `BillingPaymentReversal` tied to the payment ({@link syncReversals},
 *    called by `reconcilePayment` under the account row). A provider that
 *    lists single refunds gives one record each, matched by its reference;
 *    one that reports a running total gives one record per rise. The key is
 *    unique per payment, so a replayed or reordered event makes no second
 *    record. A refund the provider later reports failed marks its record.
 * 2. **One rule.** On each new record the app's `refundDecision` (on
 *    `setAiCharging()`) is given the facts and answers remove N, remove
 *    nothing, or leave it for a person. A rule that throws, or answers
 *    something else, leaves it for a person and logs an error.
 * 3. **One action.** {@link decideRefund} applies a decision to a record
 *    once (deciding twice is refused, `ALREADY_DECIDED`), writes the `REFUND`
 *    or `DISPUTE` ledger entries and an admin audit row in the same
 *    transaction. Staff's route and page use it; so can a fork's own code.
 *
 * **Every removal is cut to what is removable**: the pack's credits less
 * what lapsed unused and less what earlier decisions for the payment removed.
 * So credits that expired are never removed again (t-1231), and the same
 * credits are never removed twice, whatever a rule answers.
 *
 * A refund that failed after credits were removed for it waits for staff to
 * give them back or leave the balance alone ({@link settleFailedRefund}).
 */

import type {
  BillingRemovalReach,
  BillingReversalDecider,
  BillingReversalKind,
  Prisma,
} from '@prisma/client';

import { BalanceError, MAX_BALANCE_MICROS } from '@/lib/billing/balance/debit';
import { prepaidCharging } from '@/lib/billing/balance/gate';
import {
  AccountOrgMissingError,
  Movement,
  withAccountLock,
  type LockedLedger,
} from '@/lib/billing/balance/ledger';
import {
  checkDecision,
  type RefundDecision,
  type RefundFacts,
  type RemovalReach,
} from '@/lib/billing/balance/refund-rule';
import { refundDecisionOf } from '@/lib/billing/ai-charging';
import { aiCharging } from '@/lib/billing/plans';
import type { ProviderPayment } from '@/lib/billing/provider';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { adminAuditLogData } from '@/lib/orchestration/audit/admin-audit-logger';
import { isMultiTenant, runAsSystem } from '@/lib/tenancy/context';

/** The audit action of a decision, and of a failed refund settled. */
export const REFUND_DECIDED_AUDIT_ACTION = 'org.balance.refund_decided';
export const REFUND_FAILURE_SETTLED_AUDIT_ACTION = 'org.balance.refund_failure_settled';

/** How long a record may wait undecided before config health warns staff. */
export const UNDECIDED_ALERT_MS = 24 * 60 * 60 * 1000;

/** The most records the staff read lists, and config health names. */
export const MAX_LISTED_RECORDS = 100;

const REACH: Record<RemovalReach, BillingRemovalReach> = {
  pack: 'PACK',
  balance: 'BALANCE',
  below_zero: 'BELOW_ZERO',
};

/** Who decides, for the record and its audit row. */
export type RefundActor =
  /** Platform staff on the org page: the audit row names them. */
  | { kind: 'staff'; userId: string; clientIp?: string | null }
  /** The app's own code (a fork's refund button, say): named for the audit row, with its user if it has one. */
  | { kind: 'app'; name: string; userId?: string | null; clientIp?: string | null };

/** The rule, as the record and the audit row name it. */
type Decider = RefundActor | { kind: 'rule' };

const DECIDER: Record<Decider['kind'], BillingReversalDecider> = {
  staff: 'STAFF',
  app: 'APP',
  rule: 'RULE',
};

const RECORD_SELECT = {
  id: true,
  kind: true,
  key: true,
  providerRef: true,
  amountMinor: true,
  currency: true,
  reason: true,
  note: true,
  learnedAt: true,
  decidedAt: true,
  removedMicros: true,
  failedAt: true,
  failureSettledAt: true,
  givenBackMicros: true,
  paymentId: true,
  orgId: true,
} as const;

type RecordRow = Prisma.BillingPaymentReversalGetPayload<{ select: typeof RECORD_SELECT }>;

/** The pack's credits as a rule and the staff page read them. */
export type PackCredits = RefundFacts['credits'];

/** What is known of a payment's lot, to work out its credits. */
interface LotOfPayment {
  id: string;
  amountMicros: bigint;
  remainingMicros: bigint;
  expiresAt: Date | null;
  paymentId: string;
}

/** A positive bigint or zero. */
function atLeastZero(value: bigint): bigint {
  return value > 0n ? value : 0n;
}

/**
 * The credits of each payment's pack (§144 t-1239), in four reads whatever
 * the number of payments: the lots, what lapsed from each and what records
 * took from each, and what each payment's decisions removed. Used = the pack
 * less what is left, what lapsed and what records took from it.
 */
export async function packCreditsOf(
  client: Prisma.TransactionClient,
  paymentIds: readonly string[],
  now: Date
): Promise<Map<string, PackCredits>> {
  const out = new Map<string, PackCredits>();
  if (paymentIds.length === 0) return out;
  const lots: LotOfPayment[] = (
    await client.billingLot.findMany({
      where: { paymentId: { in: [...paymentIds] } },
      select: {
        id: true,
        amountMicros: true,
        remainingMicros: true,
        expiresAt: true,
        paymentId: true,
      },
    })
  ).flatMap((lot) => (lot.paymentId === null ? [] : [{ ...lot, paymentId: lot.paymentId }]));
  if (lots.length === 0) return out;
  const lapses = await client.billingLedgerEntry.groupBy({
    by: ['lotId', 'kind'],
    where: { lotId: { in: lots.map((lot) => lot.id) }, kind: 'EXPIRY' },
    _sum: { amountMicros: true },
  });
  // What this payment's own decisions took from its lot (review round 1): a
  // removal for another payment that drew from this lot is use, not removal.
  const movements = await client.billingPaymentReversal.findMany({
    where: { paymentId: { in: [...paymentIds] }, movementId: { not: null } },
    select: { paymentId: true, movementId: true },
  });
  const paymentOfMovement = new Map(
    movements.flatMap((row) => (row.movementId === null ? [] : [[row.movementId, row.paymentId]]))
  );
  const takenRows =
    paymentOfMovement.size === 0
      ? []
      : await client.billingLedgerEntry.findMany({
          where: {
            lotId: { in: lots.map((lot) => lot.id) },
            kind: { in: ['REFUND', 'DISPUTE'] },
            movementId: { in: [...paymentOfMovement.keys()] },
          },
          select: { lotId: true, movementId: true, amountMicros: true },
        });
  // A refund that failed still counts what it removed until staff give it
  // back (review round 2): counting it as nothing would let a later refund or
  // a lost dispute remove the same credits again.
  const removed = await client.billingPaymentReversal.groupBy({
    by: ['paymentId'],
    where: { paymentId: { in: [...paymentIds] }, decidedAt: { not: null } },
    _sum: { removedMicros: true, givenBackMicros: true },
  });
  const removedOf = new Map(
    removed.map((row) => [
      row.paymentId,
      atLeastZero((row._sum.removedMicros ?? 0n) - (row._sum.givenBackMicros ?? 0n)),
    ])
  );
  for (const lot of lots) {
    let lapsed = 0n;
    let taken = 0n;
    for (const row of lapses) {
      if (row.lotId === lot.id) lapsed -= row._sum.amountMicros ?? 0n;
    }
    for (const row of takenRows) {
      if (row.lotId === lot.id && paymentOfMovement.get(row.movementId) === lot.paymentId) {
        taken -= row.amountMicros;
      }
    }
    // A lot past its date that no writer has lapsed yet has nothing left to spend.
    const unused =
      lot.expiresAt !== null && lot.expiresAt <= now ? 0n : atLeastZero(lot.remainingMicros);
    const expired =
      lot.expiresAt !== null && lot.expiresAt <= now
        ? lapsed + atLeastZero(lot.remainingMicros)
        : lapsed;
    const removedMicros = removedOf.get(lot.paymentId) ?? 0n;
    out.set(lot.paymentId, {
      packMicros: lot.amountMicros,
      unusedMicros: unused,
      usedMicros: atLeastZero(lot.amountMicros - atLeastZero(lot.remainingMicros) - lapsed - taken),
      expiredMicros: expired,
      removedMicros,
      removableMicros: atLeastZero(lot.amountMicros - expired - removedMicros),
    });
  }
  return out;
}

/** What one decision did to the ledger. */
export interface RefundDecided {
  recordId: string;
  /** What the ledger took, in micros (zero for "remove nothing"). */
  removedMicros: bigint;
  entryIds: string[];
  balanceAfterMicros: bigint;
}

/**
 * Apply a decision to a record under the caller's account lock: the ledger
 * entries, the record, and an audit row, all in the lock's transaction.
 * Refused once decided, and for a refund that failed before it was decided.
 */
async function decideLocked(
  ledger: LockedLedger,
  record: RecordRow,
  decision: Exclude<RefundDecision, { action: 'ask' }>,
  reason: string,
  decider: Decider
): Promise<RefundDecided> {
  const tx = ledger.tx;
  if (record.decidedAt !== null) {
    throw new BalanceError('ALREADY_DECIDED', 'That refund’s credits were already decided');
  }
  if (record.failedAt !== null) {
    throw new BalanceError(
      'INVALID',
      'recordId: that refund failed at the payment provider, so there is nothing to decide'
    );
  }
  const lot = await tx.billingLot.findUnique({
    where: { paymentId: record.paymentId },
    select: { id: true },
  });
  const credits = (await packCreditsOf(tx, [record.paymentId], ledger.now)).get(record.paymentId);
  const kind = record.kind;
  const movement = new Movement();
  const entryIds: string[] = [];
  let removed = 0n;
  const requested = decision.action === 'remove' ? decision.micros : 0n;
  if (decision.action === 'remove' && lot !== null && credits !== undefined) {
    // Never past what is removable: expired credits, and credits already
    // removed for this payment, are never removed again.
    const want = requested < credits.removableMicros ? requested : credits.removableMicros;
    const fields = {
      reason: `${kind === 'REFUND' ? 'refund' : 'dispute'} ${record.id}: ${reason}`,
    };
    const fromLot = await ledger.takeFromLot(lot.id, kind, want, movement, fields);
    if (fromLot.entry) entryIds.push(fromLot.entry.id);
    removed = fromLot.takenMicros;
    let rest = want - removed;
    if (rest > 0n && decision.reach === 'balance') {
      // The org's other credits, never below zero.
      const available = atLeastZero(ledger.balanceMicros);
      if (rest > available) rest = available;
    }
    if (rest > 0n && decision.reach !== 'pack') {
      const drawn = await ledger.draw(kind, rest, fields, {}, movement);
      entryIds.push(...drawn.map((entry) => entry.id));
      removed += rest;
    }
  }
  const decidedAt = ledger.now;
  const updated = await tx.billingPaymentReversal.updateMany({
    where: { id: record.id, decidedAt: null },
    data: {
      decidedAt,
      decidedBy: DECIDER[decider.kind],
      decisionReason: reason,
      requestedMicros: requested,
      removedMicros: removed,
      reach: decision.action === 'remove' ? REACH[decision.reach] : null,
      movementId: entryIds.length > 0 ? movement.id : null,
    },
  });
  if (updated.count !== 1) {
    throw new BalanceError('ALREADY_DECIDED', 'That refund’s credits were already decided');
  }
  await tx.aiAdminAuditLog.create({
    data: adminAuditLogData({
      userId: decider.kind === 'rule' ? null : (decider.userId ?? null),
      action: REFUND_DECIDED_AUDIT_ACTION,
      entityType: 'org',
      entityId: ledger.orgId,
      // The org's balance changed, which staff may do from outside it (t-1005).
      actingOrgId: ledger.orgId,
      metadata: {
        recordId: record.id,
        paymentId: record.paymentId,
        kind,
        decidedBy: decider.kind,
        ...(decider.kind === 'app' ? { appActor: decider.name } : {}),
        action: decision.action,
        ...(decision.action === 'remove' ? { reach: decision.reach } : {}),
        requestedMicros: requested.toString(),
        removedMicros: removed.toString(),
        reason,
      },
      clientIp: decider.kind === 'rule' ? null : (decider.clientIp ?? null),
    }),
  });
  return {
    recordId: record.id,
    removedMicros: removed,
    entryIds,
    balanceAfterMicros: ledger.balanceMicros,
  };
}

/** {@link withAccountLock}, answering ORG_NOT_FOUND for an org erased meanwhile. */
async function locked<T>(orgId: string, fn: (ledger: LockedLedger) => Promise<T>): Promise<T> {
  try {
    return await withAccountLock(orgId, fn);
  } catch (error) {
    if (error instanceof AccountOrgMissingError) {
      throw new BalanceError('ORG_NOT_FOUND', 'Organisation not found');
    }
    throw error;
  }
}

/** What {@link decideRefund} is given. */
export interface DecideRefundInput {
  /** Remove this many (cut to what is removable, reaching as far as `reach`), or nothing. */
  decision: { action: 'remove'; micros: bigint; reach: RemovalReach } | { action: 'keep' };
  /** Why, as a person reads it in the audit log and on the record. At most 500 characters. */
  reason: string;
  actor: RefundActor;
}

/**
 * Decide what one refund or lost dispute does to the org's credits, once
 * (§144 t-1239): remove N credits (cut to what is removable: never expired
 * credits, never credits already removed for the payment) or nothing. Writes
 * the `REFUND` or `DISPUTE` ledger entries, the decision on the record and
 * an admin audit row in one transaction under the org's account row.
 *
 * Refused: `NOT_PREPAID` while the app does not charge for AI use;
 * `NOT_FOUND` for a record that is not this org's; `ALREADY_DECIDED` once
 * decided (by anyone, the rule included); `INVALID` for a refund that failed
 * at the provider before it was decided, while a failed refund of the same
 * payment that removed credits is not settled (t-1243), or a reason empty or
 * too long.
 */
export async function decideRefund(
  orgId: string,
  recordId: string,
  input: DecideRefundInput
): Promise<RefundDecided> {
  if (!prepaidCharging()) {
    throw new BalanceError('NOT_PREPAID', 'AI charging is off: the app does not charge for AI use');
  }
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) {
    throw new BalanceError('INVALID', 'reason: give a reason of 1 to 500 characters');
  }
  if (input.decision.action === 'remove' && input.decision.micros <= 0n) {
    throw new BalanceError(
      'INVALID',
      'micros: a removal is more than zero; to remove nothing, keep'
    );
  }
  return locked(orgId, async (ledger) => {
    const record = await ledger.tx.billingPaymentReversal.findFirst({
      where: { id: recordId, orgId },
      select: RECORD_SELECT,
    });
    if (!record) throw new BalanceError('NOT_FOUND', 'That refund record was not found');
    // Staff give a failed refund's credits back first, then decide the new
    // record (t-1243): decided first, it would remove nothing against credits
    // later given back.
    if (record.decidedAt === null && record.failedAt === null) {
      const unsettled = await ledger.tx.billingPaymentReversal.findFirst({
        where: {
          paymentId: record.paymentId,
          failedAt: { not: null },
          failureSettledAt: null,
          removedMicros: { gt: 0n },
        },
        select: { id: true },
      });
      if (unsettled) {
        throw new BalanceError(
          'INVALID',
          'recordId: a failed refund of this payment removed credits and is not settled; settle it first'
        );
      }
    }
    return decideLocked(ledger, record, input.decision, reason, input.actor);
  });
}

/** What {@link settleFailedRefund} is given. */
export interface SettleFailedRefundInput {
  /** Give back this many credits (at most what was removed for it), or zero to leave the balance alone. */
  giveBackMicros: bigint;
  reason: string;
  actor: RefundActor;
}

/** What settling a failed refund did. */
export interface FailedRefundSettled {
  recordId: string;
  givenBackMicros: bigint;
  lotId: string | null;
  entryIds: string[];
  balanceAfterMicros: bigint;
}

/**
 * Settle a refund that failed at the provider after credits were removed for
 * it (§144 t-1239, carrying t-1232): give back up to what was removed, as an
 * `ADJUSTMENT` lot, or nothing, leaving the balance alone. Once; audited in
 * the same transaction. `NOT_FOUND` for a record of this org that did not
 * fail after a removal, or was already settled.
 */
export async function settleFailedRefund(
  orgId: string,
  recordId: string,
  input: SettleFailedRefundInput
): Promise<FailedRefundSettled> {
  if (!prepaidCharging()) {
    throw new BalanceError('NOT_PREPAID', 'AI charging is off: the app does not charge for AI use');
  }
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 500) {
    throw new BalanceError('INVALID', 'reason: give a reason of 1 to 500 characters');
  }
  if (input.giveBackMicros < 0n) {
    throw new BalanceError('INVALID', 'giveBackMicros: give back zero or more');
  }
  return locked(orgId, async (ledger) => {
    const tx = ledger.tx;
    const record = await tx.billingPaymentReversal.findFirst({
      where: {
        id: recordId,
        orgId,
        failedAt: { not: null },
        failureSettledAt: null,
        removedMicros: { gt: 0n },
      },
      select: RECORD_SELECT,
    });
    if (!record || record.removedMicros === null) {
      throw new BalanceError('NOT_FOUND', 'That refund has no failure waiting to be settled');
    }
    if (input.giveBackMicros > record.removedMicros) {
      throw new BalanceError(
        'INVALID',
        `giveBackMicros: at most what was removed for it (${record.removedMicros.toString()} micros)`
      );
    }
    if (ledger.balanceMicros + input.giveBackMicros > MAX_BALANCE_MICROS) {
      throw new BalanceError(
        'INVALID',
        `giveBackMicros: the balance may hold at most ${MAX_BALANCE_MICROS.toString()} micros`
      );
    }
    let lotId: string | null = null;
    const entryIds: string[] = [];
    if (input.giveBackMicros > 0n) {
      const credited = await ledger.credit(
        'ADJUSTMENT',
        'ADJUSTMENT',
        input.giveBackMicros,
        { reason },
        { reason }
      );
      lotId = credited.lotId;
      entryIds.push(...credited.entries.map((entry) => entry.id));
    }
    const updated = await tx.billingPaymentReversal.updateMany({
      where: { id: record.id, failureSettledAt: null },
      data: { failureSettledAt: ledger.now, givenBackMicros: input.giveBackMicros },
    });
    if (updated.count !== 1) {
      throw new BalanceError('NOT_FOUND', 'That refund has no failure waiting to be settled');
    }
    const actor = input.actor;
    await tx.aiAdminAuditLog.create({
      data: adminAuditLogData({
        userId: actor.userId ?? null,
        action: REFUND_FAILURE_SETTLED_AUDIT_ACTION,
        entityType: 'org',
        entityId: orgId,
        actingOrgId: orgId,
        metadata: {
          recordId: record.id,
          paymentId: record.paymentId,
          decidedBy: actor.kind,
          ...(actor.kind === 'app' ? { appActor: actor.name } : {}),
          removedMicros: record.removedMicros.toString(),
          givenBackMicros: input.giveBackMicros.toString(),
          reason,
        },
        clientIp: actor.clientIp ?? null,
      }),
    });
    return {
      recordId: record.id,
      givenBackMicros: input.giveBackMicros,
      lotId,
      entryIds,
      balanceAfterMicros: ledger.balanceMicros,
    };
  });
}

/** A record to make, before it is made. */
interface NewRecord {
  kind: BillingReversalKind;
  key: string;
  providerRef: string | null;
  amountMinor: bigint;
  reason: string | null;
  note: string | null;
}

/** The payment as {@link syncReversals} needs it. */
export interface PaymentForReversals {
  id: string;
  orgId: string;
  packKey: string;
  currency: string;
}

/** What {@link syncReversals} did. */
export interface ReversalsSynced {
  /** Records made, records marked failed, and records the rule decided. */
  created: number;
  failed: number;
  decided: number;
  /** What the rule's decisions removed, in micros. */
  removedMicros: bigint;
}

/**
 * The records a provider's state calls for that the payment does not hold
 * yet, and the held records whose refund the provider now reports failed.
 * Pure. With single refunds listed, one record per standing refund by its
 * reference (one already failed when first seen took nothing and makes
 * none). With only a running total, one record per rise, and a fall marks
 * the newest standing records failed until what stands is no more than the
 * total (a rise after that is a new record). A lost dispute makes one
 * record, of what was paid less what was refunded.
 */
export function planReversals(
  held: readonly Pick<RecordRow, 'id' | 'kind' | 'key' | 'amountMinor' | 'failedAt'>[],
  payment: Pick<ProviderPayment, 'refunds' | 'refundedMinor' | 'amountMinor' | 'dispute'>
): { create: NewRecord[]; fail: string[] } {
  const create: NewRecord[] = [];
  const fail: string[] = [];
  const byKey = new Map(held.map((record) => [record.key, record]));
  const refundedMinor =
    payment.refundedMinor < payment.amountMinor ? payment.refundedMinor : payment.amountMinor;
  if (payment.refunds !== undefined) {
    // Records an earlier sync made from the running total, before the
    // provider listed its refunds, already stand for that much refunded: a
    // listed refund they cover makes no second record (review round 2).
    let covered = held
      .filter((record) => record.key.startsWith('total:') && record.failedAt === null)
      .reduce((sum, record) => sum + record.amountMinor, 0n);
    for (const refund of payment.refunds) {
      const key = `refund:${refund.ref}`;
      const record = byKey.get(key);
      if (record === undefined) {
        if (
          refund.status === 'standing' &&
          refund.amountMinor > 0n &&
          covered >= refund.amountMinor
        ) {
          covered -= refund.amountMinor;
        } else if (refund.status === 'standing' && refund.amountMinor > 0n) {
          create.push({
            kind: 'REFUND',
            key,
            providerRef: refund.ref,
            amountMinor: refund.amountMinor,
            reason: refund.reason,
            note: refund.note,
          });
          byKey.set(key, {
            id: '',
            kind: 'REFUND',
            key,
            amountMinor: refund.amountMinor,
            failedAt: null,
          });
        }
      } else if (refund.status === 'failed' && record.failedAt === null) {
        fail.push(record.id);
      }
    }
  } else {
    const refunds = held.filter((record) => record.kind === 'REFUND');
    const standingRecords = refunds.filter((record) => record.failedAt === null);
    let standing = standingRecords.reduce((sum, record) => sum + record.amountMinor, 0n);
    const totals = [...standingRecords].reverse().filter((r) => r.key.startsWith('total:'));
    const markFailed = (record: (typeof totals)[number]) => {
      fail.push(record.id);
      standing -= record.amountMinor;
    };
    if (standing > refundedMinor) {
      // The record that fits the fall exactly, else the newest that fit
      // within it, else the newest (review round 2): a refund that failed is
      // most likely the one whose amount went.
      const drop = standing - refundedMinor;
      const exact = totals.find((record) => record.amountMinor === drop);
      if (exact) markFailed(exact);
      for (const record of totals) {
        if (standing <= refundedMinor) break;
        if (!fail.includes(record.id) && record.amountMinor <= standing - refundedMinor) {
          markFailed(record);
        }
      }
      for (const record of totals) {
        if (standing <= refundedMinor) break;
        if (!fail.includes(record.id)) markFailed(record);
      }
    }
    // What stands short of the total is a new refund, in the same report as
    // a fall too (review round 3): waiting for another report could leave it
    // unrecorded.
    if (refundedMinor > standing) {
      const made = refunds.filter((record) => record.key.startsWith('total:')).length;
      create.push({
        kind: 'REFUND',
        key: `total:${made + 1}`,
        providerRef: null,
        amountMinor: refundedMinor - standing,
        reason: null,
        note: null,
      });
    }
  }
  if (payment.dispute === 'lost' && !byKey.has('dispute')) {
    create.push({
      kind: 'DISPUTE',
      key: 'dispute',
      providerRef: null,
      amountMinor: atLeastZero(payment.amountMinor - refundedMinor),
      reason: null,
      note: null,
    });
  }
  return { create, fail };
}

/**
 * How long the app's rule may take, over every record one reconcile asks
 * about, before the rest are left for a person.
 * It runs inside the webhook's transaction under the account row, whose
 * timeout would otherwise roll back the whole reconcile, a paid pack's lot
 * included (review round 1).
 */
export const RULE_TIMEOUT_MS = 5_000;

class RuleTimeout extends Error {
  constructor() {
    super('the rule did not answer in the time left');
  }
}

/** Ask the app's rule, leaving it for a person when it throws, takes too long or answers something else. */
async function askRule(facts: RefundFacts, deadline: number): Promise<RefundDecision> {
  const rule = refundDecisionOf(aiCharging());
  const left = deadline - Date.now();
  if (left <= 0) {
    logger.error('billing: no time was left to ask the app’s refund rule; left for a person', {
      orgId: facts.orgId,
      recordId: facts.recordId,
    });
    return { action: 'ask' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answered = await Promise.race([
      Promise.resolve().then(() => rule(facts)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new RuleTimeout()), left);
      }),
    ]);
    const answer = checkDecision(answered);
    if (answer !== null) return answer;
    logger.error(
      'billing: the app’s refund rule answered something other than remove, keep or ask; left for a person',
      {
        orgId: facts.orgId,
        recordId: facts.recordId,
      }
    );
  } catch (error) {
    logger.error('billing: the app’s refund rule threw; left for a person', {
      orgId: facts.orgId,
      recordId: facts.recordId,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    clearTimeout(timer);
  }
  return { action: 'ask' };
}

/**
 * Bring a paid payment's records up to the provider's state, under the
 * caller's account lock (`reconcilePayment`'s): mark the refunds the
 * provider now reports failed, make the records it calls for, and on each
 * new one ask the app's rule and apply its answer. Idempotent on the
 * provider's state: a replayed or reordered event finds every record made
 * and every decision taken.
 */
export async function syncReversals(
  ledger: LockedLedger,
  input: {
    payment: PaymentForReversals;
    provider: Pick<ProviderPayment, 'refunds' | 'refundedMinor' | 'amountMinor' | 'dispute'>;
  }
): Promise<ReversalsSynced> {
  const tx = ledger.tx;
  const { payment, provider } = input;
  const held = await tx.billingPaymentReversal.findMany({
    where: { paymentId: payment.id },
    orderBy: [{ learnedAt: 'asc' }, { id: 'asc' }],
    select: RECORD_SELECT,
  });
  const plan = planReversals(held, provider);
  // One time limit for every record this sync asks about, so several slow
  // answers cannot add up past the transaction's own timeout (review round 2).
  const deadline = Date.now() + RULE_TIMEOUT_MS;
  const result: ReversalsSynced = { created: 0, failed: 0, decided: 0, removedMicros: 0n };
  for (const id of plan.fail) {
    const record = held.find((row) => row.id === id);
    await tx.billingPaymentReversal.update({ where: { id }, data: { failedAt: ledger.now } });
    result.failed += 1;
    if (record?.removedMicros && record.removedMicros > 0n) {
      logger.warn('billing: a refund failed at the provider after credits were removed for it', {
        orgId: payment.orgId,
        paymentId: payment.id,
        recordId: id,
        removedMicros: record.removedMicros.toString(),
      });
    }
  }
  const refundedMinor =
    provider.refundedMinor < provider.amountMinor ? provider.refundedMinor : provider.amountMinor;
  // A refund that failed after credits were removed for it still counts them
  // until staff settle it, so a rule asked now would decide against credits
  // that may be given back. While one waits, a new record is left for a
  // person: staff give back first, then decide it (t-1243's call).
  const unsettledFailure = held.some(
    (record) =>
      (record.failedAt !== null || plan.fail.includes(record.id)) &&
      record.failureSettledAt === null &&
      (record.removedMicros ?? 0n) > 0n
  );
  for (const next of plan.create) {
    const record = await tx.billingPaymentReversal.create({
      data: {
        ...next,
        currency: payment.currency,
        learnedAt: ledger.now,
        paymentId: payment.id,
        orgId: payment.orgId,
      },
      select: RECORD_SELECT,
    });
    result.created += 1;
    if (next.kind === 'DISPUTE') {
      await tx.billingPayment.update({
        where: { id: payment.id },
        data: { disputeAppliedAt: ledger.now },
      });
    }
    if (unsettledFailure) {
      logger.info(
        'billing: a new refund or lost dispute waits for a person: a failed refund is unsettled',
        {
          orgId: payment.orgId,
          paymentId: payment.id,
          recordId: record.id,
          kind: next.kind,
        }
      );
      continue;
    }
    const credits = (await packCreditsOf(tx, [payment.id], ledger.now)).get(payment.id);
    if (credits === undefined) continue;
    const decision = await askRule(
      {
        recordId: record.id,
        orgId: payment.orgId,
        paymentId: payment.id,
        packKey: payment.packKey,
        kind: next.kind === 'REFUND' ? 'refund' : 'dispute',
        currency: payment.currency,
        paidMinor: provider.amountMinor,
        refundedMinor,
        amountMinor: next.amountMinor,
        reason: next.reason,
        note: next.note,
        credits,
      },
      deadline
    );
    if (decision.action === 'ask') {
      logger.info('billing: a refund or lost dispute waits for a person to decide its credits', {
        orgId: payment.orgId,
        paymentId: payment.id,
        recordId: record.id,
        kind: next.kind,
      });
      continue;
    }
    const decided = await decideLocked(
      ledger,
      record,
      decision,
      decision.reason ?? 'the app’s refund rule',
      { kind: 'rule' }
    );
    result.decided += 1;
    result.removedMicros += decided.removedMicros;
  }
  return result;
}

/** One record waiting on staff, as the staff balance read carries it. */
export interface StaffRefundRecord {
  id: string;
  kind: BillingReversalKind;
  amountMinor: bigint;
  currency: string;
  reason: string | null;
  note: string | null;
  learnedAt: Date;
  /** Set when the refund failed at the provider after `removedMicros` were removed for it. */
  failedAt: Date | null;
  removedMicros: bigint | null;
  payment: {
    id: string;
    packKey: string;
    topUp: boolean;
    currency: string;
    amountMinor: bigint | null;
  };
  /** The pack's credits now; null when the payment has no lot. */
  credits: PackCredits | null;
}

/**
 * What waits on staff for one org (§144 t-1239), oldest first, at most
 * {@link MAX_LISTED_RECORDS}: each undecided record, and each refund that
 * failed after credits were removed for it and is not yet settled. Read by
 * the staff balance read, inside its org scope, so the page makes no new
 * request.
 */
export async function staffRefundRecords(
  orgId: string,
  now: Date = new Date()
): Promise<StaffRefundRecord[]> {
  const rows = await prisma.billingPaymentReversal.findMany({
    where: {
      orgId,
      OR: [
        { decidedAt: null, failedAt: null },
        { failedAt: { not: null }, failureSettledAt: null, removedMicros: { gt: 0n } },
      ],
    },
    orderBy: [{ learnedAt: 'asc' }, { id: 'asc' }],
    take: MAX_LISTED_RECORDS,
    select: {
      ...RECORD_SELECT,
      payment: {
        select: { id: true, packKey: true, topUp: true, currency: true, amountMinor: true },
      },
    },
  });
  if (rows.length === 0) return [];
  const credits = await packCreditsOf(prisma, [...new Set(rows.map((row) => row.paymentId))], now);
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    amountMinor: row.amountMinor,
    currency: row.currency,
    reason: row.reason,
    note: row.note,
    learnedAt: row.learnedAt,
    failedAt: row.failedAt,
    removedMicros: row.removedMicros,
    payment: row.payment,
    credits: credits.get(row.paymentId) ?? null,
  }));
}

/** An org named by config health. */
export interface OrgWithRefundRecords {
  orgId: string;
  orgName: string;
}

async function orgsWhere(
  label: string,
  where: Prisma.BillingPaymentReversalWhereInput
): Promise<OrgWithRefundRecords[]> {
  const read = () =>
    prisma.billingPaymentReversal.findMany({
      where: { ...where, orgId: { not: null } },
      orderBy: [{ learnedAt: 'asc' }, { id: 'asc' }],
      distinct: ['orgId'],
      take: MAX_LISTED_RECORDS,
      select: { orgId: true, org: { select: { name: true } } },
    });
  const rows = isMultiTenant() ? await runAsSystem(label, read) : await read();
  // Distinct again here: Prisma may apply `distinct` after the page is read.
  const seen = new Map<string, string>();
  for (const row of rows) {
    if (row.orgId !== null && row.org !== null && !seen.has(row.orgId)) {
      seen.set(row.orgId, row.org.name);
    }
  }
  return [...seen].map(([orgId, orgName]) => ({ orgId, orgName }));
}

/**
 * Orgs with a refund or lost dispute left undecided for more than a day
 * (§144 t-1239), by id and name only, oldest first, at most 100: config
 * health's presence check. Amounts are on the org's staff page.
 */
export function orgsWithUndecidedRefunds(now: Date = new Date()): Promise<OrgWithRefundRecords[]> {
  return orgsWhere('billing: orgs with a refund left undecided', {
    decidedAt: null,
    failedAt: null,
    learnedAt: { lt: new Date(now.getTime() - UNDECIDED_ALERT_MS) },
  });
}

/**
 * Orgs with a refund that failed at the provider after credits were removed
 * for it, not yet settled by staff (t-1232, now on the record): config
 * health's presence check.
 */
export function orgsWithFailedRefunds(): Promise<OrgWithRefundRecords[]> {
  return orgsWhere('billing: orgs with a refund that failed after credits were removed', {
    failedAt: { not: null },
    failureSettledAt: null,
    removedMicros: { gt: 0n },
  });
}
