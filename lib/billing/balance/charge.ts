/**
 * Charging AI use to the ledger (§144 t-1216,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`).
 *
 * **Inline, after the cost row commits.** `writeCostLog` calls
 * {@link chargeCostRowQuietly} with the row it just created, as a second
 * transaction: price it, then under a prepaid way debit it, under postpaid
 * record it. A failure is logged and swallowed, so a failed charge never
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
 * **Not charged, no entry**: a local call, a call on the org's own key with
 * no own-key fee, an exempt org. Pricing them again gives the same answer, so
 * they are settled without one. **Charged and zero** (rounds to nothing, or
 * `refused_unpriced` / `unpriced_cost`): an entry of zero with the reason, so
 * the sweep does not return to it.
 */

import { Prisma, type AiCostLog } from '@prisma/client';

import type { AiCharging, AiCostRow } from '@/lib/billing/ai-charging';
import { isExemptOrg } from '@/lib/billing/balance/gate';
import {
  AccountOrgMissingError,
  SWEEP_SLACK_MS,
  withAccountLock,
} from '@/lib/billing/balance/ledger';
import { aiCharging } from '@/lib/billing/plans';
import { AiPricingError, priceAiCall, type AiCharge } from '@/lib/billing/pricing-rules';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { isMultiTenant, orgIdForCall, runAsOrg, runAsSystem } from '@/lib/tenancy/context';

/** How old a cost row must be before the sweep charges it: the inline charge's window. */
export const SWEEP_MIN_AGE_MS = 60 * 1000;

/** How far behind the newest settled row the watermark stays. */
export const SWEEP_TRAIL_MS = 60 * 60 * 1000;

/**
 * How far back the sweep ever looks: a day. Rows older than that are left
 * uncharged, so time an org was exempt, or charging was off, is not charged
 * when it ends (the watermark does not move while nothing is charged).
 */
export const SWEEP_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** The most cost rows one org's sweep charges in a tick. */
export const SWEEP_BATCH = 200;

/** What charging one cost row did. */
export type ChargeOutcome =
  /** No way to charge is chosen. */
  | 'off'
  /** The row has no org (detached, or written outside one). */
  | 'no_org'
  /** Priced as never charged (local, own key with no fee, exempt): settled with no entry. */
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

/**
 * Charge one cost row: price it as of its `createdAt` under the org's
 * version and terms, then debit it (prepaid) or record it (postpaid), once.
 * Throws on a database or pricing failure; {@link chargeCostRowQuietly} is
 * the form that never does.
 */
export async function chargeCostRow(row: AiCostLog): Promise<ChargeOutcome> {
  const charging = aiCharging();
  if (!charging) return 'off';
  const orgId = row.orgId;
  if (orgId === null) return 'no_org';
  if (neverCharged(charging, row) || isExemptOrg(charging, orgId)) return 'not_charged';

  // Priced before the account row is taken, so the lock is held for a few
  // statements, not for the price book reads. The currency read here is
  // checked again under the lock, since it can be fixed meanwhile.
  const account = await runAsOrg(orgId, () =>
    prisma.orgBillingAccount.findUnique({ where: { orgId }, select: { currency: true } })
  );
  let charge: AiCharge;
  try {
    charge = await priceAiCall({
      orgId,
      at: row.createdAt,
      cost: costRowOf(row),
      currency: account?.currency ?? null,
    });
  } catch (error) {
    if (error instanceof AiPricingError) {
      return error.code === 'no_price_book' ? 'no_price_book' : 'off';
    }
    throw error;
  }
  if (settledWithoutEntry(charge)) return 'not_charged';

  const fields = {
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

  try {
    return await withAccountLock(orgId, async (ledger) => {
      // Under the account row, so the other path's part 0 is either committed
      // and seen here, or not yet started.
      const done = await ledger.tx.billingLedgerEntry.findUnique({
        where: { costLogId_part: { costLogId: row.id, part: 0 } },
        select: { id: true },
      });
      if (done) return 'already_charged';
      // Priced unlocked, in the currency the account held then. A webhook may
      // have fixed another since (an account with no currency, no charge yet):
      // this charge is left to the sweep, which prices it again.
      if (ledger.account.currency !== (account?.currency ?? null)) {
        throw new Error(
          "The org's billing currency changed while the call was priced; the sweep prices it again"
        );
      }
      if (charging.way === 'postpaid') {
        await ledger.record('USAGE', -charge.chargeMicros, fields);
      } else {
        await ledger.draw('USAGE', charge.chargeMicros, fields);
      }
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
 * logged and left to the sweep.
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
    return 'failed';
  }
}

/** What one org's sweep did. */
export interface ChargeSweepResult {
  charged: number;
  failed: number;
  /** Rows priced as never charged, settled with no entry. */
  settled: number;
  /** The org's rows wait for a published price book. */
  waiting: boolean;
}

const EMPTY: ChargeSweepResult = { charged: 0, failed: 0, settled: 0, waiting: false };

/**
 * The per-org maintenance job behind the inline charge (`aiChargeSweep`).
 * Runs as the org the job visits. At rest, under no way to charge, and for an
 * exempt org it makes no query.
 *
 * **Whether it is failing** (t-1224). A run that throws, or leaves a row it
 * could not charge (`failed`), is a failed run; one that does neither
 * succeeded. A row waiting for a price book is neither: config health says
 * that already. The first failed run sets the account's
 * `chargeSweepFailingSince`, later ones keep it, and a run that succeeds
 * clears it, each in a write of its own after the run, outside any charge's
 * transaction, so a failing charge cannot take the record with it. Config
 * health lists an org whose value is 24 hours old ({@link failingChargeSweeps}).
 */
export async function aiChargeSweep(now: Date = new Date()): Promise<ChargeSweepResult> {
  const charging = aiCharging();
  const orgId = orgIdForCall();
  if (!charging || orgId === null || isExemptOrg(charging, orgId)) return EMPTY;

  // What the run read of the record, so a run that succeeds writes only when
  // there is something to clear.
  const seen: SweepSeen = { read: false, failingSince: null };
  let result: ChargeSweepResult;
  try {
    result = await sweepOrg(charging, orgId, now, seen);
  } catch (error) {
    await recordSweepOutcome(orgId, false, now, seen);
    throw error;
  }
  if (result.failed > 0) await recordSweepOutcome(orgId, false, now, seen);
  // A run that stopped at a row waiting for a price book did not try the rows
  // after it: neither a failure nor a success, so the record stands.
  else if (seen.failingSince !== null && !result.waiting) {
    await recordSweepOutcome(orgId, true, now, seen);
  }
  return result;
}

/** What one run read of the account's failure record. */
interface SweepSeen {
  /** Whether the run read the account row (it existed). */
  read: boolean;
  failingSince: Date | null;
}

/**
 * Record whether an org's sweep run succeeded: a failure sets
 * `chargeSweepFailingSince` when it is not set, a success clears it. A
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

/** How long an org's sweep must have been failing before config health lists it. */
export const SWEEP_FAILING_ALERT_MS = 24 * 60 * 60 * 1000;

/** An org whose charge sweep has failed for {@link SWEEP_FAILING_ALERT_MS} or more. */
export interface FailingChargeSweep {
  orgId: string;
  orgName: string;
}

/**
 * Orgs whose AI charge sweep has been failing for 24 hours or more, by id
 * and name only, oldest failure first, at most 100. Exempt and suspended orgs
 * are left out (the sweep no longer visits them, so their record would never
 * clear).
 * Empty when the app chose no way to charge.
 */
export async function failingChargeSweeps(now: Date = new Date()): Promise<FailingChargeSweep[]> {
  const charging = aiCharging();
  if (!charging) return [];
  const before = new Date(now.getTime() - SWEEP_FAILING_ALERT_MS);
  const read = () =>
    prisma.orgBillingAccount.findMany({
      // An org the job no longer visits (suspended) would never clear.
      where: { chargeSweepFailingSince: { lte: before }, org: { status: 'ACTIVE' } },
      orderBy: [{ chargeSweepFailingSince: 'asc' }, { orgId: 'asc' }],
      select: { orgId: true, org: { select: { name: true } } },
    });
  const rows = isMultiTenant()
    ? await runAsSystem('billing: orgs whose charge sweep is failing', read)
    : await read();
  return rows
    .filter((row) => !isExemptOrg(charging, row.orgId))
    .slice(0, 100)
    .map((row) => ({ orgId: row.orgId, orgName: row.org.name }));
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
      AND c."isLocal" = false
      AND (${charging.ownKeyFee} OR c."ownKey" = false)
      AND NOT EXISTS (
        SELECT 1 FROM "billing_ledger_entry" e WHERE e."costLogId" = c."id" AND e."part" = 0
      )
    ORDER BY c."createdAt" ASC, c."id" ASC
    LIMIT ${SWEEP_BATCH}`;

  const result: ChargeSweepResult = { ...EMPTY };
  let firstUnsettled: Date | null = null;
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

  // The watermark passes settled rows only, and trails the newest row looked
  // at by an hour. A full batch may have more behind it, so it stops at the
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
  return result;
}
