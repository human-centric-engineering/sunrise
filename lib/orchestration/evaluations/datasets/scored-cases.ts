/**
 * The case behind each evaluation result, as the result was scored against
 * it, read through the dataset's visibility (§115 t-803, #1249 t-1180).
 *
 * **What was scored.** A case can be edited after a run (`PATCH
 * …/datasets/:id/cases/:position`), so the live `AiDatasetCase` row is not a
 * record of what a past result was graded on. The worker copies the case it
 * graded onto the result (`AiEvaluationCaseResult.scoredCase`), and this
 * returns that copy, marked `recorded: true`. A row with no copy (written
 * before the column existed) gets the live case. That is still exact while
 * the dataset's `contentHash` equals the hash its run pinned at queue time —
 * nothing in the dataset has changed since — and is `recorded: true` then,
 * the rule the migration's backfill applied once. Otherwise it is
 * `recorded: false`: the case as it is now, which may have changed since it
 * was scored, and readers must say so or leave it out.
 *
 * **Who may see it.** A case result reaches its case through a to-one
 * relation, and a case's owner is its dataset's. The owner layer
 * (`lib/db/owner-extension.ts`) can check a to-one on the row it returns only
 * when that row carries its own owner column, so it refuses
 * `include: { datasetCase }` for a narrowed caller. Callers read the results
 * first, confined to runs they may read, and the cases here, narrowed to the
 * datasets `datasetWhere` admits — usually `datasetVisibilityWhere(session)`.
 * The stored copy is held to the same rule: a run made from a dataset another
 * member has since claimed keeps its scores and outputs, and its cases come
 * back absent, copy or not.
 */
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { hashDatasetCases } from '@/lib/orchestration/evaluations/datasets/hash';

/** What a case result shows of the case it scored. */
export interface ScoredCase {
  input: Prisma.JsonValue;
  expectedOutput: string | null;
  metadata: Prisma.JsonValue;
  referenceCitations: Prisma.JsonValue;
  /**
   * `true`: exactly the case this result was scored against. `false`: the
   * case as it stands now, which may have been edited since it was scored.
   */
  recorded: boolean;
}

/** The result fields this reads: which case, its run, and the copy the worker kept. */
export interface ScoredCaseResult {
  id: string;
  runId: string;
  datasetCaseId: string;
  scoredCase: Prisma.JsonValue | null;
}

/** The run fields this reads: the dataset hash it pinned when it was queued. */
export interface ScoredCaseRun {
  id: string;
  datasetContentHash: string;
}

/** The case fields the worker copies onto a result. */
export interface ScoredCaseSource {
  input: Prisma.JsonValue;
  expectedOutput: string | null;
  metadata: Prisma.JsonValue;
  referenceCitations: Prisma.JsonValue;
}

const jsonValue = z.custom<Prisma.JsonValue>((value) => value !== undefined);

/**
 * The stored copy's shape. A key the worker writes as `null` is JSON null in
 * the column, so each field is required and nullable.
 */
const storedScoredCaseSchema = z.object({
  input: jsonValue,
  expectedOutput: z.string().nullable(),
  metadata: jsonValue.nullable(),
  referenceCitations: jsonValue.nullable(),
});

/**
 * The copy of a case the worker stores on the result it scored: every field a
 * grader could read, with absent ones as `null` so the copy is complete.
 */
export function toScoredCase(source: ScoredCaseSource): Prisma.InputJsonObject {
  return {
    input: source.input,
    expectedOutput: source.expectedOutput,
    metadata: source.metadata,
    referenceCitations: source.referenceCitations,
  };
}

/**
 * The case each result was scored against, by result id, for the results
 * whose dataset `datasetWhere` admits. A result whose dataset is not admitted
 * is absent. `runs` are the results' runs, for the hash each pinned; a result
 * whose run is not among them is never taken to match its dataset.
 */
export async function loadScoredCases(
  results: readonly ScoredCaseResult[],
  runs: readonly ScoredCaseRun[],
  datasetWhere: Prisma.AiDatasetWhereInput
): Promise<Map<string, ScoredCase>> {
  if (results.length === 0) return new Map();
  const rows = await prisma.aiDatasetCase.findMany({
    where: { id: { in: [...new Set(results.map((r) => r.datasetCaseId))] }, dataset: datasetWhere },
    select: {
      id: true,
      datasetId: true,
      input: true,
      expectedOutput: true,
      metadata: true,
      referenceCitations: true,
    },
  });
  const live = new Map(rows.map((r) => [r.id, r]));

  // Only a result without a copy needs its dataset's current hash.
  const copyless = results.filter(
    (r) => !storedScoredCaseSchema.safeParse(r.scoredCase).success && live.has(r.datasetCaseId)
  );
  const currentHash = new Map<string, string>();
  if (copyless.length > 0) {
    const datasetIds = [
      ...new Set(copyless.flatMap((r) => live.get(r.datasetCaseId)?.datasetId ?? [])),
    ];
    const datasets = await prisma.aiDataset.findMany({
      where: { AND: [datasetWhere, { id: { in: datasetIds } }] },
      select: { id: true, contentHash: true },
    });
    for (const d of datasets) currentHash.set(d.id, d.contentHash);
  }
  const pinnedHash = new Map(runs.map((r) => [r.id, r.datasetContentHash]));

  const out = new Map<string, ScoredCase>();
  for (const result of results) {
    // Visibility first, whichever copy is returned.
    const current = live.get(result.datasetCaseId);
    if (current === undefined) continue;
    const stored = storedScoredCaseSchema.safeParse(result.scoredCase);
    if (stored.success) {
      out.set(result.id, {
        input: stored.data.input,
        expectedOutput: stored.data.expectedOutput,
        metadata: stored.data.metadata,
        referenceCitations: stored.data.referenceCitations,
        recorded: true,
      });
    } else {
      const pinned = pinnedHash.get(result.runId);
      out.set(result.id, {
        input: current.input,
        expectedOutput: current.expectedOutput,
        metadata: current.metadata,
        referenceCitations: current.referenceCitations,
        // Unchanged since the run was queued: the live case is what was graded.
        recorded: pinned !== undefined && pinned === currentHash.get(current.datasetId),
      });
    }
  }
  return out;
}

/**
 * Whether two scored cases put the same question: the same `input` (what the
 * subject was given) and `expectedOutput` (what a judge compares against),
 * compared as the dataset hash compares cases, so key order inside JSON does
 * not matter. `metadata` and `referenceCitations` are not compared: a retag
 * between two runs does not change what either subject answered.
 */
export function isSameQuestion(a: ScoredCase, b: ScoredCase): boolean {
  const fingerprint = (c: ScoredCase): string =>
    hashDatasetCases([{ position: 0, input: c.input, expectedOutput: c.expectedOutput }]);
  return fingerprint(a) === fingerprint(b);
}
