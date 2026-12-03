/**
 * Admin Orchestration — Pairwise verdicts on an experiment (Phase 3.5a).
 *
 * POST /api/v1/admin/orchestration/experiments/:id/verdicts
 *
 * Body: `{ judgeAgentSlug, variantAId, variantBId }`. Loads both
 * variants' per-case `AiEvaluationCaseResult` rows, joins them by
 * `casePosition`, and invokes the `pairwise_judge_agent` grader once
 * per pair. Result (tally + per-case verdicts) is persisted as JSON
 * on `AiExperiment.pairwiseVerdict` and returned inline so the
 * compare page can re-render without a follow-up GET.
 *
 * Capped at 100 paired cases — beyond that the latency + judge spend
 * outweighs the value, and the operator should use a smaller dataset.
 * Rerunning overwrites the prior tally.
 *
 * Authentication: Admin role required + experiment ownership (cross-user
 * access returns 404 to avoid leaking experiment existence).
 *
 * Sub-cap: 5/min/session-user via `pairwiseVerdictLimiter` — each call
 * drives up to 100 judge LLM invocations, so the limit is tighter than
 * the section tier's 120/min.
 */

import type { Prisma } from '@prisma/client';
import { withAdminAuth } from '@/lib/auth/guards';
import {
  experimentVisibilityWhere,
  experimentAccessBasis,
  logExperimentAccess,
} from '@/lib/orchestration/access/experiment-access';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api/errors';
import { validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { runPairwiseVerdictSchema } from '@/lib/validations/orchestration-evaluations';
import { pairwiseVerdictLimiter, createRateLimitResponse } from '@/lib/security/rate-limit';
import { pairwiseJudgeAgentGrader } from '@/lib/orchestration/evaluations/graders/pairwise/judge-agent';
import type { PairwiseVerdictCase, PairwiseVerdictSummary } from '@/types/orchestration';
import { platformSlugWhere } from '@/lib/orchestration/agents/platform-agent-guard';
import { datasetVisibilityWhere } from '@/lib/orchestration/access/dataset-access';
import {
  isSameQuestion,
  loadScoredCases,
} from '@/lib/orchestration/evaluations/datasets/scored-cases';

type Params = { id: string };

const MAX_CASES_FOR_SYNC = 100;

export const POST = withAdminAuth<Params>(
  async (request, session, { params }) => {
    const log = await getRouteLogger(request);
    const { id } = await params;

    const rl = pairwiseVerdictLimiter.check(session.user.id);
    if (!rl.success) {
      log.warn('Pairwise verdict rate limit exceeded', {
        userId: session.user.id,
        experimentId: id,
        remaining: rl.remaining,
        reset: rl.reset,
      });
      return createRateLimitResponse(rl);
    }

    const body = await validateRequestBody(request, runPairwiseVerdictSchema);

    // Ownership in the `where`, not a post-fetch comparison — same spelling as
    // every other route in this family. Cross-user 404 so a foreign experiment's
    // existence never leaks.
    const experiment = await prisma.aiExperiment.findFirst({
      where: { AND: [experimentVisibilityWhere(session), { id }] },
      select: {
        id: true,
        // Not for the ownership test — the `where` above settles that — but so
        // the write at the end can pin itself to the owner this read saw, and
        // so the audit row can say which of the two reasons admitted it.
        createdBy: true,
        name: true,
        datasetId: true,
        variants: {
          select: { id: true, label: true, evaluationRunId: true },
        },
      },
    });
    if (!experiment) {
      throw new NotFoundError(`Experiment ${id} not found`);
    }

    // Narrowing for the type, not re-checking the boundary: the `where` above
    // admits only 'owner' and 'orphan' rows, so this cannot be null. It used to
    // fall back to `?? 'orphan'`, which filed a null — the exact state a
    // widening regression produces — as an ordinary orphan read, in the log an
    // operator would use to notice that regression. A 404 keeps the signal.
    // Read here rather than beside the audit call at the end: the judging below
    // is slow, and this must not be the thing that throws after it.
    const basis = experimentAccessBasis(experiment, session.user.id);
    if (!basis) throw new NotFoundError(`Experiment ${id} not found`);

    const variantA = experiment.variants.find((v) => v.id === body.variantAId);
    const variantB = experiment.variants.find((v) => v.id === body.variantBId);
    if (!variantA || !variantB) {
      throw new ValidationError('Both variantAId and variantBId must belong to this experiment');
    }
    if (!variantA.evaluationRunId || !variantB.evaluationRunId) {
      throw new ValidationError(
        'Both variants must have an AiEvaluationRun before verdicts can be computed'
      );
    }

    if (!experiment.datasetId) {
      throw new ValidationError(
        'Experiment has no dataset — verdicts need dataset-driven variants'
      );
    }

    // Both runs must be the caller's: an orphan experiment can have been run by
    // another admin, whose results the reads below would not return — judging
    // nothing and writing an empty verdict over the stored one.
    const runIds = [...new Set([variantA.evaluationRunId, variantB.evaluationRunId])];
    const ownRuns = await prisma.aiEvaluationRun.findMany({
      where: { id: { in: runIds }, userId: session.user.id },
      select: { id: true, status: true, datasetContentHash: true },
    });
    if (ownRuns.length !== runIds.length) {
      throw new ValidationError(
        'Both variants must have been run by you before verdicts can be computed'
      );
    }

    // Both runs must also have finished. A queued, running, failed or cancelled
    // run has partial results or none, and judging them would overwrite the
    // stored verdict with a comparison of incomplete data. Tested after the
    // ownership check, not folded into its `where`: that would refuse an
    // unfinished run of the caller's as "not run by you".
    const unfinished = ownRuns.filter((r) => r.status !== 'completed');
    if (unfinished.length > 0) {
      throw new ValidationError(
        'Both variants must have a completed AiEvaluationRun before verdicts can be computed',
        { runs: unfinished.map((r) => ({ id: r.id, status: r.status })) }
      );
    }

    // Defence in depth on the bound dataset, the same check `run` makes and for
    // the same reason: create-time validation at `POST /experiments` is the only
    // thing binding a dataset today, and a future writer adding a second
    // create path — or a PATCH that accepts `datasetId`, which the update schema
    // deliberately does not — would otherwise re-open the cross-user hole here.
    //
    // This route needs it more than `run` does. `run` reads the dataset's
    // `contentHash` and `caseCount`; this one returns `datasetCase.input` and
    // `expectedOutput` for every case in the `perCase` payload, so the same
    // miss would hand back another admin's dataset content rather than start a
    // run against it.
    //
    // Three cases, exactly as for the experiment itself: `AiDataset.userId` is
    // `SetNull` too, so an erasure orphans the dataset alongside the experiment
    // and a bare `!== session.user.id` would make a claimed orphan unscoreable
    // (t-678).
    //
    // Read on its own, through the dataset's visibility, rather than included:
    // the owner layer (§115) refuses an included dataset that is not the
    // caller's with a bare 404, before this check could name the dataset.
    const dataset = await prisma.aiDataset.findFirst({
      where: { AND: [datasetVisibilityWhere(session), { id: experiment.datasetId }] },
      select: { caseCount: true },
    });
    // Names the DATASET, not the experiment — see the same refusal in `run`.
    // Reachable with an experiment that is unambiguously the caller's, once
    // another admin claims an orphan dataset they had legitimately bound.
    if (!dataset) throw new NotFoundError(`Experiment ${id} dataset not found`);
    if (dataset.caseCount > MAX_CASES_FOR_SYNC) {
      throw new ConflictError(
        `Pairwise verdicts cap at ${MAX_CASES_FOR_SYNC} cases — this dataset has ${dataset.caseCount}. Use a smaller dataset.`
      );
    }

    const judgeAgent = await prisma.aiAgent.findFirst({
      // As the grader will load it: a platform slug is its system row (§116).
      where: { slug: body.judgeAgentSlug, ...platformSlugWhere(body.judgeAgentSlug) },
      select: { id: true, kind: true, isActive: true },
    });
    if (!judgeAgent) {
      throw new ValidationError(`Judge agent "${body.judgeAgentSlug}" not found`);
    }
    if (judgeAgent.kind !== 'judge' || !judgeAgent.isActive) {
      throw new ValidationError(`Agent "${body.judgeAgentSlug}" is not an active judge agent`);
    }

    // Each variant's results, from runs the caller may read: the run routes'
    // rule, and what lets the owner layer (§115) see the reads are confined.
    const [resultsA, resultsB] = await Promise.all([
      prisma.aiEvaluationCaseResult.findMany({
        where: { runId: variantA.evaluationRunId, run: { userId: session.user.id } },
        select: {
          id: true,
          runId: true,
          casePosition: true,
          subjectOutput: true,
          datasetCaseId: true,
          scoredCase: true,
        },
      }),
      prisma.aiEvaluationCaseResult.findMany({
        where: { runId: variantB.evaluationRunId, run: { userId: session.user.id } },
        select: {
          id: true,
          runId: true,
          casePosition: true,
          subjectOutput: true,
          datasetCaseId: true,
          scoredCase: true,
        },
      }),
    ]);
    // The case each variant scored, through the dataset's visibility — checked
    // above, so every one is here unless the dataset changed hands since.
    const scored = await loadScoredCases(
      [...resultsA, ...resultsB],
      ownRuns,
      datasetVisibilityWhere(session)
    );

    const bByPosition = new Map<number, { output: string; resultId: string }>();
    for (const r of resultsB) {
      bByPosition.set(r.casePosition, { output: r.subjectOutput, resultId: r.id });
    }

    // Pair up by position. Skip positions one side is missing — that case is
    // recorded as a failure with a clarifying error string.
    const pairs: Array<{
      position: number;
      userInput: string;
      expectedOutput?: string;
      outputA: string;
      outputB: string;
    }> = [];
    const missing: PairwiseVerdictCase[] = [];

    for (const r of resultsA) {
      const b = bByPosition.get(r.casePosition);
      const datasetCase = scored.get(r.id);
      if (datasetCase === undefined) {
        missing.push({
          casePosition: r.casePosition,
          verdict: 'tie',
          reasoning: 'the dataset case is no longer one you may see',
          error: 'missing_dataset_case',
        });
        continue;
      }
      const userInput =
        typeof datasetCase.input === 'string'
          ? datasetCase.input
          : JSON.stringify(datasetCase.input);
      if (b === undefined) {
        missing.push({
          casePosition: r.casePosition,
          verdict: 'tie',
          reasoning: 'variant B has no result for this case',
          error: 'missing_variant_b_result',
        });
        continue;
      }
      const caseB = scored.get(b.resultId);
      if (caseB === undefined) {
        missing.push({
          casePosition: r.casePosition,
          verdict: 'tie',
          reasoning: 'the dataset case is no longer one you may see',
          error: 'missing_dataset_case',
        });
        continue;
      }
      // The judge is given the question both variants answered, so it must
      // know that question exactly: a result whose scored case was not kept,
      // on a dataset edited since, cannot be judged.
      if (!datasetCase.recorded || !caseB.recorded) {
        missing.push({
          casePosition: r.casePosition,
          verdict: 'tie',
          reasoning:
            'the case this result was scored against was not kept, and the dataset has changed since',
          error: 'scored_case_unknown',
        });
        continue;
      }
      // Two outputs are comparable only as answers to the same question.
      if (!isSameQuestion(datasetCase, caseB)) {
        missing.push({
          casePosition: r.casePosition,
          verdict: 'tie',
          reasoning: 'the case was edited between the two variants’ runs',
          error: 'case_changed_between_variants',
        });
        continue;
      }
      pairs.push({
        position: r.casePosition,
        userInput,
        ...(datasetCase.expectedOutput ? { expectedOutput: datasetCase.expectedOutput } : {}),
        outputA: r.subjectOutput,
        outputB: b.output,
      });
    }

    // Also catch positions present in B but missing from A.
    const aPositions = new Set(resultsA.map((r) => r.casePosition));
    for (const r of resultsB) {
      if (!aPositions.has(r.casePosition)) {
        missing.push({
          casePosition: r.casePosition,
          verdict: 'tie',
          reasoning: 'variant A has no result for this case',
          error: 'missing_variant_a_result',
        });
      }
    }

    const perCase: PairwiseVerdictCase[] = [];
    const counts = { A: 0, B: 0, tie: 0 };
    let casesScored = 0;
    let casesFailed = missing.length;

    for (const pair of pairs) {
      const judgeResult = await pairwiseJudgeAgentGrader.grade({
        userInput: pair.userInput,
        outputA: pair.outputA,
        outputB: pair.outputB,
        ...(pair.expectedOutput ? { expectedOutput: pair.expectedOutput } : {}),
        judge: { userId: session.user.id },
        config: { judgeAgentSlug: body.judgeAgentSlug },
      });
      // Grader signals failure by prefixing reasoning with its slug; verdict
      // is forced to 'tie' in that path. Treat as a failed pair so the tally
      // isn't polluted by infrastructure noise.
      const isError = judgeResult.reasoning.startsWith('pairwise_judge_agent');
      if (isError) {
        casesFailed += 1;
        perCase.push({
          casePosition: pair.position,
          verdict: judgeResult.verdict,
          reasoning: judgeResult.reasoning,
          error: 'judge_failed',
        });
      } else {
        casesScored += 1;
        counts[judgeResult.verdict] += 1;
        perCase.push({
          casePosition: pair.position,
          verdict: judgeResult.verdict,
          reasoning: judgeResult.reasoning,
        });
      }
    }

    const summary: PairwiseVerdictSummary = {
      judgeAgentSlug: body.judgeAgentSlug,
      variantAId: variantA.id,
      variantBId: variantB.id,
      computedAt: new Date().toISOString(),
      casesScored,
      casesFailed,
      counts,
      perCase: [...perCase, ...missing].sort((a, b) => a.casePosition - b.casePosition),
    };

    // Pinned to the ownership the read at the top of this handler saw. The
    // judging above is slow, so this window is the widest in the family; an
    // orphan claimed meanwhile must not have a verdict written onto it by the
    // admin who no longer holds it.
    await prisma.aiExperiment.update({
      where: { id, createdBy: experiment.createdBy },
      data: { pairwiseVerdict: summary as unknown as Prisma.InputJsonValue },
    });

    // This write recorded nothing before t-687 — the only mutation in the
    // family that left no audit row at all. `'always'`, like the other three:
    // overwriting an experiment's stored verdict is a config change whoever
    // reads the result afterwards may need to place.
    logExperimentAccess({
      adminUserId: session.user.id,
      experimentId: id,
      experimentName: experiment.name,
      basis,
      action: 'experiment.verdict_compute',
      record: 'always',
      extra: {
        judgeAgentSlug: body.judgeAgentSlug,
        variantAId: variantA.id,
        variantBId: variantB.id,
        casesScored,
        casesFailed,
      },
      clientIp: getClientIP(request),
    });

    log.info('Pairwise verdict computed', {
      experimentId: id,
      judgeAgentSlug: body.judgeAgentSlug,
      variantAId: variantA.id,
      variantBId: variantB.id,
      casesScored,
      casesFailed,
      counts,
    });

    return successResponse(summary);
  },
  {
    tier: 'org',
    ownership: {
      decidedBy: 'self',
      because:
        "Reads and writes one experiment under the caller's visible clause — theirs, or unowned where the policy allows — and reaches case results only through that experiment's own variant run ids. The judge agent it invokes is an AiAgent, which is admin-global by design and carries nobody's rows.",
    },
  }
);
