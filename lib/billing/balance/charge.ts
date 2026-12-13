/**
 * Charging AI use to the ledger (§144 t-1216,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`).
 *
 * **Inline, after the cost row commits.** `writeCostLog` calls
 * {@link chargeCostRowQuietly} with the row it just created, as a second
 * transaction: price it, then debit it from the org's balance. A failure is logged and swallowed, so a failed charge never
 * loses a cost row.
 *
 * **The sweep makes it durable.** {@link aiChargeSweep}, a per-org job every
 * tick, finds the org's cost rows after its watermark (`chargedThrough`),
 * more than a minute old and with no part-0 entry, charges each oldest first,
 * and moves the watermark forward over rows that are settled only, staying
 * an hour behind the newest it settled so a row committed late is still found.
 *
 * **Exactly once per cost row** is the unique key on `(costLogId, part)`,
 * checked under the account row: the inline charge and the sweep can both
 * try, and the second finds part 0 written and does nothing.
 *
 * **A charge that fails is remembered** (t-1233): the cost row gets a
 * `FailedAiCharge` record, written after the failed charge in a statement of
 * its own (never inside its transaction), with when it first and last
 * failed and the error's class or code. The sweep retries recorded rows
 * whatever their age, after the new rows and within the run's batch, and
 * deletes the record once the charge goes through; staff may write one off
 * instead (`writeOffWaitingCharges`, `staff.ts`).
 *
 * **Chargeability is decided when the call is made** (t-1235). `logCost`
 * marks each cost row `chargeable` in the same insert ({@link chargeableAtCall}):
 * charging was on and the org was not exempt. Only a chargeable row
 * is ever charged, and a chargeable row is charged whatever the org's state
 * later: an exemption that ends never charges the use made during it, and one
 * that begins never forgives use made before it (bar a row whose inline
 * charge never ran, no failure record holds, and the sweep did not reach
 * within its day: {@link SWEEP_MAX_LOOKBACK_MS}). The sweep does not visit an
 * exempt org, so Sunrise itself charges nothing while one is exempt; owed use
 * waits until it is not, or until staff retry it (t-1237).
 *
 * **Not charged, no entry**: a row not chargeable when made, a local call, a
 * call on the org's own key with no own-key fee. Pricing them again gives the
 * same answer, so they are settled without one. **Charged and zero** (rounds to nothing, or
 * `refused_unpriced` / `unpriced_cost`): an entry of zero with the reason, so
 * the sweep does not return to it.
 */

import { Prisma, type AiCostLog } from '@prisma/client';

import { waitingChargeAlertMsOf, type AiCharging, type AiCostRow } from '@/lib/billing/ai-charging';
import { isExemptOrg } from '@/lib/billing/balance/gate';
import {
  AccountOrgMissingError,
  SWEEP_SLACK_MS,
  withAccountLock,
} from '@/lib/billing/balance/ledger';
import { aiCharging, billingPlansFailed } from '@/lib/billing/plans';
import { AiPricingError, priceAiCall, type AiCharge } from '@/lib/billing/pricing-rules';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { isMultiTenant, orgIdForCall, runAsOrg, runAsSystem } from '@/lib/tenancy/context';

/** How old a cost row must be before the sweep charges it: the inline charge's window. */
export const SWEEP_MIN_AGE_MS = 60 * 1000;

/** How far behind the newest settled row the watermark stays. */
export const SWEEP_TRAIL_MS = 60 * 60 * 1000;

/**
 * How far back the sweep ever looks: a day. A backstop that bounds the scan
 * after the watermark has stood still (the org was exempt, or its sweep kept
 * failing): a chargeable row older than that whose inline charge never ran,
 * and that no failure record holds, is left uncharged. It no longer protects
 * exempt use or use from before charging was on: the row's own `chargeable`
 * mark does that, at any age (t-1235).
 */
export const SWEEP_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** The most cost rows one org's sweep charges in a tick. */
export const SWEEP_BATCH = 200;

/**
 * The fewest recorded failed charges one org's sweep retries in a tick
 * (t-1233), after the new rows. It retries what the new rows left of
 * {@link SWEEP_BATCH}, and at least this many, so a pile of them cannot
 * starve the new rows, nor wait behind a busy org's new rows for ever.
 */
export const SWEEP_RETRY_BATCH = 50;

/** What charging one cost row did. */
export type ChargeOutcome =
  /** The app does not charge for AI use. */
  | 'off'
  /** The row has no org (detached, or written outside one). */
  | 'no_org'
  /** Never charged (not chargeable when made, local, own key with no fee): settled with no entry. */
  | 'not_charged'
  /** An entry was written: debited, recorded, or a zero entry with its reason. */
  | 'charged'
  /** Part 0 already existed: the other path charged it. */
  | 'already_charged'
  /** No price book version is published: the row waits. */
  | 'no_price_book';

/** The cost row's own fields, as pricing reads them. */
export function costRowOf(row: AiCostLog): AiCostRow {
  return {
    model: row.model,
    provider: row.provider,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    inputCostUsd: row.inputCostUsd,
    outputCostUsd: row.outputCostUsd,
    totalCostUsd: row.totalCostUsd,
    isLocal: row.isLocal,
    ownKey: row.ownKey,
    operation: row.operation,
    metadata: row.metadata,
  };
}

/** The app's activity key the caller gave `logCost`, from the row's metadata. */
export function activityOf(metadata: Prisma.JsonValue | null): string | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null;
  const activity = metadata.activity;
  return typeof activity === 'string' && activity.length > 0 ? activity : null;
}

/**
 * Whether a call made now by `orgId` could be charged (t-1235): the app has
 * turned charging on and the org is not exempt. `logCost` stores the
 * answer on the cost row it writes (`chargeable`), so it is decided at the
 * time of the call and never asked again. An `exempt()` that throws charges
 * the org, as everywhere else. Never throws.
 *
 * **`null` is not known** (t-1240): this process's billing init failed, so
 * the app's charging and exempt rule were rolled back with it and cannot be
 * asked, or reading them threw. A healthy process decides the row later
 * ({@link settleUnknownCostRow}, through the `aiChargeSettle` job). An app
 * that simply does not charge for AI use answers `false`, as before; so does
 * a call with no org, which is never charged.
 */
export function chargeableAtCall(orgId: string | null): boolean | null {
  if (orgId === null) return false;
  let charging: AiCharging | null;
  try {
    // The init's failure is logged once, by its gate; not again per call.
    if (billingPlansFailed()) return null;
    charging = aiCharging();
  } catch (error) {
    logger.error('billing: whether a call can be charged could not be read; it is decided later', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  return charging !== null && !isExemptOrg(charging, orgId);
}

/** Whether a charge is one of those that need no entry. */
function settledWithoutEntry(charge: AiCharge): boolean {
  return (
    charge.notCharged === 'local' ||
    charge.notCharged === 'own_key' ||
    charge.notCharged === 'exempt'
  );
}

/** Whether a row is never charged, known without pricing it. */
function neverCharged(charging: AiCharging, row: AiCostLog): boolean {
  return row.isLocal || (row.ownKey && !charging.ownKeyFee);
}

/** The `USAGE` entry's fields for a cost row and its price. */
function entryFields(row: AiCostLog, charge: AiCharge) {
  return {
    costLogId: row.id,
    activityKey: activityOf(row.metadata),
    operation: row.operation,
    priceBookVersionId: charge.priceBookVersionId,
    ruleKey: charge.ruleKey,
    tierKey: charge.tierKey,
    markupBps: charge.markupBps,
    usedFallback: charge.usedFallback,
    lateVersion: charge.lateVersion,
    ownKey: row.ownKey,
    notCharged: charge.notCharged,
    occurredAt: row.createdAt,
  };
}

/** Price a row the caller has decided may be charged; `null` when it needs no entry. */
async function priceOwedRow(
  orgId: string,
  row: AiCostLog
): Promise<AiCharge | null | 'no_price_book' | 'off'> {
  try {
    const charge = await priceAiCall({
      orgId,
      at: row.createdAt,
      cost: costRowOf(row),
      // Decided by the caller: the row is chargeable.
      askExempt: false,
    });
    return settledWithoutEntry(charge) ? null : charge;
  } catch (error) {
    if (error instanceof AiPricingError) {
      return error.code === 'no_price_book' ? 'no_price_book' : 'off';
    }
    throw error;
  }
}

/**
 * Charge one cost row: price it as of its `createdAt` under the org's
 * version and terms, then debit it from the org's balance, once.
 * Throws on a database or pricing failure; {@link chargeCostRowQuietly} is
 * the form that never does.
 *
 * Whether the row may be charged is its `chargeable` mark, set when the call
 * was made (t-1235): the org's exemption now is not asked, in either
 * direction. Charging must still be on now, or nothing is priced.
 */
export async function chargeCostRow(row: AiCostLog): Promise<ChargeOutcome> {
  const charging = aiCharging();
  if (!charging) return 'off';
  const orgId = row.orgId;
  if (orgId === null) return 'no_org';
  if (!row.chargeable || neverCharged(charging, row)) return 'not_charged';

  // Priced before the account row is taken, so the lock is held for a few
  // statements, not for the price book reads. Decided when the call was made:
  // the row is chargeable, so `exempt()` is not asked again.
  const charge = await priceOwedRow(orgId, row);
  if (charge === 'no_price_book' || charge === 'off') return charge;
  if (charge === null) return 'not_charged';

  const fields = entryFields(row, charge);

  try {
    return await withAccountLock(orgId, async (ledger) => {
      // Under the account row, so the other path's part 0 is either committed
      // and seen here, or not yet started.
      const done = await ledger.tx.billingLedgerEntry.findUnique({
        where: { costLogId_part: { costLogId: row.id, part: 0 } },
        select: { id: true },
      });
      if (done) return 'already_charged';
      await ledger.draw('USAGE', charge.chargeMicros, fields);
      return 'charged';
    });
  } catch (error) {
    // The unique key is the backstop: a second writer that got past the check
    // (it cannot while both take the account row) still writes nothing.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return 'already_charged';
    }
    if (error instanceof AccountOrgMissingError) return 'no_org';
    throw error;
  }
}

/**
 * {@link chargeCostRow} for `writeCostLog`: never throws. A failure is
 * logged, recorded for the sweep to retry (t-1233), and left to it.
 */
export async function chargeCostRowQuietly(row: AiCostLog): Promise<ChargeOutcome | 'failed'> {
  try {
    return await chargeCostRow(row);
  } catch (error) {
    logger.error('billing: charging a cost row failed; the sweep will charge it', {
      costLogId: row.id,
      orgId: row.orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    await recordChargeFailure(row, failureCodeOf(error), new Date());
    return 'failed';
  }
}

/**
 * Decide a not-known row (`chargeable` null, t-1240) for an org the app
 * charges now, and charge it, in one transaction under the account row the
 * charge takes. The caller has asked the app's `exempt()` in this healthy
 * process and it said the org is charged.
 *
 * **Decided once.** The row is set chargeable by a statement that matches
 * only while it is still null, under the account row: a second process that
 * got here too, or the settle job deciding the org exempt in between
 * (which writes without the account row, by the same null match), leaves this
 * one nothing to set, and it charges nothing (`not_charged`). So a row is
 * decided once and charged at most once, whatever its age.
 *
 * **Only use made while the org was charged.** The row is set chargeable only
 * when the org's billing account existed at the call; else it is set not
 * chargeable and charged nothing. Accounts are opened only while the app
 * charges, so this keeps a fault from a deploy that did not charge for AI from
 * being charged by a later one that does (review round 1).
 *
 * Priced before the lock, as {@link chargeCostRow} is. A local call, or one on
 * the org's own key with no own-key fee, is set chargeable and charged nothing,
 * as such a row always is. With no price book published it answers
 * `no_price_book` and leaves the row not known: the rows wait, as the sweep's
 * do. Throws on a database or pricing failure, leaving the row as it was.
 */
export async function settleUnknownCostRow(row: AiCostLog): Promise<ChargeOutcome> {
  const charging = aiCharging();
  if (!charging) return 'off';
  const orgId = row.orgId;
  if (orgId === null) return 'no_org';

  const charge = neverCharged(charging, row) ? null : await priceOwedRow(orgId, row);
  if (charge === 'no_price_book' || charge === 'off') return charge;

  try {
    return await withAccountLock(orgId, async (ledger) => {
      // Charging was on for the org when the call was made only if its
      // account already existed: an account is opened only while the app
      // charges (by the sweep, every tick, for every org it charges). A row
      // from before that, written while the app did not charge, is never
      // charged when a later deploy turns charging on (review round 1).
      const account = await ledger.tx.orgBillingAccount.findUnique({
        where: { orgId },
        select: { createdAt: true },
      });
      const owed = account !== null && account.createdAt.getTime() <= row.createdAt.getTime();
      const decided = await ledger.tx.aiCostLog.updateMany({
        where: { id: row.id, chargeable: null },
        data: { chargeable: owed },
      });
      // Decided by another process, or by the job as exempt: nothing here.
      if (decided.count === 0 || !owed) return 'not_charged';
      if (charge === null) return 'not_charged';
      const done = await ledger.tx.billingLedgerEntry.findUnique({
        where: { costLogId_part: { costLogId: row.id, part: 0 } },
        select: { id: true },
      });
      if (done) return 'already_charged';
      await ledger.draw('USAGE', charge.chargeMicros, entryFields(row, charge));
      return 'charged';
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return 'already_charged';
    }
    if (error instanceof AccountOrgMissingError) return 'no_org';
    throw error;
  }
}

/** The longest error code a record keeps. */
const MAX_FAILURE_CODE = 64;

/**
 * What a failed charge's record keeps of its error: its class or code, never
 * its message, which could carry what the call was about (t-1233). A Prisma
 * error's code (`P2034`), else the error's name (`Error`, `TypeError`).
 */
export function failureCodeOf(error: unknown): string {
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code;
  if (error instanceof Error && error.name.length > 0) {
    return error.name.slice(0, MAX_FAILURE_CODE);
  }
  return 'unknown';
}

/**
 * Remember that a cost row's charge was tried and failed (t-1233): a
 * `FailedAiCharge` the first time, its last failure and code after that. A
 * statement of its own after the failed charge, as the org, so the failure
 * cannot take the record with it. Never throws: a record that cannot be
 * written is logged and answers `false`, so the sweep can mark its run as
 * failing rather than let the row age out unseen.
 *
 * With `create: false` (the retry pass) it only moves a record that still
 * exists: one staff wrote off, or a charge that went through, while the retry
 * was failing is not brought back (review round 1).
 */
export async function recordChargeFailure(
  row: AiCostLog,
  code: string,
  now: Date,
  options: { create?: boolean } = {}
): Promise<boolean> {
  const orgId = row.orgId;
  if (orgId === null) return true;
  const update = { lastFailedAt: now, lastError: code };
  try {
    await runAsOrg(orgId, async () => {
      if (options.create === false) {
        await prisma.failedAiCharge.updateMany({ where: { costLogId: row.id }, data: update });
        return;
      }
      try {
        await prisma.failedAiCharge.upsert({
          where: { costLogId: row.id },
          create: {
            costLogId: row.id,
            orgId,
            operation: row.operation,
            activityKey: activityOf(row.metadata),
            ownKey: row.ownKey,
            occurredAt: row.createdAt,
            firstFailedAt: now,
            ...update,
          },
          update,
        });
      } catch (error) {
        // Two failures racing to create it: the other made it, so update it.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          await prisma.failedAiCharge.updateMany({ where: { costLogId: row.id }, data: update });
          return;
        }
        throw error;
      }
    });
    return true;
  } catch (error) {
    logger.error('billing: a failed AI charge could not be recorded', {
      costLogId: row.id,
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** What one org's sweep did. */
export interface ChargeSweepResult {
  /** Rows charged, recorded failures among them. */
  charged: number;
  /** Rows whose charge failed this run, recorded failures retried among them. */
  failed: number;
  /** Rows priced as never charged, settled with no entry. */
  settled: number;
  /** The org's rows wait for a published price book. */
  waiting: boolean;
}

const EMPTY: ChargeSweepResult = { charged: 0, failed: 0, settled: 0, waiting: false };

/**
 * The per-org maintenance job behind the inline charge (`aiChargeSweep`).
 * Runs as the org the job visits. At rest, with no AI charging, and for an
 * exempt org it makes no query.
 *
 * **Whether its runs are failing** (t-1224, narrowed by t-1233). A run that
 * throws before it could try its rows (the account or the rows could not be
 * read) is a failed run, and sets the account's `chargeSweepFailingSince`
 * when it is not set; a run that completes clears it. A row whose own charge
 * fails is not a failed run: it is recorded as a `FailedAiCharge`
 * ({@link recordChargeFailure}) and retried, and config health lists the org
 * while one has waited the app's level ({@link failingChargeSweeps}). Unless
 * that record could not be written: then the run is a failed one too, so a
 * row neither charged nor remembered is still shown (review round 1). Each
 * write is a statement of its own after the run, outside any charge's
 * transaction, so a failing charge cannot take the record with it.
 */
export async function aiChargeSweep(now: Date = new Date()): Promise<ChargeSweepResult> {
  const charging = aiCharging();
  const orgId = orgIdForCall();
  if (!charging || orgId === null || isExemptOrg(charging, orgId)) return EMPTY;

  // What the run read of the record, so a run that completes writes only
  // when there is something to clear.
  const seen: SweepSeen = { read: false, failingSince: null };
  let result: ChargeSweepResult;
  try {
    result = await sweepOrg(charging, orgId, now, seen);
  } catch (error) {
    await recordSweepOutcome(orgId, false, now, seen);
    throw error;
  }
  if (seen.unrecorded) await recordSweepOutcome(orgId, false, now, seen);
  else if (seen.failingSince !== null) await recordSweepOutcome(orgId, true, now, seen);
  return result;
}

/** What one run read of the account's failure record. */
interface SweepSeen {
  /** Whether the run read the account row (it existed). */
  read: boolean;
  failingSince: Date | null;
  /** A row's charge failed and its record could not be written (review round 1). */
  unrecorded?: boolean;
}

/**
 * Record whether an org's sweep run completed: a run that threw sets
 * `chargeSweepFailingSince` when it is not set, one that completed clears it. A
 * failure for an org with no account yet (the run failed opening it) opens
 * one with the record set, so it is not lost. Never throws: a record that
 * cannot be written is logged, and the sweep's own answer (or error) stands.
 */
async function recordSweepOutcome(
  orgId: string,
  succeeded: boolean,
  now: Date,
  seen: SweepSeen
): Promise<void> {
  // Already failing: the time it began is kept, and nothing is written.
  if (!succeeded && seen.failingSince !== null) return;
  try {
    if (succeeded) {
      await prisma.orgBillingAccount.updateMany({
        where: { orgId, chargeSweepFailingSince: { not: null } },
        data: { chargeSweepFailingSince: null },
      });
      return;
    }
    const { count } = await prisma.orgBillingAccount.updateMany({
      where: { orgId, chargeSweepFailingSince: null },
      data: { chargeSweepFailingSince: now },
    });
    if (count === 0 && !seen.read) {
      // No account read: opened as the ledger opens one, watermark an hour
      // back. One that exists after all is left as it is.
      await prisma.orgBillingAccount.upsert({
        where: { orgId },
        create: {
          orgId,
          chargedThrough: new Date(now.getTime() - SWEEP_SLACK_MS),
          chargeSweepFailingSince: now,
        },
        update: {},
      });
    }
  } catch (error) {
    logger.error('billing: whether the charge sweep failed could not be recorded', {
      orgId,
      succeeded,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** An org with a charge waiting, or whose sweep runs fail, for the app's warning level or more. */
export interface FailingChargeSweep {
  orgId: string;
  orgName: string;
}

/** The most orgs {@link failingChargeSweeps} lists. */
const MAX_LISTED = 100;

/**
 * Orgs config health lists under `ai_charging_sweep_failing` (t-1224, t-1233),
 * by id and name only, longest waiting first, at most 100. Empty when the app
 * does not charge for AI use. An org is listed when, for the app's warning level
 * (`waitingChargeAlertMinutes`, an hour by default) or more:
 *
 * - **a charge has waited**: a `FailedAiCharge` first recorded that long ago,
 *   whatever the org's status or exemption, until it is charged or staff
 *   write it off. A suspended or exempt org's sweep does not run, so only a
 *   person ends its wait, and the list says so until one does; or
 * - **its sweep's runs have failed as a whole** (`chargeSweepFailingSince`).
 *   Exempt and suspended orgs are left out of this part: the sweep no longer
 *   visits them, so their record would never clear, and their rows wait for
 *   nothing.
 */
export async function failingChargeSweeps(now: Date = new Date()): Promise<FailingChargeSweep[]> {
  const charging = aiCharging();
  if (!charging) return [];
  const before = new Date(now.getTime() - waitingChargeAlertMsOf(charging));
  const read = async () => {
    const waiting = await prisma.failedAiCharge.groupBy({
      by: ['orgId'],
      where: { firstFailedAt: { lte: before } },
      _min: { firstFailedAt: true },
      orderBy: [{ _min: { firstFailedAt: 'asc' } }, { orgId: 'asc' }],
      take: MAX_LISTED,
    });
    const failingRuns = await prisma.orgBillingAccount.findMany({
      // An org the job no longer visits (suspended) would never clear.
      where: { chargeSweepFailingSince: { lte: before }, org: { status: 'ACTIVE' } },
      orderBy: [{ chargeSweepFailingSince: 'asc' }, { orgId: 'asc' }],
      select: { orgId: true, chargeSweepFailingSince: true },
    });
    const since = new Map<string, number>();
    for (const row of waiting) {
      since.set(row.orgId, row._min.firstFailedAt?.getTime() ?? before.getTime());
    }
    for (const row of failingRuns) {
      if (isExemptOrg(charging, row.orgId)) continue;
      const at = row.chargeSweepFailingSince?.getTime() ?? before.getTime();
      const known = since.get(row.orgId);
      since.set(row.orgId, known === undefined ? at : Math.min(known, at));
    }
    const listed = [...since.entries()]
      .sort(([orgA, a], [orgB, b]) => a - b || orgA.localeCompare(orgB))
      .slice(0, MAX_LISTED);
    if (listed.length === 0) return [];
    // `Org` is a system model: its names need no tenant scope.
    const orgs = await prisma.org.findMany({
      where: { id: { in: listed.map(([orgId]) => orgId) } },
      select: { id: true, name: true },
    });
    const names = new Map(orgs.map((org) => [org.id, org.name]));
    return listed.flatMap(([orgId]) => {
      const orgName = names.get(orgId);
      return orgName === undefined ? [] : [{ orgId, orgName }];
    });
  };
  return isMultiTenant() ? runAsSystem('billing: orgs whose AI charges are waiting', read) : read();
}

/** One run of {@link aiChargeSweep} for `orgId`. Throws on a failure outside a row's charge. */
async function sweepOrg(
  charging: AiCharging,
  orgId: string,
  now: Date,
  seen: SweepSeen
): Promise<ChargeSweepResult> {
  const account = await prisma.orgBillingAccount.findUnique({
    where: { orgId },
    select: { chargedThrough: true, chargeSweepFailingSince: true },
  });
  seen.read = account !== null;
  seen.failingSince = account?.chargeSweepFailingSince ?? null;
  // No account yet: open one, whose watermark starts an hour back, so a row
  // whose inline charge failed before the account existed is still swept.
  const watermark =
    account?.chargedThrough ??
    (await withAccountLock(orgId, (ledger) => Promise.resolve(ledger.account.chargedThrough), now));

  const newest = new Date(now.getTime() - SWEEP_MIN_AGE_MS);
  const floor = new Date(now.getTime() - SWEEP_MAX_LOOKBACK_MS);
  const after = watermark.getTime() > floor.getTime() ? watermark : floor;
  const rows = await prisma.$queryRaw<AiCostLog[]>`
    SELECT c.* FROM "ai_cost_log" c
    WHERE c."orgId" = ${orgId}
      AND c."createdAt" > ${after}
      AND c."createdAt" <= ${newest}
      AND c."chargeable" = true
      AND c."isLocal" = false
      AND (${charging.ownKeyFee} OR c."ownKey" = false)
      AND NOT EXISTS (
        SELECT 1 FROM "billing_ledger_entry" e WHERE e."costLogId" = c."id" AND e."part" = 0
      )
      AND NOT EXISTS (SELECT 1 FROM "failed_ai_charge" f WHERE f."costLogId" = c."id")
    ORDER BY c."createdAt" ASC, c."id" ASC
    LIMIT ${SWEEP_BATCH}`;

  const result: ChargeSweepResult = { ...EMPTY };
  let firstUnsettled: Date | null = null;
  // Rows this run has just tried and recorded: the retry pass leaves them be.
  const failedThisRun = new Set<string>();
  for (const row of rows) {
    let outcome: ChargeOutcome | 'failed';
    try {
      outcome = await chargeCostRow(row);
    } catch (error) {
      logger.error('billing: the sweep could not charge a cost row; it is left for the next tick', {
        costLogId: row.id,
        orgId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!(await recordChargeFailure(row, failureCodeOf(error), now))) seen.unrecorded = true;
      failedThisRun.add(row.id);
      outcome = 'failed';
    }
    if (outcome === 'no_price_book') {
      result.waiting = true;
      firstUnsettled ??= row.createdAt;
      break;
    }
    if (outcome === 'failed') {
      result.failed += 1;
      firstUnsettled ??= row.createdAt;
      continue;
    }
    if (outcome === 'charged') result.charged += 1;
    else result.settled += 1;
  }

  // The watermark passes settled rows only (a row with a recorded failure is
  // not in this query: the retry pass keeps it, whatever the watermark), and
  // trails the newest row looked at by an hour. A full batch may have more behind it, so it stops at the
  // last row the batch reached; an empty or short one has looked up to `newest`.
  const full = rows.length === SWEEP_BATCH;
  const reached = full ? rows[rows.length - 1].createdAt : newest;
  let candidate = new Date(reached.getTime() - SWEEP_TRAIL_MS);
  // A full batch whose rows all fall within the trail would never pass them:
  // rows settled with no entry (an own-key call with no fee rate, say) are
  // found again every tick, and rows behind them never reached. Pass them.
  // A millisecond short of the last row, so rows tied with it that the batch
  // cut off are still found.
  if (full && candidate.getTime() < rows[0].createdAt.getTime()) {
    candidate = new Date(reached.getTime() - 1);
  }
  if (firstUnsettled !== null && firstUnsettled.getTime() - 1 < candidate.getTime()) {
    candidate = new Date(firstUnsettled.getTime() - 1);
  }
  if (candidate.getTime() > watermark.getTime()) {
    await prisma.orgBillingAccount.updateMany({
      where: { orgId, chargedThrough: { lt: candidate } },
      data: { chargedThrough: candidate },
    });
  }
  // Rows waiting for a price book wait whatever their age: so do the retries.
  if (!result.waiting) {
    // What the new rows left of the batch, and never less than the retry
    // bound, so a burst of failures drains as fast as new rows (review round 2).
    const room = Math.max(SWEEP_RETRY_BATCH, SWEEP_BATCH - rows.length);
    await retryFailedCharges(orgId, now, result, failedThisRun, room);
  }
  return result;
}

/**
 * A cost row whose charge was recorded as failed, as one that may be charged
 * (review round 1): a `FailedAiCharge` is written only after a charge was
 * tried, which happens only for a chargeable row, so the record proves it.
 * This keeps owed a row an older process wrote without the mark during a
 * rolling deploy, whose charge failed and was recorded.
 */
export function owedRow(row: AiCostLog): AiCostLog {
  return row.chargeable ? row : { ...row, chargeable: true };
}

/** The outcomes that settle a recorded failure: the row needs nothing more. */
const SETTLES: ReadonlySet<ChargeOutcome> = new Set<ChargeOutcome>([
  'charged',
  'already_charged',
  'not_charged',
  'no_org',
]);

/**
 * A write to a record in the retry pass, which never throws: one that fails
 * is logged and the pass goes on to the next record (review round 3). Nothing
 * is lost: a record not deleted is found charged next time and deleted then.
 */
async function bookkeeping(costLogId: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (error) {
    logger.error('billing: a waiting AI charge’s record could not be updated', {
      costLogId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Retry the org's recorded failed charges, whatever their age (t-1233): at
 * most `room` (what the new rows left of the batch, at least
 * {@link SWEEP_RETRY_BATCH}), the longest since tried first, so every
 * record is reached in turn. A charge that goes through, or finds the row
 * settled, deletes the record; one that fails again moves its last failure.
 * A record whose cost row has been pruned cannot be charged: it stays, failed
 * with `cost_row_missing`, for staff to write off. Adds to `result`.
 */
async function retryFailedCharges(
  orgId: string,
  now: Date,
  result: ChargeSweepResult,
  triedThisRun: ReadonlySet<string>,
  room: number
): Promise<void> {
  const records = await prisma.failedAiCharge.findMany({
    // Not one this run has just recorded: it was tried a moment ago.
    where: { orgId, costLogId: { notIn: [...triedThisRun] } },
    orderBy: [{ lastFailedAt: 'asc' }, { costLogId: 'asc' }],
    take: room,
    select: { costLogId: true },
  });
  if (records.length === 0) return;
  const rows = await prisma.aiCostLog.findMany({
    where: { id: { in: records.map((record) => record.costLogId) } },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const { costLogId } of records) {
    const row = byId.get(costLogId);
    if (!row) {
      await bookkeeping(costLogId, () =>
        prisma.failedAiCharge.updateMany({
          where: { costLogId },
          data: { lastFailedAt: now, lastError: 'cost_row_missing' },
        })
      );
      result.failed += 1;
      continue;
    }
    let outcome: ChargeOutcome;
    try {
      outcome = await chargeCostRow(owedRow(row));
    } catch (error) {
      logger.error('billing: a waiting AI charge failed again; it is retried next tick', {
        costLogId,
        orgId,
        error: error instanceof Error ? error.message : String(error),
      });
      // Update only: a record staff wrote off meanwhile stays written off. A
      // failed update loses nothing: the record is still there (review round 2).
      await recordChargeFailure(row, failureCodeOf(error), now, { create: false });
      result.failed += 1;
      continue;
    }
    if (!SETTLES.has(outcome)) {
      // Not charged and not failed (no price book for it): moved to the back
      // of the queue, so it cannot hold the batch's places every run. Its last
      // error stays the one that made it wait (review round 2).
      await bookkeeping(costLogId, () =>
        prisma.failedAiCharge.updateMany({ where: { costLogId }, data: { lastFailedAt: now } })
      );
      continue;
    }
    await bookkeeping(costLogId, () => prisma.failedAiCharge.deleteMany({ where: { costLogId } }));
    if (outcome === 'charged') result.charged += 1;
    else result.settled += 1;
  }
}
