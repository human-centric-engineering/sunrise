/**
 * Deleting problem log entries past the app's retention period (t-1269).
 *
 * The period is `retentionDays` in `configureProblemLog()`
 * (`lib/app/problem-log.ts`), 90 days unless the app sets another. Runs as one
 * system job, not once per org, so a suspended org's entries go on time too.
 *
 * **A failed app init deletes nothing.** The period it meant to set is unknown,
 * and may be longer than Sunrise's.
 *
 * @see .context/errors/problem-log.md
 */

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { problemRetentionDays } from '@/lib/problem-log/registry';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows per delete. */
export const PROBLEM_RETENTION_BATCH = 1000;
/** Deletes per run. What is left goes in the next run, an hour later. */
export const PROBLEM_RETENTION_MAX_BATCHES = 20;

/** Delete expired entries, oldest first, a batch at a time. */
export async function pruneProblems(now: Date = new Date()): Promise<{ deleted: number }> {
  const days = problemRetentionDays();
  if (days === null) {
    logger.error(
      'problem-log: the app’s problem log init failed, so its retention period is unknown; no entry was deleted this run'
    );
    return { deleted: 0 };
  }
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  let deleted = 0;
  for (let batch = 0; batch < PROBLEM_RETENTION_MAX_BATCHES; batch += 1) {
    const rows = await prisma.orgProblem.findMany({
      where: { createdAt: { lt: cutoff } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: PROBLEM_RETENTION_BATCH,
    });
    if (rows.length === 0) break;
    const { count } = await prisma.orgProblem.deleteMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    deleted += count;
    if (rows.length < PROBLEM_RETENTION_BATCH || count === 0) break;
  }
  if (deleted > 0) logger.info('Problem log retention deleted entries', { deleted, cutoff });
  return { deleted };
}
