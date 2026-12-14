/**
 * The general debit, for anything else an app sells from the balance (§144
 * t-1216, `.context/billing/prepaid-balances.md#the-general-debit`).
 *
 * {@link debitBalance} runs the same transaction as a usage debit, under the
 * same lock, drawing from lots in the same order. Unlike a usage debit it
 * checks the reserve inside the lock and can refuse, because the app calls it
 * before doing the work, not after. It is idempotent on the app's key: a
 * unique index on (org, activity, key), and a read of it under the lock.
 *
 * {@link refundDebit} gives a general debit back, for work the app then could
 * not do: each of the debit's entries is reversed once, to its lot when the
 * lot has not lapsed, else as a new grant lot that never expires.
 *
 * While the app does not charge for AI use both throw {@link BalanceError}
 * `NOT_PREPAID`, since there is no balance to draw.
 */

import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { prepaidCharging } from '@/lib/billing/balance/gate';
import { AccountOrgMissingError, Movement, withAccountLock } from '@/lib/billing/balance/ledger';
import { ENTITLEMENT_KEY_PATTERN } from '@/lib/validations/tenancy';

/** Why a balance operation was refused before it touched anything. */
export type BalanceErrorCode =
  | 'NOT_PREPAID'
  | 'INVALID'
  | 'NOT_FOUND'
  | 'ORG_NOT_FOUND'
  /** A refund's credits already decided (t-1239): a decision is applied once. */
  | 'ALREADY_DECIDED';

export class BalanceError extends Error {
  constructor(
    readonly code: BalanceErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'BalanceError';
  }
}

/** The most a single debit, grant or adjustment may move, in micros: a sanity limit. */
export const MAX_MOVEMENT_MICROS = 1_000_000_000_000_000n;

/**
 * The most a balance may hold, in micros: well inside a Postgres `bigint`
 * (about 9.2 × 10¹⁸), so no run of grants can overflow the column.
 */
export const MAX_BALANCE_MICROS = 4_000_000_000_000_000_000n;

/** What an app passes to {@link debitBalance}. */
export interface DebitBalanceInput {
  /** The app's key for what it sells: lower-case letters, digits and underscores. */
  activity: string;
  /** What it costs, in micros of the balance's unit; more than zero. */
  amountMicros: bigint;
  /** Unique per org and activity: a repeat answers what the first did. */
  idempotencyKey: string;
  /** Shown to the org beside the debit. */
  reason: string;
}

/** What {@link debitBalance} answers. */
export type DebitBalanceResult =
  | { status: 'debited'; entryId: string; balanceAfterMicros: bigint }
  | { status: 'already_debited'; entryId: string }
  | { status: 'refused'; why: 'below_reserve' | 'no_balance' };

const debitInputSchema = z.object({
  activity: z
    .string()
    .regex(ENTITLEMENT_KEY_PATTERN, 'Must be a lower-case key such as "export_pdf"'),
  amountMicros: z
    .bigint()
    .refine((value) => value > 0n, 'Must be more than zero')
    .refine(
      (value) => value <= MAX_MOVEMENT_MICROS,
      `Must be at most ${MAX_MOVEMENT_MICROS.toString()} micros`
    ),
  idempotencyKey: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(500),
});

function requirePrepaid() {
  const charging = prepaidCharging();
  if (!charging) {
    throw new BalanceError(
      'NOT_PREPAID',
      'The balance is not in use: the app does not charge for AI use'
    );
  }
  return charging;
}

function orgNotFound(): BalanceError {
  return new BalanceError('ORG_NOT_FOUND', 'Organisation not found');
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * Debit the org's balance for an activity the app sells. Refused when the
 * balance is at or below zero (`no_balance`), or when the debit would take it
 * below the app's reserve (`below_reserve`). A debit spanning lots is one
 * entry per lot; the first carries the key and its id is the one answered.
 *
 * @throws {BalanceError} `NOT_PREPAID`, `INVALID` naming what is wrong, or
 *   `ORG_NOT_FOUND`.
 */
export async function debitBalance(
  orgId: string,
  input: DebitBalanceInput
): Promise<DebitBalanceResult> {
  const charging = requirePrepaid();
  const parsed = debitInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new BalanceError(
      'INVALID',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    );
  }
  const { activity, amountMicros, idempotencyKey, reason } = parsed.data;

  const attempt = () =>
    withAccountLock(orgId, async (ledger): Promise<DebitBalanceResult> => {
      const earlier = await ledger.tx.billingLedgerEntry.findFirst({
        where: { orgId, activityKey: activity, idempotencyKey },
        select: { id: true },
      });
      if (earlier) return { status: 'already_debited', entryId: earlier.id };
      // After the lock and the lapse, so the balance read is the one the debit draws.
      const balance = ledger.balanceMicros;
      if (balance <= 0n) return { status: 'refused', why: 'no_balance' };
      const after = balance - amountMicros;
      // The debit may take the balance to the reserve, never below it (nor
      // below zero with no reserve): the app asks before the work, so unlike
      // a usage debit it has no running work to let finish.
      if (after < 0n || after < charging.reserveMicros) {
        return { status: 'refused', why: 'below_reserve' };
      }
      const entries = await ledger.draw(
        'ACTIVITY',
        amountMicros,
        { activityKey: activity, reason },
        { idempotencyKey }
      );
      return {
        status: 'debited',
        entryId: entries[0].id,
        balanceAfterMicros: entries[entries.length - 1].balanceAfterMicros,
      };
    });

  try {
    return await attempt();
  } catch (error) {
    if (error instanceof AccountOrgMissingError) throw orgNotFound();
    // Two first calls with one key, from two processes: the index refuses the
    // second, which then answers what the first did.
    if (!isUniqueViolation(error)) throw error;
  }
  // The org erased between the two answers ORG_NOT_FOUND too (t-1243).
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof AccountOrgMissingError) throw orgNotFound();
    throw error;
  }
}

/** What {@link refundDebit} answers. */
export type RefundDebitResult =
  | { status: 'refunded'; entryIds: string[]; balanceAfterMicros: bigint }
  | { status: 'already_refunded' };

/**
 * Give a general debit back. `entryId` is any entry of the debit. For each of
 * its entries an ACTIVITY_REVERSED entry of the opposite amount names the
 * entry it reverses (unique, so a second call does nothing): to the same lot
 * when the lot has not lapsed, else as a new grant lot that never expires,
 * which, like any new lot, settles a shortfall first.
 *
 * @throws {BalanceError} `NOT_PREPAID`, `NOT_FOUND` when the entry is not
 *   one of this org's ACTIVITY entries, or `ORG_NOT_FOUND`.
 */
export async function refundDebit(
  orgId: string,
  input: { entryId: string }
): Promise<RefundDebitResult> {
  requirePrepaid();
  const attempt = () =>
    withAccountLock(orgId, async (ledger): Promise<RefundDebitResult> => {
      const named = await ledger.tx.billingLedgerEntry.findFirst({
        where: { id: input.entryId, orgId, kind: 'ACTIVITY' },
        select: { movementId: true },
      });
      if (!named) throw new BalanceError('NOT_FOUND', 'No such debit for this organisation');
      const debit = await ledger.tx.billingLedgerEntry.findMany({
        where: { movementId: named.movementId, orgId, kind: 'ACTIVITY' },
        orderBy: { part: 'asc' },
        select: {
          id: true,
          amountMicros: true,
          activityKey: true,
          reason: true,
          reversedBy: { select: { id: true } },
          lot: { select: { id: true, expiresAt: true } },
        },
      });
      const open = debit.filter((entry) => entry.reversedBy === null && entry.amountMicros < 0n);
      if (open.length === 0) return { status: 'already_refunded' };

      const movement = new Movement();
      const ids: string[] = [];
      for (const entry of open) {
        const back = -entry.amountMicros;
        const fields = {
          reversesEntryId: entry.id,
          activityKey: entry.activityKey,
          reason: entry.reason,
        };
        const lotOpen =
          entry.lot !== null &&
          (entry.lot.expiresAt === null || entry.lot.expiresAt.getTime() > ledger.now.getTime());
        if (entry.lot !== null && lotOpen) {
          ids.push(
            (await ledger.returnToLot(entry.lot.id, 'ACTIVITY_REVERSED', back, movement, fields)).id
          );
        } else {
          const { entries } = await ledger.credit(
            'GRANT',
            'ACTIVITY_REVERSED',
            back,
            { reason: entry.reason },
            fields,
            movement
          );
          ids.push(entries[0].id);
        }
      }
      return { status: 'refunded', entryIds: ids, balanceAfterMicros: ledger.balanceMicros };
    });

  try {
    return await attempt();
  } catch (error) {
    if (error instanceof AccountOrgMissingError) throw orgNotFound();
    if (!isUniqueViolation(error)) throw error;
    return { status: 'already_refunded' };
  }
}
