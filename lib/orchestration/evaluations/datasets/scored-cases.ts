/**
 * The case behind each evaluation result, as the result was scored against
 * it, read through the dataset's visibility (§115 t-803, #1249 t-1180).
 *
 * **What was scored.** A case can be edited after a run (`PATCH
 * …/datasets/:id/cases/:position`), so the live `AiDatasetCase` row is not a
 * record of what a past result was graded on. The worker copies the case it
 * graded onto the result (`AiEvaluationCaseResult.scoredCase`), and this
 * returns that copy, marked `recorded: true`. A row with no copy — written
 * before the column existed, against a dataset that has changed since — gets
 * the case as it stands now, marked `recorded: false`: the case may have
 * changed since it was scored, and readers must say so or leave it out.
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

/** The result fields this reads: which case, and the copy the worker kept. */
export interface ScoredCaseResult {
  id: string;
  datasetCaseId: string;
  scoredCase: Prisma.JsonValue | null;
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
 * is absent.
 */
export async function loadScoredCases(
  results: readonly ScoredCaseResult[],
  datasetWhere: Prisma.AiDatasetWhereInput
): Promise<Map<string, ScoredCase>> {
  if (results.length === 0) return new Map();
  const rows = await prisma.aiDatasetCase.findMany({
    where: { id: { in: [...new Set(results.map((r) => r.datasetCaseId))] }, dataset: datasetWhere },
    select: {
      id: true,
      input: true,
      expectedOutput: true,
      metadata: true,
      referenceCitations: true,
    },
  });
  const live = new Map(rows.map((r) => [r.id, r]));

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
      out.set(result.id, {
        input: current.input,
        expectedOutput: current.expectedOutput,
        metadata: current.metadata,
        referenceCitations: current.referenceCitations,
        recorded: false,
      });
    }
  }
  return out;
}

/**
 * Whether two scored cases are the same case content, compared as the
 * dataset hash compares cases (key order inside JSON does not matter).
 */
export function isSameScoredCase(a: ScoredCase, b: ScoredCase): boolean {
  const fingerprint = (c: ScoredCase): string =>
    hashDatasetCases([
      {
        position: 0,
        input: c.input,
        expectedOutput: c.expectedOutput,
        metadata: c.metadata,
        referenceCitations: c.referenceCitations,
      },
    ]);
  return fingerprint(a) === fingerprint(b);
}
