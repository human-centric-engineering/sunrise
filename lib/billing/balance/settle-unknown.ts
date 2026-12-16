/**
 * Settling AI use whose chargeability is not known (§144 t-1240,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`).
 *
 * A process whose billing init failed has the app's AI charging and its
 * exempt rule rolled back with the rest of the setup, so it cannot say
 * whether a call may be charged. `logCost` writes such a row's `chargeable`
 * as null, not known ({@link chargeableAtCall}). A healthy process can ask
 * the rule, so this job, run by the maintenance tick in every process, decides
 * each such row by the app's rule then:
 *
 * - **an exempt org's rows become not chargeable**, in one statement per org
 *   that matches only rows still not known;
 * - **every other org's rows become chargeable and are charged**, if the
 *   install had a billing account (so charged for AI) when the call was made,
 *   else not chargeable; each in
 *   one transaction under the account row the charge takes
 *   ({@link settleUnknownCostRow}), so a row is decided once and charged at
 *   most once, whatever its age.
 *
 * An `exempt()` that throws charges the org, as everywhere else. While the
 * app does not charge for AI use (at rest, or this process's own init failed)
 * the job makes no query and the rows are left as they are, never charged.
 *
 * **What a tick costs.** One read: the oldest {@link SETTLE_BATCH} rows that
 * are not known and have an org (and, only when there are some, one
 * aggregate for when the install's first billing account opened), through the partial index
 * `ai_cost_log_chargeable_unknown` (`createdAt`, `id`, only those rows). With
 * none, that is a probe of an empty index, once per tick for the whole
 * install, not per org. With many, the tick decides at most
 * {@link SETTLE_BATCH} rows: per exempt org among them one update, and per
 * charged row the charge's own pricing and transaction, as the sweep's
 * charge of one row costs. The rest wait for the next tick, oldest first.
 */

import type { AiCostLog } from '@prisma/client';

import { isExemptOrg } from '@/lib/billing/balance/gate';
import {
  failureCodeOf,
  owedRow,
  recordChargeFailure,
  settleUnknownCostRow,
  type ChargeOutcome,
} from '@/lib/billing/balance/charge';
import { aiCharging } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { runAsOrg } from '@/lib/tenancy/context';

/** The most not-known rows one tick decides, across every org. */
export const SETTLE_BATCH = 200;

/** What one run of {@link settleUnknownCharges} did. */
export interface SettleUnknownResult {
  /** Rows of exempt orgs decided not chargeable. */
  exempt: number;
  /** Rows decided chargeable and charged (an entry written). */
  charged: number;
  /** Rows decided chargeable that need no entry (local, own key with no fee), or decided meanwhile by another process. */
  settled: number;
  /** Rows whose charge failed: recorded as waiting charges, retried by the sweep. */
  failed: number;
  /** No price book is published: the rows wait, not known. */
  waiting: boolean;
}

const EMPTY: SettleUnknownResult = { exempt: 0, charged: 0, settled: 0, failed: 0, waiting: false };

/**
 * The `aiChargeSettle` maintenance job: decide and charge the oldest
 * not-known cost rows. Runs once per tick for the install (system scope);
 * acts as each org it writes for. Never throws for one row: a failed charge
 * is recorded as a waiting charge (`FailedAiCharge`), which the sweep retries
 * whatever its age, and the row is marked chargeable so it is not decided
 * again.
 */
export async function settleUnknownCharges(now: Date = new Date()): Promise<SettleUnknownResult> {
  const charging = aiCharging();
  // At rest, or this process's own init failed: nothing can be decided here.
  if (!charging) return EMPTY;

  const rows = await prisma.aiCostLog.findMany({
    // Matches the partial index's predicate, so the read is the index's.
    where: { chargeable: null, orgId: { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: SETTLE_BATCH,
  });
  if (rows.length === 0) return EMPTY;
  // When the app first charged, as far as the database can say: the install's
  // first billing account (accounts are opened only while it charges). Read
  // once, only when there are rows, under the job's system scope.
  const first = await prisma.orgBillingAccount.aggregate({ _min: { createdAt: true } });
  const chargingSince = first._min.createdAt;

  const byOrg = new Map<string, AiCostLog[]>();
  for (const row of rows) {
    if (row.orgId === null) continue;
    const list = byOrg.get(row.orgId);
    if (list) list.push(row);
    else byOrg.set(row.orgId, [row]);
  }

  const result: SettleUnknownResult = { ...EMPTY };
  for (const [orgId, orgRows] of byOrg) {
    if (isExemptOrg(charging, orgId)) {
      try {
        const { count } = await runAsOrg(orgId, () =>
          prisma.aiCostLog.updateMany({
            // Only rows still not known: a row another process decided stays.
            where: { orgId, chargeable: null, id: { in: orgRows.map((row) => row.id) } },
            data: { chargeable: false },
          })
        );
        result.exempt += count;
      } catch (error) {
        // One org's failure does not stop the others (review round 3).
        logger.error(
          'billing: an exempt org’s not-known AI use could not be decided; tried next tick',
          {
            orgId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        result.failed += orgRows.length;
      }
      continue;
    }
    for (const row of orgRows) {
      let outcome: ChargeOutcome;
      try {
        outcome = await settleUnknownCostRow(row, chargingSince);
      } catch (error) {
        logger.error(
          'billing: a cost row made while billing setup was broken could not be charged; the sweep retries it',
          {
            costLogId: row.id,
            orgId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
        await settleAsFailed(row, failureCodeOf(error), now, chargingSince);
        result.failed += 1;
        continue;
      }
      // The price book applies to every org: nothing more can be charged now.
      if (outcome === 'no_price_book') return { ...result, waiting: true };
      if (outcome === 'charged') result.charged += 1;
      // Decided, with nothing to charge. `off` and `no_org` decided nothing:
      // not counted, so a row left as it was is not reported as work (round 2).
      else if (outcome === 'not_charged' || outcome === 'already_charged') result.settled += 1;
    }
  }
  return result;
}

/**
 * A not-known row of a charged org whose charge failed. A row from before
 * charging was on is decided not chargeable, as it would have been had the
 * charge gone through (review round 2). Any other is recorded first as a
 * waiting charge (the sweep retries one whatever its age, and treats it as
 * owed, {@link owedRow}), then marked chargeable so this job does not decide
 * it again. If the mark fails the row is still not known and the next tick
 * comes back to it; its charge cannot run twice (part 0 is unique). If the
 * record fails too, the row stays not known and is decided again next tick.
 */
async function settleAsFailed(
  row: AiCostLog,
  code: string,
  now: Date,
  chargingSince: Date | null
): Promise<void> {
  const orgId = row.orgId;
  if (orgId === null) return;
  const owed = chargingSince !== null && chargingSince.getTime() <= row.createdAt.getTime();
  if (owed && !(await recordChargeFailure(owedRow(row), code, now))) return;
  try {
    await runAsOrg(orgId, () =>
      prisma.aiCostLog.updateMany({
        where: { id: row.id, chargeable: null },
        data: { chargeable: owed },
      })
    );
  } catch (error) {
    logger.error(
      'billing: a waiting charge’s cost row could not be marked chargeable; it is decided again next tick',
      {
        costLogId: row.id,
        orgId,
        error: error instanceof Error ? error.message : String(error),
      }
    );
  }
}
