/**
 * The ledger's one write path (§144 t-1216,
 * `.context/billing/prepaid-balances.md#the-live-balance`).
 *
 * Every movement of a balance runs through {@link withAccountLock}: a
 * transaction as the org that makes sure the account row exists, takes it
 * `FOR UPDATE`, lapses the lots that are due, and only then reads lots, writes
 * entries, updates the lots' remainders and the counter, and commits. The
 * account row is the lock, and nothing else is: not the billing advisory lock,
 * which checkout and the webhook hold across a provider round trip.
 *
 * **Three invariants** hold after every commit, and `npm run smoke:credits`
 * races debits and a grant against the database to prove them:
 *
 * 1. `balanceMicros` is the sum of the org's entries' `amountMicros`.
 * 2. While it is zero or more, it is the sum of the lots' `remainingMicros`.
 * 3. While it is negative, every lot's remainder is zero, and the negative
 *    amount is the shortfall the next lot settles.
 *
 * The arithmetic is pure ({@link orderLotsForDraw}, {@link planDraw},
 * {@link planCredit}) so it is tested without a database.
 *
 * Tenancy posture: row-keyed. Every read and write runs as the org
 * (`runAsOrg`) and names its `orgId`; nothing is held between calls.
 */

import { randomUUID } from 'node:crypto';
import type { BillingEntryKind, BillingLotKind, Prisma } from '@prisma/client';

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { runAsOrg } from '@/lib/tenancy/context';

/** How far behind the moment an account is opened its sweep watermark starts. */
export const SWEEP_SLACK_MS = 60 * 60 * 1000;

/** A lot as a draw reads it. */
export interface DrawableLot {
  id: string;
  kind: BillingLotKind;
  remainingMicros: bigint;
  expiresAt: Date | null;
  createdAt: Date;
}

/**
 * Lots in the order a debit draws from them: allowance lots first (they lapse
 * at the period's end whatever happens, so spending them first is always in
 * the org's favour); then the lot that expires soonest; a lot that never
 * expires last; the older lot on a tie.
 */
export function orderLotsForDraw<T extends DrawableLot>(lots: readonly T[]): T[] {
  return [...lots].sort((a, b) => {
    const allowanceA = a.kind === 'ALLOWANCE' ? 0 : 1;
    const allowanceB = b.kind === 'ALLOWANCE' ? 0 : 1;
    if (allowanceA !== allowanceB) return allowanceA - allowanceB;
    const expiresA = a.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const expiresB = b.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (expiresA !== expiresB) return expiresA < expiresB ? -1 : 1;
    const createdA = a.createdAt.getTime();
    const createdB = b.createdAt.getTime();
    if (createdA !== createdB) return createdA - createdB;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** One part of a debit: what it takes from one lot, or from no lot (the shortfall). */
export interface DrawPart {
  lotId: string | null;
  takeMicros: bigint;
}

/**
 * How a debit of `amountMicros` draws on `lots` (already in draw order, each
 * with something left): as much as it can from each in turn, and what is
 * left past the last lot as one part with no lot. A debit of zero is one
 * part of zero with no lot, so a charged call that rounds to nothing still
 * leaves an entry the sweep can see.
 */
export function planDraw(lots: readonly DrawableLot[], amountMicros: bigint): DrawPart[] {
  if (amountMicros < 0n) throw new Error('A debit is a positive amount');
  if (amountMicros === 0n) return [{ lotId: null, takeMicros: 0n }];
  const parts: DrawPart[] = [];
  let left = amountMicros;
  for (const lot of lots) {
    if (left === 0n) break;
    if (lot.remainingMicros <= 0n) continue;
    const take = lot.remainingMicros < left ? lot.remainingMicros : left;
    parts.push({ lotId: lot.id, takeMicros: take });
    left -= take;
  }
  if (left > 0n) parts.push({ lotId: null, takeMicros: left });
  return parts;
}

/**
 * A new lot of `amountMicros` arriving at a balance of `balanceMicros`: it
 * absorbs the shortfall first, so its remainder starts at its amount less
 * what it settled.
 */
export function planCredit(
  balanceMicros: bigint,
  amountMicros: bigint
): { remainingMicros: bigint; settledMicros: bigint } {
  if (amountMicros <= 0n) throw new Error('A lot adds a positive amount');
  const shortfall = balanceMicros < 0n ? -balanceMicros : 0n;
  const settled = shortfall < amountMicros ? shortfall : amountMicros;
  return { remainingMicros: amountMicros - settled, settledMicros: settled };
}

/** The account row, as the lock reads it. */
export interface LockedAccount {
  id: string;
  orgId: string;
  currency: string | null;
  balanceMicros: bigint;
  chargedThrough: Date;
  /** Automatic top-up's switch and threshold, so a debit marks only an account that has it on (t-1218). */
  topUpEnabled?: boolean;
  topUpThresholdMicros?: bigint | null;
}

/** The fields an entry carries beyond its kind, amount, balance, lot and part. */
export type EntryFields = Omit<
  Prisma.BillingLedgerEntryUncheckedCreateInput,
  | 'id'
  | 'kind'
  | 'amountMicros'
  | 'balanceAfterMicros'
  | 'movementId'
  | 'part'
  | 'lotId'
  | 'orgId'
  | 'occurredAt'
  | 'createdAt'
> & { occurredAt?: Date };

/** What a lot carries beyond its kind and amount. */
export type LotFields = Omit<
  Prisma.BillingLotUncheckedCreateInput,
  'id' | 'kind' | 'amountMicros' | 'remainingMicros' | 'orgId' | 'createdAt'
>;

/**
 * The entries one movement writes share an id and are numbered from 0: a
 * debit spanning lots, a lot and the shortfall it settled, a reversal.
 */
export class Movement {
  readonly id = randomUUID();
  private parts = 0;

  next(): number {
    return this.parts++;
  }
}

/** A written entry, as callers need it back. */
export interface WrittenEntry {
  id: string;
  kind: BillingEntryKind;
  amountMicros: bigint;
  balanceAfterMicros: bigint;
  lotId: string | null;
  part: number;
}

/**
 * The open ledger of one org, inside {@link withAccountLock}. Each method
 * writes its entries and keeps the running balance; the counter is written
 * once, when the callback returns.
 */
export class LockedLedger {
  private balance: bigint;
  /** What the movements in this transaction changed the balance by. */
  private moved = 0n;
  /** How many lots this transaction lapsed. */
  lapsedLots = 0;
  /** What lapsing them took off the balance (a negative amount, or zero). */
  private lapsedMoved = 0n;

  constructor(
    readonly tx: Prisma.TransactionClient,
    readonly account: LockedAccount,
    readonly now: Date
  ) {
    this.balance = account.balanceMicros;
  }

  get orgId(): string {
    return this.account.orgId;
  }

  get balanceMicros(): bigint {
    return this.balance;
  }

  /** The balance change this transaction made, for the gate's cache. */
  get movedMicros(): bigint {
    return this.moved;
  }

  /**
   * What the gate's cache should move by: every change but the lapses. The
   * gate's read already leaves out lots past their date, so counting their
   * lapse again would take them off twice.
   */
  get spendableMovedMicros(): bigint {
    return this.moved - this.lapsedMoved;
  }

  private async writeEntry(
    kind: BillingEntryKind,
    amountMicros: bigint,
    movement: Movement,
    lotId: string | null,
    fields: EntryFields,
    moveBalance: boolean
  ): Promise<WrittenEntry> {
    if (moveBalance) {
      this.balance += amountMicros;
      this.moved += amountMicros;
    }
    const { occurredAt, ...rest } = fields;
    const entry = await this.tx.billingLedgerEntry.create({
      data: {
        ...rest,
        kind,
        amountMicros,
        balanceAfterMicros: this.balance,
        movementId: movement.id,
        part: movement.next(),
        lotId,
        orgId: this.orgId,
        occurredAt: occurredAt ?? this.now,
      },
      select: {
        id: true,
        kind: true,
        amountMicros: true,
        balanceAfterMicros: true,
        lotId: true,
        part: true,
      },
    });
    return entry;
  }

  /**
   * Lapse every lot past its date with something left: an EXPIRY entry for
   * the remainder, the lot zeroed, the counter lowered. Every writer runs it
   * before it draws, so a lot past its date is never drawn from or counted.
   */
  async lapseDueLots(): Promise<WrittenEntry[]> {
    const due = await this.tx.billingLot.findMany({
      where: { orgId: this.orgId, remainingMicros: { gt: 0n }, expiresAt: { lte: this.now } },
      select: { id: true, remainingMicros: true },
      orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
    });
    const written: WrittenEntry[] = [];
    this.lapsedLots += due.length;
    for (const lot of due) {
      this.lapsedMoved -= lot.remainingMicros;
      await this.tx.billingLot.update({ where: { id: lot.id }, data: { remainingMicros: 0n } });
      written.push(
        await this.writeEntry(
          'EXPIRY',
          -lot.remainingMicros,
          new Movement(),
          lot.id,
          { reason: null },
          true
        )
      );
    }
    return written;
  }

  /** The lots a debit may draw from now, in draw order. */
  async drawableLots(): Promise<DrawableLot[]> {
    const lots = await this.tx.billingLot.findMany({
      where: {
        orgId: this.orgId,
        remainingMicros: { gt: 0n },
        OR: [{ expiresAt: null }, { expiresAt: { gt: this.now } }],
      },
      select: { id: true, kind: true, remainingMicros: true, expiresAt: true, createdAt: true },
    });
    return orderLotsForDraw(lots);
  }

  /**
   * Debit `amountMicros` (zero or more) from the lots in draw order: one entry
   * per lot drawn, numbered from 0, and one with no lot for what no lot held.
   * `firstFields` go on part 0 only (an idempotency key); `fields` on every part.
   * `movement` joins the entries to ones already written (a refund's removal
   * from its pack, then from other lots, t-1239); left out, a new one.
   */
  async draw(
    kind: BillingEntryKind,
    amountMicros: bigint,
    fields: EntryFields,
    firstFields: EntryFields = {},
    movement: Movement = new Movement()
  ): Promise<WrittenEntry[]> {
    const parts = planDraw(await this.drawableLots(), amountMicros);
    const written: WrittenEntry[] = [];
    for (const [index, part] of parts.entries()) {
      if (part.lotId !== null) {
        await this.tx.billingLot.update({
          where: { id: part.lotId },
          data: { remainingMicros: { decrement: part.takeMicros } },
        });
      }
      written.push(
        await this.writeEntry(
          kind,
          -part.takeMicros,
          movement,
          part.lotId,
          index === 0 ? { ...fields, ...firstFields } : fields,
          true
        )
      );
    }
    return written;
  }

  /** An entry that moves no balance and draws no lot: a charge written off, of zero. */
  async record(
    kind: BillingEntryKind,
    amountMicros: bigint,
    fields: EntryFields
  ): Promise<WrittenEntry> {
    return this.writeEntry(kind, amountMicros, new Movement(), null, fields, false);
  }

  /**
   * Add a lot of `amountMicros` with its entry. It settles the shortfall
   * first, recorded as a SHORTFALL_SETTLED entry of amount zero naming the
   * lot and how much of it went there.
   */
  async credit(
    lotKind: BillingLotKind,
    entryKind: BillingEntryKind,
    amountMicros: bigint,
    lot: LotFields,
    fields: EntryFields,
    movement: Movement = new Movement()
  ): Promise<{ lotId: string; entries: WrittenEntry[] }> {
    const { remainingMicros, settledMicros } = planCredit(this.balance, amountMicros);
    const created = await this.tx.billingLot.create({
      data: { ...lot, kind: lotKind, amountMicros, remainingMicros, orgId: this.orgId },
      select: { id: true },
    });
    const entries = [
      await this.writeEntry(entryKind, amountMicros, movement, created.id, fields, true),
    ];
    if (settledMicros > 0n) {
      entries.push(
        await this.writeEntry(
          'SHORTFALL_SETTLED',
          0n,
          movement,
          created.id,
          { settledMicros },
          false
        )
      );
    }
    return { lotId: created.id, entries };
  }

  /** Give `amountMicros` back to a lot that has not lapsed, raising its remainder. */
  async returnToLot(
    lotId: string,
    entryKind: BillingEntryKind,
    amountMicros: bigint,
    movement: Movement,
    fields: EntryFields
  ): Promise<WrittenEntry> {
    // A lot is drawn from only while the balance is at or above zero, so a
    // return to one can only meet a shortfall that arose after it: the
    // shortfall is settled first, as any amount coming in settles it.
    const { remainingMicros: back, settledMicros } = planCredit(this.balance, amountMicros);
    if (back > 0n) {
      await this.tx.billingLot.update({
        where: { id: lotId },
        data: { remainingMicros: { increment: back } },
      });
    }
    const entry = await this.writeEntry(entryKind, amountMicros, movement, lotId, fields, true);
    if (settledMicros > 0n) {
      await this.writeEntry('SHORTFALL_SETTLED', 0n, movement, lotId, { settledMicros }, false);
    }
    return entry;
  }

  /**
   * Take up to `amountMicros` from one lot, never past what it has left: an
   * entry of `kind` against it for what was taken. Answers what was taken
   * (zero, and no entry, when the lot has nothing left). A refund of a
   * pack's payment starts here (§144 t-1217).
   */
  async takeFromLot(
    lotId: string,
    kind: BillingEntryKind,
    amountMicros: bigint,
    movement: Movement,
    fields: EntryFields
  ): Promise<{ takenMicros: bigint; entry: WrittenEntry | null }> {
    if (amountMicros <= 0n) return { takenMicros: 0n, entry: null };
    const lot = await this.tx.billingLot.findUnique({
      where: { id: lotId },
      select: { remainingMicros: true },
    });
    const left = lot && lot.remainingMicros > 0n ? lot.remainingMicros : 0n;
    const take = left < amountMicros ? left : amountMicros;
    if (take === 0n) return { takenMicros: 0n, entry: null };
    await this.tx.billingLot.update({
      where: { id: lotId },
      data: { remainingMicros: { decrement: take } },
    });
    const entry = await this.writeEntry(kind, -take, movement, lotId, fields, true);
    return { takenMicros: take, entry };
  }

  /** Write the counter. Called once, by {@link withAccountLock}. */
  async commit(): Promise<void> {
    if (this.moved === 0n) return;
    await this.tx.orgBillingAccount.update({
      where: { orgId: this.orgId },
      data: { balanceMicros: this.balance },
    });
  }
}

/** Thrown when the org the account is for does not exist. */
export class AccountOrgMissingError extends Error {
  constructor(readonly orgId: string) {
    super(`Organisation ${orgId} does not exist`);
    this.name = 'AccountOrgMissingError';
  }
}

/**
 * Make sure the org's account row exists, and take it `FOR UPDATE`. The
 * insert is what gives the lock something to hold on an org's very first
 * write. A new account's watermark starts {@link SWEEP_SLACK_MS} back, so a
 * cost row whose inline charge failed before any account existed is still
 * found by the sweep.
 */
export async function lockAccount(
  tx: Prisma.TransactionClient,
  orgId: string,
  now: Date
): Promise<LockedAccount> {
  const org = await tx.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) throw new AccountOrgMissingError(orgId);
  const chargedThrough = new Date(now.getTime() - SWEEP_SLACK_MS);
  await tx.$executeRaw`
    INSERT INTO "org_billing_account" ("id", "orgId", "balanceMicros", "chargedThrough", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${orgId}, 0, ${chargedThrough}, ${now}, ${now})
    ON CONFLICT ("orgId") DO NOTHING`;
  const rows = await tx.$queryRaw<
    {
      id: string;
      currency: string | null;
      balanceMicros: bigint;
      chargedThrough: Date;
      topUpEnabled?: boolean;
      topUpThresholdMicros?: bigint | null;
    }[]
  >`
    SELECT "id", "currency", "balanceMicros", "chargedThrough", "topUpEnabled", "topUpThresholdMicros"
    FROM "org_billing_account" WHERE "orgId" = ${orgId} FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new AccountOrgMissingError(orgId);
  const threshold = row.topUpThresholdMicros;
  return {
    ...row,
    balanceMicros: BigInt(row.balanceMicros),
    topUpThresholdMicros: threshold === null || threshold === undefined ? null : BigInt(threshold),
    orgId,
  };
}

/** Called after a commit with what the transaction moved, for the gate's cache. */
type MovedListener = (orgId: string, movedMicros: bigint) => void;
const movedListeners: MovedListener[] = [];

/** Hear about each committed balance change (the gate's cache). */
export function onBalanceMoved(listener: MovedListener): void {
  if (!movedListeners.includes(listener)) movedListeners.push(listener);
}

/**
 * Tell the listeners what a committed transaction moved. {@link withAccountLock}
 * does it itself; a caller of {@link withAccountLockIn} does it after its own
 * transaction commits.
 */
export function notifyBalanceMoved(orgId: string, movedMicros: bigint): void {
  if (movedMicros !== 0n) for (const listener of movedListeners) listener(orgId, movedMicros);
}

/**
 * Hold the org's account row inside a transaction the caller already has
 * open (the billing webhook's, which holds the billing lock and has written
 * the event ledger, §144 t-1217): lock, lapse what is due, `fn`, write the
 * counter. The caller commits, then passes `movedMicros` to
 * {@link notifyBalanceMoved}. The caller must run as the org.
 */
export async function withAccountLockIn<T>(
  tx: Prisma.TransactionClient,
  orgId: string,
  fn: (ledger: LockedLedger) => Promise<T>,
  now: Date = new Date()
): Promise<{ result: T; movedMicros: bigint }> {
  const ledger = new LockedLedger(tx, await lockAccount(tx, orgId, now), now);
  await ledger.lapseDueLots();
  const result = await fn(ledger);
  await ledger.commit();
  return { result, movedMicros: ledger.spendableMovedMicros };
}

/**
 * Run `fn` on the org's open ledger, in one transaction as the org, holding
 * the account row: lock, lapse what is due, `fn`, write the counter, commit.
 */
export async function withAccountLock<T>(
  orgId: string,
  fn: (ledger: LockedLedger) => Promise<T>,
  now: Date = new Date()
): Promise<T> {
  // Whether the balance this transaction leaves is below an on top-up's
  // threshold: only then is the mark's statement worth making (review round 3).
  let belowTopUp = false;
  const { result, movedMicros } = await runAsOrg(orgId, () =>
    prisma.$transaction(
      (tx) =>
        withAccountLockIn(
          tx,
          orgId,
          async (ledger) => {
            const out = await fn(ledger);
            const threshold = ledger.account.topUpThresholdMicros ?? null;
            belowTopUp =
              ledger.account.topUpEnabled === true &&
              threshold !== null &&
              ledger.balanceMicros < threshold;
            return out;
          },
          now
        ),
      { maxWait: 10_000, timeout: 20_000 }
    )
  );
  notifyBalanceMoved(orgId, movedMicros);
  if (movedMicros < 0n && belowTopUp) await markTopUpDue(orgId, now);
  return result;
}

/**
 * Automatic top-up's trigger (§144 t-1218,
 * `.context/billing/prepaid-balances.md#the-charge`): after a committed
 * movement that lowered the balance, mark the account (`topUpDueAt`) when
 * top-up is on, not paused, not already marked, and the balance is now below
 * its threshold. One statement, in its own transaction, after the debit's:
 * it charges nothing, and the `balanceTopUps` job does the rest. A failure
 * is logged and swallowed: the job also finds an account below its
 * threshold that no debit marked, so a lost mark delays a top-up by a tick
 * at most and never fails the debit.
 */
export async function markTopUpDue(orgId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const marked = await runAsOrg(orgId, () =>
      prisma.orgBillingAccount.updateMany({
        where: {
          orgId,
          topUpEnabled: true,
          topUpPausedAt: null,
          // Paused for a price rise (t-1229) is not marked either.
          topUpPriceRoseAt: null,
          topUpDueAt: null,
          balanceMicros: { lt: prisma.orgBillingAccount.fields.topUpThresholdMicros },
        },
        data: { topUpDueAt: now },
      })
    );
    return marked.count > 0;
  } catch (error) {
    logger.warn('billing: marking an account due a top-up failed; the job will find it', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
