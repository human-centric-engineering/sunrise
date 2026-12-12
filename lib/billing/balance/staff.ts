/**
 * What platform staff do to an org's balance by hand, and the two reads of it
 * (§144 t-1216, `.context/billing/prepaid-balances.md#grants-adjustments-and-offline-purchases`).
 *
 * | Act                 | Makes                                                                     |
 * | ------------------- | ------------------------------------------------------------------------- |
 * | A grant             | A lot with no money value, and a GRANT entry                              |
 * | An offline purchase | A lot with the amount, money value, currency and reference staff give     |
 * | An adjustment up    | A lot with no money value, and an ADJUSTMENT entry                        |
 * | An adjustment down  | ADJUSTMENT entries drawing from lots in debit order, never past zero      |
 *
 * A pack's refund that failed at the provider after its credits were taken
 * (t-1232) is resolved here too: an adjustment up naming the payment gives
 * the credits back, or {@link settleRefundFailure} records that it was
 * settled another way. Either clears the payment's mark.
 *
 * An AI charge that failed and waits to be charged (t-1233) is written off
 * here ({@link writeOffWaitingCharges}): a zero USAGE entry whose
 * `notCharged` is `written_off`, so the sweep never retries it. Or staff try
 * it again at once ({@link retryWaitingCharges}, t-1237), whatever the org's
 * status now.
 *
 * The routes audit each act (`logAdminAction`) and refuse it from outside the
 * install org; this module moves the balance and answers what it did.
 *
 * **Two reads.** {@link staffBalanceView} is everything, pricing included.
 * {@link orgBalanceView} is what the org's OWNER and ADMIN see, and never
 * carries vendor cost, a markup, a tier's rate or `microsPerUsd` (owner
 * ruling, 2026-12-06): an entry shows its kind, amount, the balance after it,
 * a label and when.
 */

import type { BillingEntryKind, BillingLotKind, Prisma } from '@prisma/client';

import { displayOf, type AiCharging, type BillingPageSection } from '@/lib/billing/ai-charging';
import { unitWorthMinor } from '@/lib/billing/balance/amounts';
import {
  chargeCostRow,
  failureCodeOf,
  owedRow,
  recordChargeFailure,
  type ChargeOutcome,
} from '@/lib/billing/balance/charge';
import { BalanceError, MAX_BALANCE_MICROS } from '@/lib/billing/balance/debit';
import { isBelowReserve, isExemptOrg, prepaidCharging } from '@/lib/billing/balance/gate';
import {
  AccountOrgMissingError,
  withAccountLock,
  type LockedLedger,
  type WrittenEntry,
} from '@/lib/billing/balance/ledger';
import { orgCurrency } from '@/lib/billing/balance/packs';
import { aiCharging } from '@/lib/billing/plans';
import { resolveOrgPricing } from '@/lib/billing/price-book';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { runAsOrg } from '@/lib/tenancy/context';

function requirePrepaid() {
  const charging = prepaidCharging();
  if (!charging) {
    throw new BalanceError(
      'NOT_PREPAID',
      aiCharging()
        ? 'The app bills AI use after the period (postpaid), so there is no balance to change'
        : 'AI charging is off: the app chose no way to charge'
    );
  }
  return charging;
}

async function requireOrg(orgId: string): Promise<void> {
  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) throw new BalanceError('ORG_NOT_FOUND', 'Organisation not found');
}

/** What a staff act answers: the lot it made (if any), its entries and the balance after. */
export interface StaffActResult {
  lotId: string | null;
  entryIds: string[];
  balanceAfterMicros: bigint;
  /** A refund failure this act resolved (t-1232): the payment and the share its mark held. */
  refundFailure?: { paymentId: string; micros: bigint };
  /** The cost rows whose waiting charges this act wrote off (t-1233). */
  writtenOff?: string[];
  /** What trying each waiting charge again did (t-1237), in the order named. */
  retried?: WaitingChargeRetry[];
}

/**
 * What staff trying one waiting AI charge again did (t-1237): charged, with
 * what it took in micros of the balance's unit (under postpaid, of the
 * currency); already charged by the sweep; settled with nothing to charge;
 * or failed again, with the error's class or code, never its message.
 */
export type WaitingChargeRetry =
  | { costLogId: string; outcome: 'charged'; amountMicros: bigint }
  | { costLogId: string; outcome: 'already_charged' }
  /** Staff wrote it off between the waiting check and the charge (review round 1). */
  | { costLogId: string; outcome: 'written_off' }
  | { costLogId: string; outcome: 'not_charged' }
  | { costLogId: string; outcome: 'failed'; code: string };

/**
 * Clear a payment's mark for a refund that failed at the provider (t-1232),
 * inside the caller's account lock, so the webhook's reconcile (which takes
 * the same row) sees it cleared or not at all. Giving the credits back takes
 * the share out of what the refunds account for, so a retry that later
 * succeeds takes it again; settling another way counts it as refunded.
 * `NOT_FOUND` when the org's payment carries no mark.
 */
async function clearRefundFailure(
  tx: Prisma.TransactionClient,
  orgId: string,
  paymentId: string,
  how: 'credited' | 'settled',
  expectedMicros: bigint
): Promise<{ paymentId: string; micros: bigint }> {
  const row = await tx.billingPayment.findFirst({
    where: { id: paymentId, orgId, refundFailedMicros: { not: null } },
    select: { refundFailedMicros: true },
  });
  if (!row || row.refundFailedMicros === null) {
    throw new BalanceError('NOT_FOUND', 'That payment has no failed refund to resolve');
  }
  // Staff decided on the mark they saw: one that changed since is refused,
  // not cleared unseen (review round 2).
  if (row.refundFailedMicros !== expectedMicros) {
    throw new BalanceError(
      'INVALID',
      'refundFailureMicros: the failed refund changed since the page was loaded; reload it'
    );
  }
  const micros = row.refundFailedMicros;
  await tx.billingPayment.update({
    where: { id: paymentId },
    data: {
      refundFailedMicros: null,
      refundFailedMinor: null,
      refundFailedAt: null,
      ...(how === 'credited'
        ? { refundedMicros: { decrement: micros } }
        : { otherRefundMicros: { increment: micros } }),
    },
  });
  return { paymentId, micros };
}

/** Refuse an amount coming in that would take the balance past what it may hold. */
function refuseOverMaximum(balanceMicros: bigint, amountMicros: bigint): void {
  if (balanceMicros + amountMicros > MAX_BALANCE_MICROS) {
    throw new BalanceError(
      'INVALID',
      `amountMicros: the balance may hold at most ${MAX_BALANCE_MICROS.toString()} micros`
    );
  }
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

function resultOf(lotId: string | null, entries: WrittenEntry[], balance: bigint): StaffActResult {
  return { lotId, entryIds: entries.map((e) => e.id), balanceAfterMicros: balance };
}

/** Give balance away: a lot with no money value, expiring when staff say or never. */
export async function grantBalance(
  orgId: string,
  input: { amountMicros: bigint; reason: string; expiresAt?: Date | null }
): Promise<StaffActResult> {
  requirePrepaid();
  await requireOrg(orgId);
  return locked(orgId, async (ledger) => {
    refuseOverMaximum(ledger.balanceMicros, input.amountMicros);
    const { lotId, entries } = await ledger.credit(
      'GRANT',
      'GRANT',
      input.amountMicros,
      { reason: input.reason, expiresAt: input.expiresAt ?? null },
      { reason: input.reason }
    );
    return resultOf(lotId, entries, ledger.balanceMicros);
  });
}

/**
 * Correct the balance. Up: a lot with no money value. Down: ADJUSTMENT
 * entries drawing from lots in debit order, refused (`INVALID`) past what
 * the org can spend, so a correction never makes a shortfall.
 */
export async function adjustBalance(
  orgId: string,
  input: {
    amountMicros: bigint;
    reason: string;
    /** With the mark's micros as staff saw it (t-1232). */
    refundFailurePaymentId?: string;
    refundFailureMicros?: bigint;
  }
): Promise<StaffActResult> {
  requirePrepaid();
  await requireOrg(orgId);
  const paymentId = input.refundFailurePaymentId;
  const markMicros = input.refundFailureMicros;
  if ((paymentId === undefined) !== (markMicros === undefined)) {
    throw new BalanceError(
      'INVALID',
      'refundFailureMicros: give both the payment and the mark it holds, or neither'
    );
  }
  if (paymentId !== undefined && input.amountMicros <= 0n) {
    throw new BalanceError(
      'INVALID',
      'amountMicros: giving back the credits a failed refund took is an adjustment up'
    );
  }
  return locked(orgId, async (ledger) => {
    if (input.amountMicros > 0n) {
      refuseOverMaximum(ledger.balanceMicros, input.amountMicros);
      // The mark first, so a payment with none refuses before anything moves (t-1232).
      const refundFailure =
        paymentId === undefined || markMicros === undefined
          ? undefined
          : await clearRefundFailure(ledger.tx, orgId, paymentId, 'credited', markMicros);
      const { lotId, entries } = await ledger.credit(
        'ADJUSTMENT',
        'ADJUSTMENT',
        input.amountMicros,
        { reason: input.reason },
        { reason: input.reason }
      );
      return {
        ...resultOf(lotId, entries, ledger.balanceMicros),
        ...(refundFailure ? { refundFailure } : {}),
      };
    }
    const down = -input.amountMicros;
    if (down > ledger.balanceMicros) {
      throw new BalanceError(
        'INVALID',
        `An adjustment down may take at most the balance (${ledger.balanceMicros.toString()} micros)`
      );
    }
    const entries = await ledger.draw('ADJUSTMENT', down, { reason: input.reason });
    return resultOf(null, entries, ledger.balanceMicros);
  });
}

/**
 * Mark a pack's failed refund settled another way (t-1232): the operator
 * paid the customer by other means, so the credits stay taken. No ledger
 * entry; the mark clears and the share counts as refunded.
 */
export async function settleRefundFailure(
  orgId: string,
  input: { paymentId: string; reason: string; refundFailureMicros: bigint }
): Promise<StaffActResult> {
  requirePrepaid();
  await requireOrg(orgId);
  return locked(orgId, async (ledger) => {
    const refundFailure = await clearRefundFailure(
      ledger.tx,
      orgId,
      input.paymentId,
      'settled',
      input.refundFailureMicros
    );
    return { ...resultOf(null, [], ledger.balanceMicros), refundFailure };
  });
}

/** The `notCharged` reason of a waiting charge staff wrote off (t-1233). */
export const WRITTEN_OFF = 'written_off';

/** The most waiting charges one write-off takes: as many as the staff read lists. */
export const MAX_WRITE_OFF = 100;

/**
 * Write off AI charges that failed and are waiting (t-1233): for each cost
 * row, a USAGE entry of zero whose `notCharged` is `written_off` and whose
 * reason is staff's, and its `FailedAiCharge` deleted, so the sweep never
 * retries it and the ledger's CSV shows it. Under any way to charge, since a
 * postpaid org's charges wait too.
 *
 * Staff decide on the charges they saw: under the account row (which the
 * sweep's charge also takes), every one must still be waiting, or nothing is
 * written off and the act is refused, so a charge that went through meanwhile
 * is never written off unseen, and one that arrived meanwhile is not taken.
 */
export async function writeOffWaitingCharges(
  orgId: string,
  input: { costLogIds: readonly string[]; reason: string }
): Promise<StaffActResult> {
  if (!aiCharging()) {
    throw new BalanceError('NOT_PREPAID', 'AI charging is off: the app chose no way to charge');
  }
  await requireOrg(orgId);
  const ids = [...new Set(input.costLogIds)];
  if (ids.length === 0 || ids.length > MAX_WRITE_OFF) {
    throw new BalanceError('INVALID', `costLogIds: from 1 to ${MAX_WRITE_OFF} waiting charges`);
  }
  return locked(orgId, async (ledger) => {
    const records = await ledger.tx.failedAiCharge.findMany({
      where: { orgId, costLogId: { in: ids } },
      select: {
        costLogId: true,
        operation: true,
        activityKey: true,
        ownKey: true,
        occurredAt: true,
      },
    });
    const charged = await ledger.tx.billingLedgerEntry.findMany({
      where: { costLogId: { in: ids }, part: 0 },
      select: { costLogId: true },
    });
    if (records.length !== ids.length || charged.length > 0) {
      throw new BalanceError(
        'INVALID',
        'costLogIds: a charge is no longer waiting (it was charged or written off since the page was loaded); reload it'
      );
    }
    const byId = new Map(records.map((record) => [record.costLogId, record]));
    const entryIds: string[] = [];
    for (const costLogId of ids) {
      const record = byId.get(costLogId);
      if (!record) continue;
      const entry = await ledger.record('USAGE', 0n, {
        costLogId,
        operation: record.operation,
        activityKey: record.activityKey,
        ownKey: record.ownKey,
        notCharged: WRITTEN_OFF,
        reason: input.reason,
        occurredAt: record.occurredAt,
      });
      entryIds.push(entry.id);
    }
    await ledger.tx.failedAiCharge.deleteMany({ where: { orgId, costLogId: { in: ids } } });
    return { lotId: null, entryIds, balanceAfterMicros: ledger.balanceMicros, writtenOff: ids };
  });
}

/** The most waiting charges one retry takes: as many as a write-off. */
export const MAX_RETRY = MAX_WRITE_OFF;

/** The code a retry reports for a charge whose cost row has been pruned (as the sweep records it). */
export const COST_ROW_MISSING = 'cost_row_missing';

/** The outcomes that settle a waiting charge: its record goes, as the sweep's retry pass does. */
const RETRY_SETTLES: ReadonlySet<ChargeOutcome> = new Set<ChargeOutcome>([
  'charged',
  'already_charged',
  'not_charged',
  'no_org',
]);

/**
 * Try AI charges that failed and are waiting again, now (t-1237), and say
 * what happened to each. Under any way to charge, as the write-off is.
 *
 * **Whatever the org's status now.** The use was made while the org was
 * charged (its cost row is `chargeable`, t-1235), so it is owed: an org that
 * is exempt or suspended now, which the sweep does not visit, is charged
 * when staff ask. `chargeCostRow` decides by the row's own mark and asks
 * nothing of the org's present state, so this calls it directly; the sweep
 * and the inline charge are unchanged.
 *
 * Staff decide on the charges they saw: under the account row, every one
 * must still be waiting (its record still there), or none is tried and the
 * act is refused. A charge
 * whose cost row is gone (`cost_row_missing`) cannot be priced, so naming
 * one refuses the act too: it can only be written off. Each charge then
 * takes the account row itself, with the part-0 check under it, so a sweep
 * racing this charges it once and this answers `already_charged`. Under a
 * prepaid way a charge may take the balance below zero, as any late charge
 * can; under postpaid it is billed by the LATE rule.
 *
 * One that goes through (or needs nothing) loses its record; one that fails
 * keeps it, its last failure and code moved, and never brought back if staff
 * wrote it off meanwhile. A write to a record that fails after its charge
 * committed is logged and passed (review round 1): the loop always finishes,
 * so the act is answered and audited with what it charged, and a record left
 * behind is found settled by the sweep or the next retry. One found charged
 * by then is told apart: `written_off` when its part-0 entry is staff's zero
 * write-off, `already_charged` otherwise.
 */
export async function retryWaitingCharges(
  orgId: string,
  input: { costLogIds: readonly string[] },
  now: Date = new Date()
): Promise<StaffActResult> {
  if (!aiCharging()) {
    throw new BalanceError('NOT_PREPAID', 'AI charging is off: the app chose no way to charge');
  }
  await requireOrg(orgId);
  const ids = [...new Set(input.costLogIds)];
  if (ids.length === 0 || ids.length > MAX_RETRY) {
    throw new BalanceError('INVALID', `costLogIds: from 1 to ${MAX_RETRY} waiting charges`);
  }
  await locked(orgId, async (ledger) => {
    const records = await ledger.tx.failedAiCharge.findMany({
      where: { orgId, costLogId: { in: ids } },
      select: { costLogId: true },
    });
    // A record that is still there is still waiting, even when its charge
    // has a part-0 entry (a record whose removal failed after its charge,
    // review round 2): it goes through, is answered already charged or
    // written off, and its record goes, so it cannot stay stuck.
    if (records.length !== ids.length) {
      throw new BalanceError(
        'INVALID',
        'costLogIds: a charge is no longer waiting (it was charged or written off since the page was loaded); reload it'
      );
    }
  });
  const rows = await runAsOrg(orgId, () =>
    prisma.aiCostLog.findMany({ where: { id: { in: ids }, orgId } })
  );
  if (rows.length !== ids.length) {
    throw new BalanceError(
      'INVALID',
      `costLogIds: a charge's cost row is gone (${COST_ROW_MISSING}), so it cannot be tried again; write it off instead`
    );
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const retried: WaitingChargeRetry[] = [];
  const chargedIds: string[] = [];
  const foundIds: string[] = [];
  // A write to a record after its charge: never throws (review round 1).
  const bookkeep = async (costLogId: string, write: () => Promise<unknown>): Promise<void> => {
    try {
      await runAsOrg(orgId, write);
    } catch (error) {
      logger.error('billing: a retried AI charge’s record could not be updated', {
        costLogId,
        orgId,
        code: failureCodeOf(error),
      });
    }
  };
  for (const costLogId of ids) {
    const row = byId.get(costLogId);
    if (!row) continue;
    let outcome: ChargeOutcome;
    try {
      outcome = await chargeCostRow(owedRow(row));
    } catch (error) {
      const code = failureCodeOf(error);
      logger.warn('billing: a waiting AI charge staff retried failed again', {
        costLogId,
        orgId,
        code,
      });
      // Update only: a record written off meanwhile stays written off.
      await recordChargeFailure(row, code, now, { create: false });
      retried.push({ costLogId, outcome: 'failed', code });
      continue;
    }
    if (!RETRY_SETTLES.has(outcome)) {
      // Not charged and not settled (no price book, or charging turned off
      // meanwhile): it keeps waiting, and keeps the error that made it wait,
      // as the sweep's retry pass does (review round 3); staff are told why.
      await bookkeep(costLogId, () =>
        prisma.failedAiCharge.updateMany({
          where: { orgId, costLogId },
          data: { lastFailedAt: now },
        })
      );
      retried.push({ costLogId, outcome: 'failed', code: outcome });
      continue;
    }
    await bookkeep(costLogId, () =>
      prisma.failedAiCharge.deleteMany({ where: { orgId, costLogId } })
    );
    if (outcome === 'charged') {
      chargedIds.push(costLogId);
      retried.push({ costLogId, outcome: 'charged', amountMicros: 0n });
    } else if (outcome === 'already_charged') {
      foundIds.push(costLogId);
      retried.push({ costLogId, outcome: 'already_charged' });
    } else {
      retried.push({ costLogId, outcome: 'not_charged' });
    }
  }
  const { entries, found, account } = await runAsOrg(orgId, async () => ({
    entries:
      chargedIds.length === 0
        ? []
        : await prisma.billingLedgerEntry.findMany({
            where: { orgId, costLogId: { in: chargedIds } },
            select: { id: true, costLogId: true, amountMicros: true },
          }),
    found:
      foundIds.length === 0
        ? []
        : await prisma.billingLedgerEntry.findMany({
            where: { orgId, costLogId: { in: foundIds }, part: 0 },
            select: { costLogId: true, notCharged: true },
          }),
    account: await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: { balanceMicros: true },
    }),
  }));
  const writtenOff = new Set(
    found.flatMap((entry) =>
      entry.costLogId !== null && entry.notCharged === WRITTEN_OFF ? [entry.costLogId] : []
    )
  );
  // What each charge took: its entries' sum, negated (a debit or a record is negative).
  const taken = new Map<string, bigint>();
  for (const entry of entries) {
    if (entry.costLogId === null) continue;
    taken.set(entry.costLogId, (taken.get(entry.costLogId) ?? 0n) - entry.amountMicros);
  }
  return {
    lotId: null,
    entryIds: entries.map((entry) => entry.id),
    balanceAfterMicros: account?.balanceMicros ?? 0n,
    retried: retried.map((item): WaitingChargeRetry => {
      if (item.outcome === 'charged') {
        return { ...item, amountMicros: taken.get(item.costLogId) ?? 0n };
      }
      if (item.outcome === 'already_charged' && writtenOff.has(item.costLogId)) {
        return { costLogId: item.costLogId, outcome: 'written_off' };
      }
      return item;
    }),
  };
}

/**
 * Record a payment made outside the provider: a lot of `amountMicros` worth
 * `moneyValueMinor` in `currency`, which must be the org's billing currency.
 * An account with no currency yet takes this one, if the app bills in it.
 */
export async function recordOfflinePurchase(
  orgId: string,
  input: {
    amountMicros: bigint;
    moneyValueMinor: bigint;
    currency: string;
    reference: string;
    reason?: string | null;
    expiresAt?: Date | null;
  }
): Promise<StaffActResult> {
  const charging = requirePrepaid();
  await requireOrg(orgId);
  if (!charging.currencies.includes(input.currency)) {
    throw new BalanceError(
      'INVALID',
      `currency: the app does not bill in "${input.currency}" (it bills in ${charging.currencies.join(', ')})`
    );
  }
  return locked(orgId, async (ledger) => {
    const held = ledger.account.currency;
    if (held !== null && held !== input.currency) {
      throw new BalanceError(
        'INVALID',
        `currency: this organisation is billed in "${held}", so an offline purchase must be too`
      );
    }
    if (held === null) {
      // The first thing to fix the currency (prepaid-balances.md#currency).
      await ledger.tx.orgBillingAccount.update({
        where: { orgId },
        data: { currency: input.currency },
      });
    }
    refuseOverMaximum(ledger.balanceMicros, input.amountMicros);
    const reason = input.reason ?? null;
    const { lotId, entries } = await ledger.credit(
      'OFFLINE_PURCHASE',
      'OFFLINE_PURCHASE',
      input.amountMicros,
      {
        moneyValueMinor: input.moneyValueMinor,
        currency: input.currency,
        reference: input.reference,
        reason,
        expiresAt: input.expiresAt ?? null,
      },
      { reason }
    );
    return resultOf(lotId, entries, ledger.balanceMicros);
  });
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/** A page of entries: newest first, from before `cursor` (an entry id). */
export interface EntryPage {
  limit: number;
  cursor?: string;
  /** Only entries of these kinds (the staff filter, t-1219); every kind when left out. */
  kinds?: readonly BillingEntryKind[];
}

const LOT_SELECT = {
  id: true,
  kind: true,
  amountMicros: true,
  remainingMicros: true,
  moneyValueMinor: true,
  currency: true,
  expiresAt: true,
  priceBookVersionId: true,
  planKey: true,
  periodStart: true,
  reference: true,
  reason: true,
  createdAt: true,
  // A pack's payment: the pack, what was paid, and whether it was refunded or disputed (t-1219).
  payment: {
    select: {
      id: true,
      packKey: true,
      topUp: true,
      status: true,
      currency: true,
      amountMinor: true,
      taxMinor: true,
      refundedMinor: true,
      dispute: true,
      disputeAppliedAt: true,
      // A refund that failed after its credits were taken, for staff to resolve (t-1232).
      refundFailedMicros: true,
      refundFailedMinor: true,
      refundFailedAt: true,
      updatedAt: true,
    },
  },
} as const;

async function entryPage<S extends Prisma.BillingLedgerEntrySelect>(
  orgId: string,
  page: EntryPage,
  select: S
) {
  const rows = await prisma.billingLedgerEntry.findMany({
    where:
      page.kinds && page.kinds.length > 0 ? { orgId, kind: { in: [...page.kinds] } } : { orgId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: page.limit + 1,
    ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
    select,
  });
  const more = rows.length > page.limit;
  return { rows: more ? rows.slice(0, page.limit) : rows, more };
}

const STAFF_ENTRY_SELECT = {
  id: true,
  kind: true,
  amountMicros: true,
  balanceAfterMicros: true,
  movementId: true,
  part: true,
  lotId: true,
  settledMicros: true,
  costLogId: true,
  activityKey: true,
  operation: true,
  idempotencyKey: true,
  reason: true,
  reversesEntryId: true,
  priceBookVersionId: true,
  ruleKey: true,
  tierKey: true,
  markupBps: true,
  usedFallback: true,
  lateVersion: true,
  ownKey: true,
  notCharged: true,
  occurredAt: true,
  createdAt: true,
} as const;

const WAITING_SELECT = {
  costLogId: true,
  operation: true,
  activityKey: true,
  occurredAt: true,
  firstFailedAt: true,
  lastFailedAt: true,
  lastError: true,
} as const;

/** Everything about an org's balance, for platform staff. */
export interface StaffBalanceView {
  /** How the app charges: under `postpaid` there are no lots and no balance to change. */
  way: 'prepaid_unit' | 'prepaid_money' | 'postpaid';
  unit: { key: string; singular: string; plural: string } | null;
  account: {
    currency: string | null;
    balanceMicros: bigint;
    chargedThrough: Date;
    createdAt: Date;
  } | null;
  /**
   * What the org can spend: the account's balance less lots past their date
   * that no writer has lapsed yet, as the org's own view and the reserve
   * check read it. The account's `balanceMicros` is the raw counter.
   */
  spendableMicros: bigint;
  /** The org's billing currency: its account's, else what it would buy in; null when unknown. */
  currency: string | null;
  /** New work is refused below this balance (prepaid only). */
  reserveMicros: bigint;
  /** Whether the org sees the reason given for a grant (`display.showGrantReason`), for the grant form. */
  orgSeesGrantReason: boolean;
  /** What the balance is worth at the price list's display value; as the org's view, never left out here. */
  worth: { currency: string; unitValueMicros: bigint; amountMinor: bigint } | null;
  lots: Prisma.BillingLotGetPayload<{ select: typeof LOT_SELECT }>[];
  /**
   * AI charges that failed and wait to be charged or written off (t-1233),
   * the longest waiting first, at most {@link MAX_WRITE_OFF}; and how many
   * there are in all. Under every way to charge.
   */
  waitingCharges: (Prisma.FailedAiChargeGetPayload<{ select: typeof WAITING_SELECT }> & {
    /** Its cost row has been pruned (t-1237): it cannot be tried again, only written off. */
    costRowMissing: boolean;
  })[];
  waitingChargesTotal: number;
  /**
   * Why the sweep does not retry the org's waiting charges by itself (t-1237):
   * the app exempts it, or it is suspended, so the sweep does not visit it;
   * null when it does. Only staff end the wait then: retry or write off.
   */
  waitingNotRetried: 'exempt' | 'suspended' | null;
  entries: (Prisma.BillingLedgerEntryGetPayload<{ select: typeof STAFF_ENTRY_SELECT }> & {
    /** What the cost row says the call cost the platform, in US dollars; null when it has none or was pruned. */
    costUsd: string | null;
  })[];
  nextCursor: string | null;
}

/** A balance owed reads as worth nothing, never a negative sum of money (review round 2). */
function nonNegative(micros: bigint): bigint {
  return micros < 0n ? 0n : micros;
}

/** The cost rows' US-dollar totals for these ids, as decimal strings (staff only). */
async function costsOf(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.aiCostLog.findMany({
    where: { id: { in: ids } },
    select: { id: true, totalCostUsd: true },
  });
  // The cost row holds a float; six places is a micro-dollar, as pricing reads it.
  return new Map(rows.map((row) => [row.id, row.totalCostUsd.toFixed(6)]));
}

/**
 * Everything about an org's balance, for platform staff. Under `postpaid`
 * there is no balance: the account (its currency) and the entries, each
 * with how it was priced, are still shown (t-1219).
 */
export async function staffBalanceView(
  orgId: string,
  page: EntryPage,
  now: Date = new Date()
): Promise<StaffBalanceView> {
  await requireOrg(orgId);
  const charging = aiCharging();
  if (!charging)
    throw new BalanceError('NOT_PREPAID', 'AI charging is off: the app chose no way to charge');
  const prepaid = prepaidCharging();
  const shown = prepaid ? await orgPriceListShown(orgId, prepaid, now) : null;
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: {
        currency: true,
        balanceMicros: true,
        chargedThrough: true,
        createdAt: true,
      },
    });
    const lots = prepaid
      ? await prisma.billingLot.findMany({
          where: { orgId },
          orderBy: { createdAt: 'desc' },
          select: LOT_SELECT,
        })
      : [];
    const waitingCharges = await prisma.failedAiCharge.findMany({
      where: { orgId },
      orderBy: [{ firstFailedAt: 'asc' }, { costLogId: 'asc' }],
      take: MAX_WRITE_OFF,
      select: WAITING_SELECT,
    });
    const waitingChargesTotal =
      waitingCharges.length < MAX_WRITE_OFF
        ? waitingCharges.length
        : await prisma.failedAiCharge.count({ where: { orgId } });
    const waiting = await waitingState(charging, orgId, waitingCharges);
    const { rows, more } = await entryPage(orgId, page, STAFF_ENTRY_SELECT);
    const costs = await costsOf(rows.flatMap((row) => (row.costLogId ? [row.costLogId] : [])));
    // What the org can spend, as its own view reads it: lots past their date
    // that no writer has lapsed yet are left out (review round 1).
    const lapsed = prepaid
      ? await prisma.billingLot.aggregate({
          where: { orgId, remainingMicros: { gt: 0n }, expiresAt: { lte: now } },
          _sum: { remainingMicros: true },
        })
      : null;
    const spendableMicros = (account?.balanceMicros ?? 0n) - (lapsed?._sum.remainingMicros ?? 0n);
    // Postpaid prices in the app's first currency until the account has one,
    // as `postpaidCurrency()` does.
    const currency =
      account?.currency ?? (prepaid ? (shown?.currency ?? null) : (charging.currencies[0] ?? null));
    return {
      way: charging.way,
      spendableMicros,
      unit: charging.unit ? { ...charging.unit } : null,
      account,
      currency,
      reserveMicros: charging.reserveMicros,
      orgSeesGrantReason: displayOf(charging).showGrantReason,
      worth:
        charging.way === 'prepaid_unit' && currency && shown?.unitValueMicros
          ? {
              currency,
              unitValueMicros: shown.unitValueMicros,
              amountMinor: unitWorthMinor(
                nonNegative(spendableMicros),
                shown.unitValueMicros,
                currency
              ),
            }
          : null,
      lots,
      waitingCharges: waiting.charges,
      waitingChargesTotal,
      waitingNotRetried: waiting.notRetried,
      entries: rows.map((row) => ({
        ...row,
        costUsd: row.costLogId ? (costs.get(row.costLogId) ?? null) : null,
      })),
      nextCursor: more ? rows[rows.length - 1].id : null,
    };
  });
}

/**
 * What staff need beside each waiting charge (t-1237): whether its cost row
 * is still there, and whether the sweep retries the org's charges at all.
 * Reads nothing while none waits.
 */
async function waitingState(
  charging: AiCharging,
  orgId: string,
  charges: Prisma.FailedAiChargeGetPayload<{ select: typeof WAITING_SELECT }>[]
): Promise<{
  charges: StaffBalanceView['waitingCharges'];
  notRetried: StaffBalanceView['waitingNotRetried'];
}> {
  if (charges.length === 0) return { charges: [], notRetried: null };
  const present = await prisma.aiCostLog.findMany({
    where: { id: { in: charges.map((charge) => charge.costLogId) } },
    select: { id: true },
  });
  const ids = new Set(present.map((row) => row.id));
  // `Org` is a system model: its status needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { status: true } });
  const notRetried = isExemptOrg(charging, orgId)
    ? 'exempt'
    : org && org.status !== 'ACTIVE'
      ? 'suspended'
      : null;
  return {
    charges: charges.map((charge) => ({ ...charge, costRowMissing: !ids.has(charge.costLogId) })),
    notRetried,
  };
}

/** The kinds whose `reason` the app wrote for the org to read. */
const ORG_FACING_REASON: ReadonlySet<BillingEntryKind> = new Set(['ACTIVITY', 'ACTIVITY_REVERSED']);

/**
 * Whether an org-facing entry carries its `reason`: the app's own activity
 * always, and a grant's (as staff wrote it) unless the app turned that off
 * (`display.showGrantReason`, t-1219).
 */
export function orgSeesReason(kind: BillingEntryKind, showGrantReason: boolean): boolean {
  return ORG_FACING_REASON.has(kind) || (showGrantReason && kind === 'GRANT');
}

/**
 * What an org-facing entry is labelled: the app's activity key, else the
 * cost row's operation, else its kind.
 */
export function entryLabel(entry: {
  kind: BillingEntryKind;
  activityKey: string | null;
  operation: string | null;
}): string {
  return entry.activityKey ?? entry.operation ?? entry.kind.toLowerCase();
}

/**
 * Where an org-facing entry's balance came from or went, for its row in plain
 * words (t-1219): the lot it made or drew from, and for a pack the pack and
 * what the org paid for it. Never a price list's rates.
 */
export interface OrgEntrySource {
  lotKind: BillingLotKind;
  /** ALLOWANCE: the plan and the period it is for. */
  planKey: string | null;
  periodStart: Date | null;
  /** PURCHASE: the pack, and whether automatic top-up bought it. */
  packKey: string | null;
  topUp: boolean;
  /** PURCHASE: what the org paid, before tax, and the tax, in minor units of `currency`. */
  paidMinor: bigint | null;
  taxMinor: bigint | null;
  currency: string | null;
}

/** A pack the org can buy, in its billing currency, as its billing page shows it. */
export interface OrgPackOffer {
  key: string;
  label: string;
  currency: string;
  priceMinor: bigint;
  taxInclusive: boolean;
  /** What it adds to the balance. */
  micros: bigint;
  /** Days from payment until it lapses, or `null` for never. */
  expiresAfterDays: number | null;
}

/** An org's balance as its OWNER and ADMIN see it: no cost, markup, tier rate or conversion. */
export interface OrgBalanceView {
  way: 'prepaid_unit' | 'prepaid_money';
  unit: { key: string; singular: string; plural: string } | null;
  currency: string | null;
  balanceMicros: bigint;
  reserveMicros: bigint;
  /** New AI work is refused now: the balance is below the reserve, or none is left (t-1219). */
  belowReserve: boolean;
  /** Below this the org is told its balance is low; `null` for never (t-1219). */
  lowBalanceMicros: bigint | null;
  /** The sections the app's billing page shows, in its order (t-1219). */
  sections: BillingPageSection[];
  /**
   * What the balance is worth in the org's currency, at the price list's
   * display value of one unit (`unitValueMicros`: micros of money). `null`
   * when there is nothing to say it in (a balance held in money, no currency
   * yet, no display value). **Absent** when the app turned it off
   * (`display.showWorth: false`): not sent, not merely hidden.
   */
  worth?: { currency: string; unitValueMicros: bigint; amountMinor: bigint } | null;
  /** The packs on sale in the org's currency; `null` when they could not be read. */
  packs: OrgPackOffer[] | null;
  lots: {
    id: string;
    kind: BillingLotKind;
    amountMicros: bigint;
    remainingMicros: bigint;
    expiresAt: Date | null;
    createdAt: Date;
  }[];
  entries: {
    id: string;
    kind: BillingEntryKind;
    amountMicros: bigint;
    balanceAfterMicros: bigint;
    label: string;
    reason: string | null;
    source: OrgEntrySource | null;
    occurredAt: Date;
  }[];
  nextCursor: string | null;
}

/** What the org's price list gives its billing page: the packs and one unit's display value. */
interface OrgPriceListShown {
  currency: string | null;
  packs: OrgPackOffer[];
  unitValueMicros: bigint | null;
}

/**
 * The packs on sale and the unit's display value, from the version the org
 * is on, in its currency. Only those two: the version's rates, tiers and
 * conversion never leave here. `null` when they could not be read, which the
 * page says rather than failing the balance.
 */
async function orgPriceListShown(
  orgId: string,
  charging: NonNullable<ReturnType<typeof prepaidCharging>>,
  now: Date
): Promise<OrgPriceListShown | null> {
  try {
    const [currency, pricing] = await Promise.all([
      orgCurrency(orgId, charging),
      resolveOrgPricing(orgId, now),
    ]);
    if (!pricing) return { currency, packs: [], unitValueMicros: null };
    const content = pricing.version.content;
    return {
      currency,
      packs: content.packs.flatMap((pack) => {
        const price = pack.prices[currency];
        return price
          ? [
              {
                key: pack.key,
                label: pack.label,
                currency,
                priceMinor: price.priceMinor,
                taxInclusive: price.taxInclusive,
                micros: price.micros,
                expiresAfterDays: pack.expiresAfterDays,
              },
            ]
          : [];
      }),
      unitValueMicros:
        charging.way === 'prepaid_unit' ? (content.unitValue[currency] ?? null) : null,
    };
  } catch (error) {
    logger.error("billing: could not read the org's price list for its billing page", {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

const ORG_ENTRY_SELECT = {
  id: true,
  kind: true,
  amountMicros: true,
  balanceAfterMicros: true,
  activityKey: true,
  operation: true,
  reason: true,
  occurredAt: true,
  lot: {
    select: {
      kind: true,
      planKey: true,
      periodStart: true,
      payment: {
        select: { packKey: true, topUp: true, amountMinor: true, taxMinor: true, currency: true },
      },
    },
  },
} as const satisfies Prisma.BillingLedgerEntrySelect;

type OrgEntryRow = Prisma.BillingLedgerEntryGetPayload<{ select: typeof ORG_ENTRY_SELECT }>;

function sourceOf(lot: OrgEntryRow['lot'] | undefined): OrgEntrySource | null {
  if (!lot) return null;
  const payment = lot.payment ?? null;
  return {
    lotKind: lot.kind,
    planKey: lot.planKey,
    periodStart: lot.periodStart,
    packKey: payment?.packKey ?? null,
    topUp: payment?.topUp ?? false,
    paidMinor: payment?.amountMinor ?? null,
    taxMinor: payment?.taxMinor ?? null,
    currency: payment?.currency ?? null,
  };
}

/** The read behind `GET /api/v1/orgs/[id]/billing/balance`. */
export async function orgBalanceView(
  orgId: string,
  page: EntryPage,
  now: Date = new Date()
): Promise<OrgBalanceView> {
  await requireOrg(orgId);
  const charging = requirePrepaid();
  const display = displayOf(charging);
  const exempt = isExemptOrg(charging, orgId);
  const shown = await orgPriceListShown(orgId, charging, now);
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: { currency: true, balanceMicros: true },
    });
    // What the org can spend: lots past their date that no writer has lapsed
    // yet are left out of both, as the reserve check leaves them out.
    const lapsed = await prisma.billingLot.aggregate({
      where: { orgId, remainingMicros: { gt: 0n }, expiresAt: { lte: now } },
      _sum: { remainingMicros: true },
    });
    const lots = await prisma.billingLot.findMany({
      where: {
        orgId,
        remainingMicros: { gt: 0n },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        kind: true,
        amountMicros: true,
        remainingMicros: true,
        expiresAt: true,
        createdAt: true,
      },
    });
    const { rows, more } = await entryPage(
      orgId,
      { limit: page.limit, cursor: page.cursor },
      ORG_ENTRY_SELECT
    );
    const currency =
      account?.currency ??
      // What the packs are priced in, so the balance and the packs agree (review round 3).
      shown?.currency ??
      (charging.way === 'prepaid_money' ? charging.currencies[0] : null);
    const balanceMicros = (account?.balanceMicros ?? 0n) - (lapsed._sum.remainingMicros ?? 0n);
    const worth =
      charging.way === 'prepaid_unit' && currency && shown?.unitValueMicros
        ? {
            currency,
            unitValueMicros: shown.unitValueMicros,
            amountMinor: unitWorthMinor(
              nonNegative(balanceMicros),
              shown.unitValueMicros,
              currency
            ),
          }
        : null;
    return {
      way: charging.way === 'prepaid_unit' ? 'prepaid_unit' : 'prepaid_money',
      unit: charging.unit ? { ...charging.unit } : null,
      currency,
      balanceMicros,
      reserveMicros: charging.reserveMicros,
      // An org the app never charges is refused nothing, so it is told neither
      // that work is paused nor that its balance is low (review round 1).
      belowReserve: !exempt && isBelowReserve(balanceMicros, charging.reserveMicros),
      lowBalanceMicros: exempt ? null : display.lowBalanceMicros,
      sections: [...display.sections],
      // Off means not sent at all, not sent and hidden (owner, 2026-12-09).
      ...(display.showWorth ? { worth } : {}),
      packs: shown?.packs ?? null,
      lots,
      entries: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        amountMicros: row.amountMicros,
        balanceAfterMicros: row.balanceAfterMicros,
        label: entryLabel(row),
        reason: orgSeesReason(row.kind, display.showGrantReason) ? row.reason : null,
        source: sourceOf(row.lot),
        occurredAt: row.occurredAt,
      })),
      nextCursor: more ? rows[rows.length - 1].id : null,
    };
  });
}
