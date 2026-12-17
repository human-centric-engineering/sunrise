/**
 * OrchestrationEngine — platform-agnostic workflow executor.
 *
 * Mirrors `streamChat()` from `lib/orchestration/chat/streaming-handler.ts`:
 * returns an `AsyncIterable<ExecutionEvent>` that the API layer hands
 * to `sseResponse()` for SSE delivery. No Next.js, no Response, no
 * `NextRequest` — the engine never knows it's being served over HTTP.
 *
 * Lifecycle of a run:
 *
 *   1. `execute()` is called with a validated `WorkflowDefinition`,
 *      `inputData`, and `{ userId, budgetLimitUsd?, signal? }`.
 *   2. The engine creates an `AiWorkflowExecution` row (`status: 'running'`,
 *      empty trace) and yields `workflow_started`.
 *   3. Starting from `entryStepId`, the engine walks the DAG step by step:
 *        a. Emit `step_started`.
 *        b. Invoke the executor from the registry, wrapping it in the
 *           step's `errorStrategy` (`retry` / `fallback` / `skip` / `fail`).
 *        c. Merge the result into context, append a trace entry,
 *           checkpoint the DB row.
 *        d. Emit `step_completed`.
 *        e. Budget check — emit `budget_warning` at 80%, `workflow_failed`
 *           on overrun.
 *   4. Terminal event (`workflow_completed` / `workflow_failed`) flips
 *      the row's final status and sets `completedAt`.
 *
 * Error strategies (applied inside `runStepWithStrategy`):
 *
 *   - `retry`    → re-invoke the executor up to `retryCount` times
 *                  (default 2) with exponential backoff.
 *   - `fallback` → invoke `fallbackStepId` if present; otherwise behave
 *                  as `skip`.
 *   - `skip`     → emit `step_failed { willRetry: false }` and continue
 *                  with `output: null` in place of the failed step.
 *   - `fail`     → emit `step_failed` then `workflow_failed`, stop.
 *
 * The `PausedForApproval` error from the `human_approval` executor is
 * caught specifically: the row is flipped to `paused_for_approval`, an
 * `approval_required` event is yielded, and iteration stops cleanly.
 * The client is expected to POST to `/executions/:id/approve` and then
 * reconnect via `?resumeFromExecutionId=` to continue — resume plumbing
 * is provided by the route layer.
 *
 * Tenancy posture: row-keyed — `walkPositions` is keyed by a run's own live
 * context object, which no other run in any org holds, and keeps only that
 * run's step ids and counts.
 */

import {
  balanceShortfall,
  newWorkAdmission,
  prepaidCharging,
  withWorkAdmission,
  type WorkAdmission,
} from '@/lib/billing/balance/gate';
import { SpendCapExceededError } from '@/lib/orchestration/llm/spend-caps';
import { orgIdForCall } from '@/lib/tenancy/context';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { createLogger, type Logger } from '@/lib/logging';
import { keepRunningAfterResponse } from '@/lib/api/after-response';
import { prisma } from '@/lib/db/client';
import { approvalRecipients } from '@/lib/privacy/config-recipients';
import {
  findErasedSinceRunStarted,
  redactErased,
  redactTurns,
  toStoredJson as toJson,
} from '@/lib/privacy/run-recipients';
import { isRecord } from '@/lib/utils';
import {
  boundLockWaits,
  findErasedSubjects,
  SUBJECT_LOCK_WAIT_MS,
  type ErasedSubjects,
} from '@/lib/privacy/erased-subjects';
import { lockRunRow, RUN_ROW_WRITE_OPTIONS } from '@/lib/orchestration/engine/run-row-lock';
import {
  STORED_VERDICT_SELECT,
  withPriorArchived,
} from '@/lib/orchestration/supervisor/verdict-history';
import {
  executionTraceEntrySchema,
  stepErrorConfigSchema,
  turnEntriesSchema,
} from '@/lib/validations/orchestration';
import { resolvePersistedScope } from '@/lib/orchestration/scope';
import {
  readPersistedToolNarrowing,
  type WorkflowToolNarrowing,
} from '@/lib/orchestration/chat/tool-narrowing';
import {
  WorkflowStatus,
  type ExecutionEvent,
  type ExecutionTraceEntry,
  type PrivacySummary,
  type LlmTelemetryEntry,
  type StepResult,
  type TurnEntry,
  type WorkflowDefinition,
  type WorkflowStep,
} from '@/types/orchestration';
import { rollupTelemetry } from '@/lib/orchestration/trace/aggregate';
import { extractProvenance } from '@/lib/orchestration/provenance/types';
import {
  createContext,
  mergeStepResult,
  snapshotContext,
  type ExecutionContext,
} from '@/lib/orchestration/engine/context';
import {
  BudgetExceeded,
  ExecutorError,
  PausedForApproval,
} from '@/lib/orchestration/engine/errors';
import {
  claimLease,
  generateLeaseToken,
  leaseExpiry,
  recordReleaseEvent,
  startHeartbeat,
  type ClaimReason,
  type LeaseHandle,
} from '@/lib/orchestration/engine/lease';
import {
  approvalRequired,
  budgetWarning,
  stepCompleted,
  stepFailed,
  stepRetry,
  stepStarted,
  workflowBudgetExceeded,
  workflowCompleted,
  workflowFailed,
  workflowStarted,
} from '@/lib/orchestration/engine/events';
import { getExecutor } from '@/lib/orchestration/engine/executor-registry';
import {
  parseWalkPosition,
  retryContextFromTrace,
  type WalkPosition,
} from '@/lib/orchestration/engine/walk-position';
import { emitHookEvent } from '@/lib/orchestration/hooks/registry';
import { dispatchWebhookEvent } from '@/lib/orchestration/webhooks/dispatcher';
import {
  resolveUserDisplayName,
  resolveWorkflowDisplay,
} from '@/lib/orchestration/webhooks/payload-context';
import { buildApprovalUrls } from '@/lib/orchestration/approval-tokens';
import { dispatchApprovalNotification } from '@/lib/orchestration/notifications/dispatcher';
import { env } from '@/lib/env';
import { userKnownValues } from '@/lib/orchestration/privacy/known-values';
import {
  childPrivacyScope,
  createPrivacyScope,
  currentPrivacyScope,
  privacySummary,
  runInPrivacyScope,
  withPrivacyScope,
  type PrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import {
  SPAN_WORKFLOW_EXECUTE,
  SPAN_WORKFLOW_STEP,
  SUNRISE_EXECUTION_ID,
  SUNRISE_STEP_ID,
  SUNRISE_STEP_TYPE,
  SUNRISE_USER_ID,
  SUNRISE_WORKFLOW_ID,
  setSpanStatus,
  withSpan,
  withSpanGenerator,
  type Span,
} from '@/lib/orchestration/tracing';

// Ensure every executor self-registers before the engine touches the
// registry. Importing for side effects.
import '@/lib/orchestration/engine/executors';

/** Default retry count for `retry` strategy. */
const DEFAULT_RETRY_COUNT = 2;

/** Budget-warning threshold (fraction of `budgetLimitUsd`). */
const BUDGET_WARN_FRACTION = 0.8;

/** Hard cap on steps walked in a single run — guards against pathological loops. */
const MAX_STEPS_PER_RUN = 1000;

/**
 * The walk position of each run in flight, keyed by its live context, so
 * `checkpoint()` can add the step it records to `done` and save the position
 * in the same write as the trace (t-966). Kept off `ExecutionContext` because
 * executors receive a copy of the context and have no business with it.
 */
const walkPositions = new WeakMap<
  ExecutionContext,
  {
    position: WalkPosition;
    /** The last checkpoint failed, so the trace in the row is behind; the next save must write it. */
    traceStale: boolean;
  }
>();

/** What a checkpoint records in the walk position about the step it writes. */
type WalkRecord =
  { done: { stepId: string; nextIds: string[] } } | { ended: NonNullable<WalkPosition['ended']> };

/**
 * Format a deterministic "Budget exceeded" reason string. Persisted to
 * `AiWorkflowExecution.errorMessage` and surfaced in the executions list
 * + live-engine page — admin UIs string-match on the `Budget exceeded`
 * prefix to style the row differently from a generic step failure, so
 * keep the prefix stable.
 */
function formatBudgetExceededReason(usedUsd: number, limitUsd: number, qualifier?: string): string {
  const q = qualifier ? ` ${qualifier}` : '';
  return `Budget exceeded${q} ($${usedUsd.toFixed(4)} / $${limitUsd.toFixed(4)} cap)`;
}

/**
 * Callback-based subscriber for execution events.
 *
 * Use when you need push-based delivery rather than pull-based
 * (AsyncIterable) — e.g., forwarding events to WebSocket connections,
 * test harnesses, or in-process event buses.
 */
export type ExecutionSubscriber = (event: ExecutionEvent) => void;

export interface ExecuteOptions {
  userId: string | null;
  budgetLimitUsd?: number;
  signal?: AbortSignal;
  /**
   * Optional free-form scope carrier for this run. Persisted onto
   * `AiWorkflowExecution.scope` and rethreaded into the `ExecutionContext`
   * (survives crash-resume), then forwarded by the `tool_call` executor into
   * capability dispatch (`CapabilityContext.scope`). Only meaningful on the
   * fresh-run path — resumes read the persisted value back from the row.
   * Core names no keys; undefined leaves behaviour unchanged.
   */
  scope?: Record<string, string>;
  /**
   * The person a chat turn was for, when `run_workflow` starts this run from
   * chat (t-1266). Saved on `AiWorkflowExecution.toolNarrowing` and read back
   * on resume, so each step's tools are narrowed for that person by the
   * tool-narrowing seam. Fresh runs only, like `scope`: a resume never takes
   * it from the caller. Set only by `run_workflow`; leave it out everywhere
   * else (schedules, webhooks, admin runs and reruns are not narrowed).
   */
  toolNarrowing?: WorkflowToolNarrowing;
  /**
   * Optional subscriber that receives every event in addition to the
   * AsyncIterable. Useful for tapping events without consuming the
   * iterator (e.g., progress logging, webhook dispatch).
   */
  subscriber?: ExecutionSubscriber;
  /**
   * When set, the engine resumes from the named execution row instead
   * of creating a new one. Used by the approval flow to continue a
   * `paused_for_approval` run.
   */
  resumeFromExecutionId?: string;
  /**
   * When set, the new `AiWorkflowExecution` row records this id as
   * its `parentExecutionId` — the rerun-lineage link. Only meaningful
   * on the fresh-run path; resumes don't create a new row so they
   * ignore this field. Set by the rerun endpoint
   * (`POST /executions/:id/rerun`) to point at the execution that
   * was rerun from. Surfaces in the admin detail view as a "Re-run
   * of execution X" breadcrumb.
   */
  parentExecutionId?: string;
  /**
   * The conversation the new run replies on, recorded as
   * `AiWorkflowExecution.replyConversationId`: the only one
   * `send_message_to_channel` lets the run send to (t-770). Set by the rerun
   * endpoint from the original run, because a rerun retries the same reply.
   * The inbound route sets the column on the row it creates itself. **Pass
   * only a conversation the run is genuinely replying on**, never one taken
   * from a request or from a model: it is what authorises the run to message
   * that conversation's sender. Fresh runs only, like `parentExecutionId`.
   */
  replyConversationId?: string;
  /**
   * Extra metadata spread into every `AiCostLog.metadata` row written
   * by executors during this run. The evaluation worker sets
   * `{ evaluationRunId, role: 'subject' }` (and graders set `role: 'judge'`)
   * so the empirical cost estimator can recover spend by run id later.
   * See `ExecutionContext.costLogMetadata`.
   */
  costLogMetadata?: Record<string, unknown>;
}

export interface ExecuteWorkflowArg {
  id: string;
  definition: WorkflowDefinition;
  /**
   * Pinned `AiWorkflowVersion.id` — stamped onto `AiWorkflowExecution.versionId`
   * so the execution record references the exact snapshot it ran. Optional
   * to keep the engine usable in tests / synthetic flows; production callers
   * (admin routes, scheduler, webhook trigger, run_workflow capability)
   * always pass it.
   */
  versionId?: string;
}

/**
 * A step's privacy scope: a child of the execution's, or a scope of its own
 * when the step runs outside one (a test driving a step directly).
 */
function stepPrivacyScope(executionId: string, stepId: string): PrivacyScope {
  const scopeId = `execution:${executionId}:step:${stepId}`;
  const parent = currentPrivacyScope();
  return parent ? childPrivacyScope(parent, scopeId) : createPrivacyScope({ scopeId });
}

/** The trace entry's `privacy` field: the step's counts, when the layer scanned a call. */
function privacyField(scope: PrivacyScope | undefined): { privacy?: PrivacySummary } {
  const summary = scope ? privacySummary(scope) : undefined;
  return summary ? { privacy: summary } : {};
}

export class OrchestrationEngine {
  async *execute(
    workflow: ExecuteWorkflowArg,
    inputData: Record<string, unknown>,
    options: ExecuteOptions
  ): AsyncIterable<ExecutionEvent> {
    const baseLogger = createLogger({
      workflowId: workflow.id,
      userId: options.userId ?? undefined,
    });

    // §144 t-1216: this execution runs as admitted work, which the balance
    // never stops part way. A new one below the reserve never starts: the
    // refusal is thrown here, before it does anything. It is logged and told
    // as a terminal event first (t-1243): a stream's sanitiser replaces the
    // throw with a generic frame and expects the reason logged upstream.
    let admission: WorkAdmission | null;
    try {
      admission = await this.admissionFor(options);
    } catch (err) {
      if (err instanceof SpendCapExceededError) {
        baseLogger.warn('Workflow refused before it started: the spend gate refuses new work', {
          cap: err.cap,
          code: err.code,
          resumeFromExecutionId: options.resumeFromExecutionId ?? null,
        });
        yield { type: 'workflow_failed', error: err.message };
      }
      throw err;
    }

    // --------------------------------------------------------------
    // 1. Row creation / resume
    // --------------------------------------------------------------
    const {
      executionId,
      trace,
      budgetLimitUsd,
      ctx,
      resumeAfterStepId,
      resumePosition,
      resumeUntaken,
      lease,
    } = await this.initRun(workflow, inputData, options, baseLogger);

    yield workflowStarted(executionId, workflow.id);
    emitHookEvent('workflow.started', {
      executionId,
      workflowId: workflow.id,
      userId: options.userId ?? undefined,
    });

    // Heartbeat extends the lease while a long single step (multi-minute LLM call,
    // slow external_call) is in flight, so the orphan sweep doesn't claim a healthy run.
    // `try/finally` ensures the timer is cleared on early termination — cancellation,
    // throw, or generator return — even if the consumer stops iterating.
    const stopHeartbeat = startHeartbeat(lease.executionId, lease.token);
    try {
      // `withSpanGenerator` activates the workflow.execute span as the OTEL
      // active context across yields. Nested workflow.step spans (sequential
      // and parallel) and any deeper helper-`withSpan` calls automatically
      // see workflow.execute as their parent in OTLP backends — one trace
      // per execution, end-to-end.
      // `withPrivacyScope` gives every provider call the execution makes the
      // execution's privacy scope (§127); each step runs in a child of it.
      // A run started inside other work (an agent's `run_workflow` mid-turn,
      // a sub-workflow) sits in that work's scope, so it counts there too.
      const privacyScope = createPrivacyScope(
        {
          scopeId: `execution:${executionId}`,
          ...(options.userId ? { userId: options.userId } : {}),
          ...(options.userId ? { loadKnownValues: userKnownValues(options.userId) } : {}),
        },
        currentPrivacyScope()
      );
      yield* withWorkAdmission(
        admission,
        withPrivacyScope(
          privacyScope,
          withSpanGenerator(
            SPAN_WORKFLOW_EXECUTE,
            {
              [SUNRISE_EXECUTION_ID]: executionId,
              [SUNRISE_WORKFLOW_ID]: workflow.id,
              [SUNRISE_USER_ID]: options.userId ?? '',
            },
            (workflowSpan) =>
              this.executeInner(
                workflowSpan,
                workflow,
                lease,
                trace,
                budgetLimitUsd,
                ctx,
                resumeAfterStepId,
                baseLogger,
                options,
                resumePosition ?? null,
                resumeUntaken ?? []
              ),
            { manualStatus: true }
          )
        )
      );
    } finally {
      stopHeartbeat();
    }
  }

  /**
   * The execution's admission marker (§144 t-1216), or `null` when it runs
   * inside work already admitted. At rest no balance applies, so every execution is admitted without a read.
   *
   * A new execution is asked the balance and, below the reserve, never starts:
   * this throws the refusal (`SpendCapExceededError`, cap `balance`). The
   * monthly caps are left to the per-call gate, as before. A run the scheduler,
   * a webhook or an inbound trigger made as a PENDING row with nothing done
   * yet is new too, though it arrives as a resume. Any other resume (the
   * orphan sweep, an approval, a retried step) continues an execution that
   * did work, so was admitted, and stays admitted.
   */
  private async admissionFor(options: ExecuteOptions): Promise<WorkAdmission | null> {
    const marker = newWorkAdmission();
    if (marker === null) return null;
    if (prepaidCharging() !== null && (await this.startsNewWork(options))) {
      if (await balanceShortfall(orgIdForCall())) {
        throw new SpendCapExceededError('balance', 'workflow');
      }
    }
    marker.admitted = true;
    return marker;
  }

  /** Whether this run starts work: not a resume, or the first run of a pre-made PENDING row. */
  private async startsNewWork(options: ExecuteOptions): Promise<boolean> {
    if (!options.resumeFromExecutionId) return true;
    const row = await prisma.aiWorkflowExecution.findUnique({
      where: { id: options.resumeFromExecutionId },
      select: { status: true, executionTrace: true },
    });
    if (row?.status !== WorkflowStatus.PENDING) return false;
    return !Array.isArray(row.executionTrace) || row.executionTrace.length === 0;
  }

  /**
   * Inner body of `execute()` — owns the DAG walk, finalize, and terminal
   * event yields. Lives behind `withSpanGenerator` so the workflow.execute
   * span is active OTEL context across every yield. Sets the span's status
   * directly via `setSpanStatus` (the helper opts out via `manualStatus`)
   * because the failed-but-no-throw path must map `failureReason` to error
   * status without relying on an uncaught throw.
   */
  private async *executeInner(
    workflowSpan: Span,
    workflow: ExecuteWorkflowArg,
    lease: LeaseHandle,
    trace: ExecutionTraceEntry[],
    budgetLimitUsd: number | undefined,
    ctx: ExecutionContext,
    resumeAfterStepId: string | undefined,
    baseLogger: Logger,
    options: ExecuteOptions,
    resumePosition: WalkPosition | null = null,
    /** What an approval resume knows was untaken at the pause (t-1077). */
    resumeUntaken: string[] = []
  ): AsyncGenerator<ExecutionEvent, void, unknown> {
    const { executionId } = lease;
    let workflowSpanError: unknown = undefined;
    // Hoisted so the `finally` block can read them when computing the
    // span's terminal status.
    let failed = false;
    let failureReason: string | null = null;

    try {
      // --------------------------------------------------------------
      // 2. DAG walk (supports parallel execution of sibling branches)
      // --------------------------------------------------------------
      const byId = new Map(workflow.definition.steps.map((s) => [s.id, s]));
      const visited = new Set<string>();
      // Bounded retry tracking: key = "sourceStepId→targetStepId", value = attempts used.
      const retryCount = new Map<string, number>();
      // A crash-resume with a saved position restores the walk below, once
      // its state exists; every other resume continues after its cursor.
      const queue: string[] = resumePosition
        ? []
        : resumeAfterStepId
          ? this.nextIdsAfter(byId, resumeAfterStepId)
          : [workflow.definition.entryStepId];

      // On a cursor resume, seed visited with steps already recorded in the
      // trace so the in-degree check doesn't block successors of completed steps.
      if (resumeAfterStepId && !resumePosition) {
        for (const entry of trace) {
          visited.add(entry.stepId);
        }
      }

      // Build in-degree map for convergence detection. A step is "ready"
      // only when every predecessor has either run or will never run.
      // Bounded retry back-edges (maxRetries > 0 + condition) are excluded —
      // they don't represent data dependencies and would cause deadlocks
      // after cascade-clear removes the back-edge source from visited.
      const inDegree = new Map<string, Set<string>>();
      for (const step of workflow.definition.steps) {
        for (const target of forwardTargets(step)) {
          if (!inDegree.has(target)) {
            inDegree.set(target, new Set());
          }
          inDegree.get(target)!.add(step.id);
        }
      }

      // Steps this walk will not reach: every edge into them is from a step
      // that ran and chose another way, or from a step that is itself
      // unreached (t-1077). A join counts them as settled, so a step with
      // edges from two guards (or from two branches of a route) runs when
      // the edge actually taken arrives, rather than waiting forever on a
      // branch that was never taken. A join after a parallel step still
      // waits for every branch: each one was taken.
      const untaken = new Set<string>();

      // The steps that can send the walk to each step through
      // `errorConfig.fallbackStepId`. That is not a forward edge, so it is not
      // in `inDegree`, but a step is not untaken while one of these can still
      // fall back to it.
      const fallbackSources = new Map<string, Set<string>>();
      for (const step of workflow.definition.steps) {
        const parsed = stepErrorConfigSchema.safeParse(step.config);
        const target = parsed.success ? parsed.data.fallbackStepId : undefined;
        if (!target) continue;
        if (!fallbackSources.has(target)) fallbackSources.set(target, new Set());
        fallbackSources.get(target)!.add(step.id);
      }

      const isReady = (stepId: string): boolean => {
        const preds = inDegree.get(stepId);
        if (!preds || preds.size === 0) return true;
        for (const pred of preds) {
          if (!visited.has(pred) && !untaken.has(pred)) return false;
        }
        return true;
      };

      // Steps waiting for predecessors to complete before they can run.
      const pending = new Set<string>();

      // A step's forward successors and its fallback step: what it could
      // send the walk to.
      const reachableFrom = (id: string): string[] => {
        const step = byId.get(id);
        if (!step) return [];
        const fallback = stepErrorConfigSchema.safeParse(step.config);
        const fallbackId = fallback.success ? fallback.data.fallbackStepId : undefined;
        return fallbackId ? [...forwardTargets(step), fallbackId] : forwardTargets(step);
      };

      // After `fromIds` ran and handed on, mark what they left behind: each
      // step they could reach that nothing reached and that no predecessor
      // (or step that falls back to it) can still reach, and in turn what it
      // could reach. A step is reached once queued, pending or visited.
      const settleUntaken = (fromIds: Iterable<string>): void => {
        const stack: string[] = [];
        for (const id of fromIds) stack.push(...reachableFrom(id));
        while (stack.length > 0) {
          const id = stack.pop()!;
          if (untaken.has(id) || visited.has(id) || pending.has(id) || queue.includes(id)) {
            continue;
          }
          if (!isReady(id)) continue;
          const sources = fallbackSources.get(id);
          if (sources && [...sources].some((src) => !visited.has(src) && !untaken.has(src))) {
            continue;
          }
          untaken.add(id);
          stack.push(...reachableFrom(id));
        }
      };

      let stepCount = 0;
      let finalOutput: unknown = null;
      // Walk-position bookkeeping (t-966): where `__retryContext` came from,
      // and whether the trace changed outside a checkpoint (a retry attached
      // to it) so the next save must write it too.
      let retryContextAt: WalkPosition['retryContextAt'];
      let traceDirty = false;
      // The unfinished branches of a parallel batch a crash-resume re-runs.
      let resumeBatch: Set<string> | null = null;

      // What runs after a step the walk ran on its own: the next steps it
      // chose, with a bounded-retry edge re-queueing a target already visited.
      // Run live after each such step, and on a crash-resume for one that
      // finished before the crash (t-966).
      const advanceAfterStep = function* (
        step: WorkflowStep,
        nextIds: string[],
        output: unknown
      ): Generator<ExecutionEvent, void, unknown> {
        for (const id of nextIds) {
          if (!visited.has(id)) {
            queue.push(id);
            continue;
          }

          // The target was already visited — check if the originating edge
          // has a maxRetries cap that allows re-execution.
          const retryEdge = step.nextSteps.find(
            (e) => e.targetStepId === id && isBoundedRetryEdge(e)
          );
          if (!retryEdge) continue;

          const edgeKey = `${step.id}\u2192${id}`;
          const attempts = retryCount.get(edgeKey) ?? 0;
          if (attempts >= retryEdge.maxRetries!) {
            // Retry budget exhausted. If the source step has a sibling
            // edge with the same condition but no maxRetries, route
            // there as the exhaustion handler. Otherwise fall through
            // to the legacy silent-halt behaviour.
            const fallbackEdge = step.nextSteps.find(
              (e) =>
                e.targetStepId !== id &&
                e.condition?.toLowerCase() === retryEdge.condition?.toLowerCase() &&
                (!e.maxRetries || e.maxRetries === 0)
            );
            if (fallbackEdge && !visited.has(fallbackEdge.targetStepId)) {
              const exhaustionReason =
                typeof output === 'object' && output !== null && 'reason' in output
                  ? (output as Record<string, unknown>).reason
                  : output;
              const reasonStr =
                typeof exhaustionReason === 'string'
                  ? exhaustionReason
                  : exhaustionReason !== undefined && exhaustionReason !== null
                    ? JSON.stringify(exhaustionReason)
                    : '';
              queue.push(fallbackEdge.targetStepId);
              traceDirty = true;
              attachRetryToTrace(trace, step.id, {
                attempt: retryEdge.maxRetries! + 1,
                maxRetries: retryEdge.maxRetries!,
                reason: reasonStr,
                targetStepId: fallbackEdge.targetStepId,
                exhausted: true,
              });
              yield stepRetry(
                step.id,
                fallbackEdge.targetStepId,
                retryEdge.maxRetries! + 1,
                retryEdge.maxRetries!,
                reasonStr,
                true
              );
            }
            continue;
          }

          // Under the retry limit — re-queue the target.
          retryCount.set(edgeKey, attempts + 1);

          // Store retry context so the target step's prompt can reference
          // the failure reason via {{__retryContext.failureReason}}.
          ctx.variables.__retryContext = {
            fromStep: step.id,
            attempt: attempts + 1,
            maxRetries: retryEdge.maxRetries,
            failureReason:
              typeof output === 'object' && output !== null && 'reason' in output
                ? (output as Record<string, unknown>).reason
                : String(output),
          };

          // Cascade-clear visited for the retry target and all its
          // downstream dependents so the engine re-executes them. What the
          // earlier attempt left untaken downstream is open again too.
          const toClear = new Set<string>([id]);
          const clearQueue = [id];
          while (clearQueue.length > 0) {
            const current = clearQueue.shift()!;
            const currentStep = byId.get(current);
            if (!currentStep) continue;
            // Its fallback step too: what the earlier attempt left untaken
            // through one is open again.
            const fallback = stepErrorConfigSchema.safeParse(currentStep.config);
            const targets = currentStep.nextSteps.map((edge) => edge.targetStepId);
            if (fallback.success && fallback.data.fallbackStepId) {
              targets.push(fallback.data.fallbackStepId);
            }
            for (const target of targets) {
              if ((visited.has(target) || untaken.has(target)) && !toClear.has(target)) {
                toClear.add(target);
                clearQueue.push(target);
              }
            }
          }
          // A visited step cleared only through untaken steps was reached by
          // a step outside the clear, which will not run again to reach it:
          // it waits again as pending, so it runs once its other inputs settle
          // rather than being marked untaken.
          const stillReached = [...toClear].filter((clearId) => {
            if (clearId === id || !visited.has(clearId)) return false;
            const preds = inDegree.get(clearId);
            if (!preds) return false;
            let reachedFromOutside = false;
            for (const pred of preds) {
              if (toClear.has(pred) && visited.has(pred)) return false;
              if (!toClear.has(pred) && visited.has(pred)) reachedFromOutside = true;
            }
            return reachedFromOutside;
          });
          for (const clearId of toClear) {
            visited.delete(clearId);
            pending.delete(clearId);
            untaken.delete(clearId);
          }
          for (const clearId of stillReached) pending.add(clearId);

          queue.push(id);

          const retryReason = (() => {
            if (
              typeof ctx.variables.__retryContext === 'object' &&
              ctx.variables.__retryContext !== null
            ) {
              const reason = (ctx.variables.__retryContext as Record<string, unknown>)
                .failureReason;
              if (typeof reason === 'string') return reason;
              if (reason !== undefined && reason !== null) return JSON.stringify(reason);
            }
            return '';
          })();
          // The retry now lives in the trace, which the next walk save writes
          // with it; a crash-resume rebuilds `__retryContext` from it.
          retryContextAt = attachRetryToTrace(trace, step.id, {
            attempt: attempts + 1,
            maxRetries: retryEdge.maxRetries!,
            reason: retryReason,
            targetStepId: id,
          });
          traceDirty = true;
          yield stepRetry(step.id, id, attempts + 1, retryEdge.maxRetries!, retryReason);
        }
      };

      // Save where the walk is before an iteration's steps run, so a crash
      // during them resumes here (t-966). Checkpoints add each step that
      // finishes to `done`. A trace a retry changed since the last checkpoint
      // goes in the same write, so the rebuilt `__retryContext` can find it.
      const startIteration = async (inFlight: string[], batch: boolean): Promise<void> => {
        const position: WalkPosition = {
          v: 1,
          inFlight,
          batch,
          done: {},
          pending: [...pending],
          visited: [...visited],
          untaken: [...untaken],
          retryCounts: Object.fromEntries(retryCount),
          stepCount,
          budgetWarned: ctx.variables.__budgetWarned === true,
          ...(retryContextAt ? { retryContextAt } : {}),
        };
        const traceStale = walkPositions.get(ctx)?.traceStale === true;
        walkPositions.set(ctx, { position, traceStale });
        if (traceDirty || traceStale) {
          traceDirty = false;
          await this.checkpoint(lease, ctx, trace);
        } else {
          await this.saveWalkPosition(lease, position, ctx.logger);
        }
      };

      // An approval resume restores what the live walk had marked untaken
      // when the paused step's iteration began (t-1077), so a join behind a
      // branch not taken before the pause still runs. It is not rebuilt from
      // the trace: the trace does not say which edges a step chose, so a step
      // a paused batch's sibling chose but had not run would look untaken.
      if (resumeAfterStepId && !resumePosition) {
        for (const id of resumeUntaken) if (!visited.has(id)) untaken.add(id);
      }

      if (resumePosition) {
        // Restore the saved walk, re-queue the in-flight steps that had not
        // finished, and replay what runs after the ones that had.
        for (const id of resumePosition.visited) visited.add(id);
        for (const id of resumePosition.pending) pending.add(id);
        for (const id of resumePosition.untaken ?? []) untaken.add(id);
        for (const [key, count] of Object.entries(resumePosition.retryCounts)) {
          retryCount.set(key, count);
        }
        stepCount = resumePosition.stepCount;
        if (resumePosition.budgetWarned) ctx.variables.__budgetWarned = true;
        retryContextAt = resumePosition.retryContextAt;
        const retryContext = retryContextFromTrace(trace, retryContextAt);
        if (retryContext) ctx.variables.__retryContext = retryContext;

        const ranAlone = !resumePosition.batch;
        // Branches of an interrupted parallel batch re-run as a batch, even
        // one left alone: the batch path is how they ran (it ignores
        // `terminal` and bounded-retry edges), so they hand on the same way.
        if (!ranAlone) resumeBatch = new Set<string>();
        for (const id of resumePosition.inFlight) {
          const next = resumePosition.done[id];
          if (next === undefined) {
            // Still running at the crash: run it again. It was counted when
            // it started, and is counted again when it does.
            visited.delete(id);
            stepCount -= 1;
            queue.push(id);
            resumeBatch?.add(id);
            continue;
          }
          const step = byId.get(id);
          const output = trace.findLast((e) => e.stepId === id)?.output;
          if (output !== undefined) finalOutput = output;
          if (ranAlone && step) {
            yield* advanceAfterStep(step, next, output);
          } else {
            for (const nextId of next) if (!visited.has(nextId)) queue.push(nextId);
          }
        }
        // Once every finished step has handed on, as the live walk would.
        // Settled from every step that has run, not just the in-flight ones,
        // so a position saved before `untaken` existed is rebuilt too.
        settleUntaken([...visited]);

        // A step ended the run before the host died: finalise it the way the
        // live run was about to, rather than re-running the step (and paying
        // for it twice) or running what a failed batch would never reach.
        const ended = resumePosition.ended;
        if (ended) {
          queue.length = 0;
          pending.clear();
          if (ended.kind === 'terminal') {
            finalOutput = trace.findLast((e) => e.stepId === ended.stepId)?.output ?? finalOutput;
          } else if (ended.kind === 'budget' && budgetLimitUsd) {
            failureReason = formatBudgetExceededReason(ctx.totalCostUsd, budgetLimitUsd);
            yield workflowBudgetExceeded(ctx.totalCostUsd, budgetLimitUsd, ended.stepId, {
              executionId,
              workflowId: ctx.workflowId,
              userId: ctx.userId,
            });
            yield workflowFailed(failureReason, ended.stepId, ctx);
            failed = true;
          } else {
            failureReason =
              ended.message ??
              trace.findLast((e) => e.stepId === ended.stepId && e.status === 'failed')?.error ??
              `Step "${ended.stepId}" failed`;
            yield workflowFailed(failureReason, ended.stepId, ctx);
            failed = true;
          }
        }
      }

      while (queue.length > 0 || pending.size > 0) {
        if (options.signal?.aborted) {
          failureReason = 'Execution aborted by client';
          yield workflowFailed(failureReason, undefined, ctx);
          failed = true;
          break;
        }

        // Check if the execution was cancelled via the cancel endpoint.
        const row = await prisma.aiWorkflowExecution.findUnique({
          where: { id: ctx.executionId },
          select: { status: true },
        });
        if (row?.status === WorkflowStatus.CANCELLED) {
          failureReason = 'Execution cancelled by user';
          yield workflowFailed(failureReason, undefined, ctx);
          failed = true;
          break;
        }

        // Promote any pending steps whose predecessors have all completed.
        for (const pid of pending) {
          if (isReady(pid)) {
            pending.delete(pid);
            queue.push(pid);
          }
        }

        if (queue.length === 0) {
          // All remaining steps are pending with unmet dependencies — deadlock.
          const pendingIds = [...pending].join(', ');
          failureReason = `Workflow deadlocked: steps [${pendingIds}] have unmet dependencies`;
          yield workflowFailed(failureReason, undefined, ctx);
          failed = true;
          break;
        }

        // Partition queue into ready and not-yet-ready steps (deduplicated).
        const readySet = new Set<string>();
        for (const id of queue) {
          if (visited.has(id) || readySet.has(id)) continue;
          if (isReady(id)) {
            readySet.add(id);
          } else {
            pending.add(id);
          }
        }
        queue.length = 0;
        const ready = [...readySet];

        if (ready.length === 0) continue;
        const resumingBatch = resumeBatch?.has(ready[0]) ?? false;
        resumeBatch = null;

        // ── Single step (sequential path — unchanged semantics) ──────
        if (ready.length === 1 && !resumingBatch) {
          const stepId = ready[0];
          if (stepCount++ >= MAX_STEPS_PER_RUN) {
            failureReason = `Step count exceeded ${MAX_STEPS_PER_RUN}`;
            yield workflowFailed(failureReason, undefined, ctx);
            failed = true;
            break;
          }

          const step = byId.get(stepId);
          if (!step) {
            failureReason = `Unknown step id "${stepId}"`;
            yield workflowFailed(failureReason, stepId, ctx);
            failed = true;
            break;
          }
          visited.add(stepId);
          await startIteration([stepId], false);

          // `withSpanGenerator` activates the workflow.step span as the
          // OTEL active context across yields, so nested helper-`withSpan`
          // calls inside `executeSingleStep` (LLM runner, agent-call turn,
          // capability dispatcher) become children of this step in OTLP
          // backends. `manualStatus: true` lets us map the step descriptor's
          // `failed` flag to span status without throwing.
          const singleResult = yield* this.runSingleStepWithSpan(
            step,
            ctx,
            trace,
            lease,
            budgetLimitUsd,
            baseLogger
          );

          if (singleResult.paused) return;
          if (singleResult.failed) {
            failed = true;
            failureReason = singleResult.failureReason ?? null;
            break;
          }
          if (singleResult.output !== undefined) finalOutput = singleResult.output;
          if (singleResult.terminal) break;

          yield* advanceAfterStep(step, singleResult.nextIds, singleResult.output);
          settleUntaken([stepId]);
          continue;
        }

        // ── Parallel batch (multiple ready steps — run concurrently) ──
        // Validate batch size against step count cap.
        if (stepCount + ready.length > MAX_STEPS_PER_RUN) {
          failureReason = `Step count exceeded ${MAX_STEPS_PER_RUN}`;
          yield workflowFailed(failureReason, undefined, ctx);
          failed = true;
          break;
        }
        stepCount += ready.length;

        // Resolve all steps and mark visited before execution.
        const batchSteps: WorkflowStep[] = [];
        let batchValid = true;
        for (const stepId of ready) {
          const step = byId.get(stepId);
          if (!step) {
            failureReason = `Unknown step id "${stepId}"`;
            yield workflowFailed(failureReason, stepId, ctx);
            failed = true;
            batchValid = false;
            break;
          }
          batchSteps.push(step);
          visited.add(stepId);
        }
        if (!batchValid) break;
        await startIteration([...ready], true);

        // Execute all branch steps concurrently.
        const batchResult = await this.executeParallelBatch(
          batchSteps,
          ctx,
          trace,
          lease,
          budgetLimitUsd,
          baseLogger
        );

        // Yield all collected events from the batch.
        for (const event of batchResult.events) {
          yield event;
        }

        if (batchResult.paused) return;
        if (batchResult.failed) {
          failed = true;
          failureReason = batchResult.failureReason ?? null;
          break;
        }
        if (batchResult.lastOutput !== undefined) finalOutput = batchResult.lastOutput;

        // Budget check after the batch. Yield the specific
        // `workflow_budget_exceeded` event first so webhook subscribers
        // can distinguish a cap breach from a generic step failure; the
        // standard `workflow_failed` terminal event still follows.
        if (budgetLimitUsd && ctx.totalCostUsd > budgetLimitUsd) {
          failureReason = formatBudgetExceededReason(ctx.totalCostUsd, budgetLimitUsd);
          // Use the last completed step in the batch as the
          // attribution point; fall back to the workflow's entry step
          // if the batch yielded no step ids (degenerate empty batch).
          const attribStep = batchResult.nextIds[0] ?? workflow.definition.entryStepId;
          yield workflowBudgetExceeded(ctx.totalCostUsd, budgetLimitUsd, attribStep, {
            executionId,
            workflowId: ctx.workflowId,
            userId: ctx.userId,
          });
          yield workflowFailed(failureReason, undefined, ctx);
          failed = true;
          break;
        }
        if (
          budgetLimitUsd &&
          ctx.totalCostUsd >= budgetLimitUsd * BUDGET_WARN_FRACTION &&
          !ctx.variables.__budgetWarned
        ) {
          ctx.variables.__budgetWarned = true;
          yield budgetWarning(ctx.totalCostUsd, budgetLimitUsd);
        }

        // Enqueue next steps from all completed branches.
        for (const id of batchResult.nextIds) {
          if (!visited.has(id)) queue.push(id);
        }
        settleUntaken(ready);
      }

      // --------------------------------------------------------------
      // 3. Terminal event
      //
      // `finalize` returns `false` when the lease is gone — the orphan sweep handed this
      // row to a new owner before we got here. In that case we MUST suppress the terminal
      // event yield + completion/failure hook; the new owner emits them. Letting both hosts
      // emit produces duplicate terminal events for the same execution, which is exactly
      // the orphan-handoff race the lease design exists to close.
      // --------------------------------------------------------------
      if (!failed) {
        const wrote = await this.finalize(
          lease,
          ctx,
          trace,
          WorkflowStatus.COMPLETED,
          null,
          finalOutput
        );
        if (wrote) {
          // Without anyone the final write left out (t-843): the event reaches
          // callers and subscribers after the erasure committed.
          const output = wrote.erased
            ? redactErased(toJson(finalOutput), wrote.erased)
            : finalOutput;
          yield workflowCompleted(output, ctx.totalTokensUsed, ctx.totalCostUsd);
          emitHookEvent('workflow.completed', {
            executionId,
            workflowId: workflow.id,
            userId: options.userId,
            tokensUsed: ctx.totalTokensUsed,
            costUsd: ctx.totalCostUsd,
          });
        }
      } else {
        const reason = failureReason ?? 'Execution did not complete';
        const wrote = await this.finalize(lease, ctx, trace, WorkflowStatus.FAILED, reason);
        if (wrote) {
          const left = wrote.erased ? redactErased(reason, wrote.erased) : reason;
          emitHookEvent('workflow.failed', {
            executionId,
            workflowId: workflow.id,
            userId: options.userId,
            reason: typeof left === 'string' ? left : reason,
          });
        }
      }
    } catch (err) {
      workflowSpanError = err;
      throw err;
    } finally {
      // `withSpanGenerator` opts out of auto-status via `manualStatus: true`
      // and handles `safeRecordException` + `safeEnd` itself on rethrow.
      // We map the failed-but-no-throw path (DAG walk set `failed = true`,
      // generator returned normally) to error status here.
      if (workflowSpanError !== undefined) {
        setSpanStatus(workflowSpan, {
          code: 'error',
          message: workflowSpanError instanceof Error ? workflowSpanError.message : 'error',
        });
      } else if (failed) {
        setSpanStatus(workflowSpan, {
          code: 'error',
          message: failureReason ?? 'workflow failed',
        });
      } else {
        setSpanStatus(workflowSpan, { code: 'ok' });
      }
    }
  }

  /**
   * Execute with subscriber notification. Each yielded event is also
   * pushed to `options.subscriber` if present. This is the recommended
   * entry point when a callback-based consumer needs real-time events.
   */
  async *executeWithSubscriber(
    workflow: ExecuteWorkflowArg,
    inputData: Record<string, unknown>,
    options: ExecuteOptions
  ): AsyncIterable<ExecutionEvent> {
    const subscriber = options.subscriber;
    for await (const event of this.execute(workflow, inputData, options)) {
      if (subscriber) {
        try {
          subscriber(event);
        } catch {
          // Subscriber errors must never break the engine
        }
      }
      yield event;
    }
  }

  // ================================================================
  // Private helpers
  // ================================================================

  /**
   * Run a single step with retry / fallback / skip / fail semantics.
   * Yields `step_failed` events for retries so the client sees them.
   * Returns the successful `StepResult` or throws an `ExecutorError`.
   *
   * Per-step timeout: if `config.timeoutMs` is set, each executor call
   * (each attempt) races a timer of that many milliseconds. A timeout
   * throws a non-retriable `step_timeout` but does not stop the executor,
   * which runs on — so the step's turn recorder goes inert once the visit
   * ends (see `executeSingleStep`), and the reset before a retry's backoff
   * cannot be overtaken by a timed-out attempt, since none is retried.
   */
  private async *runStepWithStrategy(
    step: WorkflowStep,
    ctx: ExecutionContext,
    telemetryOut: LlmTelemetryEntry[],
    /**
     * Called after an attempt fails and before the backoff that precedes the next one (never
     * before the first attempt), with the next attempt's number. Lets callers reset per-attempt state —
     * multi-turn checkpoint accumulators in `executeSingleStep` use this to clear the running-step
     * row's `turns` so failed attempts' turns don't leak into the next attempt's history, and to
     * persist the new attempt number.
     */
    onAttemptStart?: (attempt: number, attemptId: string) => Promise<void>,
    /**
     * The attempt to start from. 0 for a fresh step; on resume, the attempt the step was on
     * when the run stopped, so the replayed turns keep their attempt number and the retry
     * count carries on rather than starting over (#1143).
     */
    startAttempt = 0,
    /** The id of the first attempt this call makes: the resumed one's, else fresh (#1143). */
    startAttemptId: string = randomUUID()
  ): AsyncGenerator<ExecutionEvent, StepResult, unknown> {
    const executor = getExecutor(step.type);
    const errorConfig = stepErrorConfigSchema.parse(step.config);
    const strategy = errorConfig.errorStrategy ?? ctx.defaultErrorStrategy ?? 'fail';
    const retryCount =
      typeof errorConfig.retryCount === 'number' ? errorConfig.retryCount : DEFAULT_RETRY_COUNT;
    const stepTimeoutMs = errorConfig.timeoutMs;

    // Wrap the executor call with an optional per-step timeout.
    // We DON'T reset telemetryOut between retry attempts: failed-attempt
    // turns were billed via AiCostLog, and the outer retry loop now also
    // accumulates their tokensUsed/costUsd into the StepResult (so the
    // header total matches the cost sub-table). Discarding telemetry on
    // retry would leave inputTokens/outputTokens reflecting only the
    // last attempt, mismatching the summed totals. Order is preserved
    // (failed turns come before the successful turn in time), so
    // rollupTelemetry's "last entry wins" still picks model/provider
    // from the successful attempt's last turn.
    const invokeExecutor = async (attempt: number, attemptId: string): Promise<StepResult> => {
      if (!stepTimeoutMs) {
        return executor(step, snapshotContext(ctx, telemetryOut, attempt, attemptId));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          executor(step, snapshotContext(ctx, telemetryOut, attempt, attemptId)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new ExecutorError(
                    step.id,
                    'step_timeout',
                    `Step "${step.name}" timed out after ${stepTimeoutMs}ms`,
                    undefined,
                    false
                  )
                ),
              stepTimeoutMs
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    if (strategy === 'retry') {
      let lastError: ExecutorError | null = null;
      // Failed attempts may have consumed tokens before throwing — see
      // ExecutorError's tokensUsed/costUsd. Roll the partials forward so
      // the eventual successful attempt's StepResult reflects everything
      // billed (and the fallthrough rethrow carries them on the error).
      // This mirrors the parallel-path accumulator in `runStepToCompletion`.
      let accumulatedTokens = 0;
      let accumulatedCost = 0;
      // A resumed attempt past the step's retry budget (only possible if the
      // budget shrank since it was saved) still gets its one run, under its
      // own number — the one stored, and the one its replayed turns belong to.
      const lastAttempt = Math.max(retryCount, startAttempt);
      let attemptId = startAttemptId;
      for (let attempt = startAttempt; attempt <= lastAttempt; attempt++) {
        try {
          const result = await invokeExecutor(attempt, attemptId);
          result.tokensUsed += accumulatedTokens;
          result.costUsd += accumulatedCost;
          return result;
        } catch (err) {
          // Pause / budget short-circuits: rethrow but carry the
          // accumulated partial so the engine's caught-handler in
          // executeSingleStep can record the cost from prior retriable
          // attempts (would otherwise be lost on the bare rethrow).
          if (err instanceof PausedForApproval) {
            if (accumulatedTokens === 0 && accumulatedCost === 0) throw err;
            throw new PausedForApproval(
              err.stepId,
              err.payload,
              err.tokensUsed + accumulatedTokens,
              err.costUsd + accumulatedCost
            );
          }
          if (err instanceof BudgetExceeded) {
            if (accumulatedTokens === 0 && accumulatedCost === 0) throw err;
            throw new BudgetExceeded(
              err.usedUsd,
              err.limitUsd,
              err.tokensUsed + accumulatedTokens,
              err.costUsd + accumulatedCost
            );
          }
          lastError =
            err instanceof ExecutorError
              ? err
              : new ExecutorError(
                  step.id,
                  'executor_threw',
                  err instanceof Error ? err.message : 'Executor threw an unknown error',
                  err
                );
          accumulatedTokens += lastError.tokensUsed;
          accumulatedCost += lastError.costUsd;
          // Don't retry non-retriable errors. Rethrow with the summed
          // partial cost so prior retriable attempts' billed tokens land
          // on the trace + ctx totals (otherwise we'd discard them when
          // we throw the bare lastError).
          if (!lastError.retriable) {
            throw new ExecutorError(
              lastError.stepId,
              lastError.code,
              lastError.message,
              lastError.cause,
              false,
              accumulatedTokens,
              accumulatedCost,
              lastError.failWorkflow
            );
          }
          if (attempt < lastAttempt) {
            yield stepFailed(step.id, sanitizeError(lastError), true);
            // Reset per-attempt state (e.g. the running-step row's `turns`)
            // and record the next attempt BEFORE the backoff, so a crash during
            // the wait resumes into the next attempt rather than replaying the
            // failed one (#1143). Cost accumulators above persist across
            // attempts intentionally — they reflect billing reality.
            // Safe to reset before the backoff: the only failure that leaves
            // an attempt still running is a per-step timeout, which is not
            // retriable, so no earlier attempt can record into this one.
            attemptId = randomUUID();
            if (onAttemptStart) await onAttemptStart(attempt + 1, attemptId);
            await sleep(backoffDelayMs(attempt));
          }
        }
      }
      // Exhausted retries — rethrow the last error, carrying the summed
      // partial cost so executeSingleStep's catch can record the total.
      throw lastError
        ? new ExecutorError(
            lastError.stepId,
            lastError.code,
            lastError.message,
            lastError.cause,
            lastError.retriable,
            accumulatedTokens,
            accumulatedCost,
            lastError.failWorkflow
          )
        : new ExecutorError(step.id, 'retry_exhausted', 'Retry exhausted');
    }

    try {
      return await invokeExecutor(startAttempt, startAttemptId);
    } catch (err) {
      if (err instanceof PausedForApproval) throw err;
      if (err instanceof BudgetExceeded) throw err;
      const execErr =
        err instanceof ExecutorError
          ? err
          : new ExecutorError(
              step.id,
              'executor_threw',
              err instanceof Error ? err.message : 'Executor threw an unknown error',
              err
            );

      // Capture partial cost from the failed step so skip/fallback strategies
      // surface it instead of zeroing it out.
      const partialTokens = execErr.tokensUsed;
      const partialCost = execErr.costUsd;

      // A step that ends its branch as a failed run still does when its own
      // work failed and was skipped (t-1078): the trace keeps the error, the
      // run ends with the step's reason.
      const failWorkflow = failReasonAfterError(step, execErr, ctx);

      if (strategy === 'skip') {
        // Sanitised once so the SSE event and the trace entry's `error`
        // field carry the same text. Without skipError on the result, the
        // UI sees the step as silently skipped with no explanation.
        const skipReason = sanitizeError(execErr);
        yield stepFailed(step.id, skipReason, false);
        return {
          output: null,
          tokensUsed: partialTokens,
          costUsd: partialCost,
          skipped: true,
          skipError: skipReason,
          ...(errorConfig.expectedSkip ? { expectedSkip: true } : {}),
          ...(failWorkflow ? { failWorkflow } : {}),
        };
      }

      if (strategy === 'fallback') {
        yield stepFailed(step.id, sanitizeError(execErr), false);
        if (errorConfig.fallbackStepId) {
          return {
            output: null,
            tokensUsed: partialTokens,
            costUsd: partialCost,
            nextStepIds: [errorConfig.fallbackStepId],
          };
        }
        // With no fallback step, fallback behaves as skip, and so does a
        // step that ends the run failed.
        return {
          output: null,
          tokensUsed: partialTokens,
          costUsd: partialCost,
          ...(failWorkflow ? { failWorkflow } : {}),
        };
      }

      // strategy === 'fail' — propagate.
      throw execErr;
    }
  }

  // ================================================================
  // Step execution helpers
  // ================================================================

  /**
   * Wrap `executeSingleStep` in the workflow.step span. Drives the inner
   * generator inside `tracer.withActiveContext(span, …)` per iteration so
   * AsyncLocalStorage propagates `span` as the active OTEL context — any
   * helper-`withSpan` calls during step execution (LLM runner, agent-call
   * turn, capability dispatcher) become children of this span in OTLP
   * backends. Maps `singleResult.failed` to span status without throwing.
   */
  private async *runSingleStepWithSpan(
    step: WorkflowStep,
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    lease: LeaseHandle,
    budgetLimitUsd: number | undefined,
    baseLogger: Logger
  ): AsyncGenerator<
    ExecutionEvent,
    {
      failed: boolean;
      paused: boolean;
      terminal: boolean;
      failureReason?: string;
      output?: unknown;
      nextIds: string[];
    },
    unknown
  > {
    return yield* withSpanGenerator(
      SPAN_WORKFLOW_STEP,
      {
        [SUNRISE_STEP_ID]: step.id,
        [SUNRISE_STEP_TYPE]: step.type,
        [SUNRISE_EXECUTION_ID]: lease.executionId,
      },
      (span) =>
        this.executeSingleStepWithStatus(span, step, ctx, trace, lease, budgetLimitUsd, baseLogger),
      { manualStatus: true }
    );
  }

  /**
   * `executeSingleStep` adapter that sets the workflow.step span's status
   * from the step descriptor before returning. Lives separately from
   * `executeSingleStep` so the latter remains tracing-agnostic.
   */
  private async *executeSingleStepWithStatus(
    span: Span,
    step: WorkflowStep,
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    lease: LeaseHandle,
    budgetLimitUsd: number | undefined,
    baseLogger: Logger
  ): AsyncGenerator<
    ExecutionEvent,
    {
      failed: boolean;
      paused: boolean;
      terminal: boolean;
      failureReason?: string;
      output?: unknown;
      nextIds: string[];
    },
    unknown
  > {
    const result = yield* this.executeSingleStep(
      step,
      ctx,
      trace,
      lease,
      budgetLimitUsd,
      baseLogger
    );
    if (result.failed) {
      setSpanStatus(span, {
        code: 'error',
        message: result.failureReason ?? 'step failed',
      });
    } else {
      setSpanStatus(span, { code: 'ok' });
    }
    return result;
  }

  /**
   * Execute a single step with full lifecycle: start event, strategy
   * wrapping, trace, checkpoint, and completion/failure events.
   *
   * Returns a descriptor so the main loop can decide what to do next
   * without duplicating the post-step logic.
   */
  private async *executeSingleStep(
    step: WorkflowStep,
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    lease: LeaseHandle,
    budgetLimitUsd: number | undefined,
    baseLogger: Logger
  ): AsyncGenerator<
    ExecutionEvent,
    {
      failed: boolean;
      paused: boolean;
      terminal: boolean;
      failureReason?: string;
      output?: unknown;
      nextIds: string[];
    },
    unknown
  > {
    const { executionId } = lease;
    yield stepStarted(step.id, step.type, step.name, step.description);
    // Resume state — the saved turns and attempt — replays only into the step
    // that recorded it (t-966).
    if (ctx.resumeStepId !== step.id) {
      ctx.resumeTurns = undefined;
      ctx.resumeAttempt = undefined;
      ctx.resumeAttemptId = undefined;
    }
    ctx.resumeStepId = undefined;
    // The attempt this step starts on: the one a resume left it in, else a
    // new one (#1143).
    const startAttempt = ctx.resumeAttempt ?? 0;
    const startAttemptId = ctx.resumeAttemptId ?? randomUUID();
    await this.markCurrentStep(
      lease,
      step,
      baseLogger,
      startAttempt,
      startAttemptId,
      ctx.resumeTurns
    );

    const started = Date.now();
    const telemetryOut: LlmTelemetryEntry[] = [];
    let stepResult: StepResult | null = null;
    let stepError: ExecutorError | null = null;

    // Multi-turn checkpoint plumbing. `stepTurns` is the in-memory accumulator
    // for this step; it seeds from `ctx.resumeTurns` (set by `startOrResume`
    // on the resume path) so a re-driven step picks up where it left off. The
    // closure bound to `ctx.recordTurn` mirrors the array to this step's
    // `AiWorkflowRunningStep.turns` column on each call. The accumulator is
    // also captured by reference into the per-attempt reset callback below,
    // so retry attempts start fresh — see `onAttemptStart`.
    //
    // `ctx.resumeTurns` STAYS on the live context across `runStepWithStrategy`
    // so the first attempt's snapshot (taken lazily inside `invokeExecutor`) —
    // attempt 0, or the attempt a crash-resume continues — carries it through
    // to the executor. We clear it after the call so subsequent steps don't
    // see stale resume state, and `onAttemptStart` clears it between retry
    // attempts so retries start fresh (no resume replay on a later attempt).
    const stepTurns: TurnEntry[] = [...(ctx.resumeTurns ?? [])];
    // An executor that timed out keeps running after this visit has ended
    // (skip / fallback strategies carry on). Once the visit is over its turns
    // must not reach the row, which a loop's next visit to this step will
    // own under a new attempt id (#1143).
    let visitLive = true;
    ctx.recordTurn = async (turn: TurnEntry) => {
      if (!visitLive) return;
      stepTurns.push(turn);
      await this.recordStepTurn(lease, step.id, stepTurns, baseLogger);
    };
    // Reset between retry attempts: failed attempts shouldn't accumulate into
    // the next attempt's turns. The dispatch cache prevents side-effect
    // duplication, but the turn history needs to reflect the SUCCESSFUL run
    // only; otherwise a crash AFTER retry would replay turns from the failed
    // attempt and corrupt the executor's reconstructed state.
    //
    // The same write records the new attempt number, so a crash during a retry
    // resumes into the attempt the surviving turns belong to (#1143).
    const onAttemptStart = async (attempt: number, attemptId: string): Promise<void> => {
      stepTurns.length = 0;
      ctx.resumeTurns = undefined; // resume replay is for the first attempt only
      ctx.resumeAttempt = undefined;
      ctx.resumeAttemptId = undefined;
      await this.recordStepTurn(lease, step.id, [], baseLogger, { attempt, attemptId });
    };

    // The step's own privacy scope (§127): every provider call the step makes,
    // a capability's included, is tallied here and in the execution's scope,
    // and the step's trace entry records the step's counts.
    const stepScope = stepPrivacyScope(executionId, step.id);
    try {
      stepResult = yield* withPrivacyScope(
        stepScope,
        this.runStepWithStrategy(
          step,
          ctx,
          telemetryOut,
          onAttemptStart,
          startAttempt,
          startAttemptId
        )
      );
    } catch (err) {
      if (err instanceof PausedForApproval) {
        const durationMs = Date.now() - started;
        // Surface any partial cost from prior retry attempts (the retry
        // loop wraps the original PausedForApproval with the accumulator).
        // Default 0 for the common case (human_approval pauses with no
        // prior LLM work).
        ctx.totalTokensUsed += err.tokensUsed;
        ctx.totalCostUsd += err.costUsd;
        trace.push({
          stepId: step.id,
          stepType: step.type,
          label: step.name,
          ...(step.description ? { description: step.description } : {}),
          status: 'awaiting_approval',
          output: err.payload,
          tokensUsed: err.tokensUsed,
          costUsd: err.costUsd,
          startedAt: new Date(started).toISOString(),
          completedAt: new Date().toISOString(),
          durationMs,
          input: step.config,
          ...rollupTelemetry(telemetryOut),
          ...privacyField(stepScope),
          ...(stepTurns.length > 0 ? { turns: traceTurns(stepTurns) } : {}),
        });
        // The pause path does not call `clearRunningStep`, so the row
        // survives the pause and the live view keeps showing the step as
        // waiting. Approval-resume continues AFTER this step (the approve
        // route marks it completed), so its turns are not replayed — the
        // resume drops them (`ctx.resumeStepId`, t-966) and deletes the
        // row. The trace entry's `turns` field is the record.
        //
        // Clearing both context fields here prevents the next step's executor
        // — or, more dangerously, sibling code paths like `runStepToCompletion`
        // (parallel batches) — from inheriting a stale closure pointing at this
        // step's `stepTurns` array and lease. The contract is: `ctx.recordTurn`
        // is bound by `executeSingleStep` for the duration of one step only.
        ctx.resumeTurns = undefined;
        visitLive = false;
        ctx.recordTurn = undefined;
        ctx.resumeAttempt = undefined;
        ctx.resumeAttemptId = undefined;
        const approvalData =
          typeof err.payload === 'object' && err.payload !== null
            ? (err.payload as Record<string, unknown>)
            : undefined;
        const paused = await this.pauseForApproval(lease, ctx, trace, step.id, approvalData);
        if (paused) {
          yield approvalRequired(step.id, paused.approvalPayload ?? err.payload);
        }
        return { failed: false, paused: true, terminal: true, nextIds: [] };
      }
      if (err instanceof BudgetExceeded) {
        // Executor-thrown `BudgetExceeded` carries its own used/limit
        // pair (e.g., the `reflect` executor projects the next-iteration
        // cost before committing it). Emit the specific event first so
        // the webhook subscriber path is identical regardless of which
        // of the four cap-check sites triggered the breach.
        visitLive = false;
        ctx.recordTurn = undefined;
        const reason = formatBudgetExceededReason(err.usedUsd, err.limitUsd);
        yield workflowBudgetExceeded(err.usedUsd, err.limitUsd, step.id, {
          executionId: lease.executionId,
          workflowId: ctx.workflowId,
          userId: ctx.userId,
        });
        yield workflowFailed(reason, step.id, ctx);
        return {
          failed: true,
          paused: false,
          terminal: true,
          failureReason: reason,
          nextIds: [],
        };
      }
      stepError =
        err instanceof ExecutorError
          ? err
          : new ExecutorError(
              step.id,
              'executor_threw',
              err instanceof Error ? err.message : 'Executor threw an unknown error',
              err
            );
    }

    const durationMs = Date.now() - started;

    if (stepError) {
      baseLogger.error('Workflow step failed', stepError, {
        executionId,
        stepId: step.id,
        code: stepError.code,
      });
      // Capture partial cost from the failed executor so it's not lost.
      const failedTokens = stepError.tokensUsed;
      const failedCost = stepError.costUsd;
      ctx.totalTokensUsed += failedTokens;
      ctx.totalCostUsd += failedCost;
      trace.push({
        stepId: step.id,
        stepType: step.type,
        label: step.name,
        ...(step.description ? { description: step.description } : {}),
        status: 'failed',
        output: null,
        error: sanitizeError(stepError),
        tokensUsed: failedTokens,
        costUsd: failedCost,
        startedAt: new Date(started).toISOString(),
        completedAt: new Date().toISOString(),
        durationMs,
        input: step.config,
        ...rollupTelemetry(telemetryOut),
        ...privacyField(stepScope),
        ...(stepTurns.length > 0 ? { turns: traceTurns(stepTurns) } : {}),
      });
      ctx.resumeTurns = undefined;
      visitLive = false;
      ctx.recordTurn = undefined;
      ctx.resumeAttempt = undefined;
      ctx.resumeAttemptId = undefined;
      await this.checkpoint(lease, ctx, trace, { ended: { stepId: step.id, kind: 'failed' } });
      await this.clearRunningStep(executionId, step.id, baseLogger);
      const reason = sanitizeError(stepError);
      yield workflowFailed(reason, step.id, ctx);
      return { failed: true, paused: false, terminal: true, failureReason: reason, nextIds: [] };
    }

    const result = stepResult as StepResult;
    mergeStepResult(ctx, step.id, result);
    // Lift `output.sources` (if present and shape-valid) onto a typed
    // trace field. Opt-in: invalid or absent shapes return undefined and
    // the spread-conditional below omits the key entirely. See
    // `lib/orchestration/provenance/types.ts` for the contract.
    const completedProvenance = result.skipped ? undefined : extractProvenance(result.output);
    trace.push({
      stepId: step.id,
      stepType: step.type,
      label: step.name,
      ...(step.description ? { description: step.description } : {}),
      status: result.skipped ? 'skipped' : 'completed',
      output: result.output,
      // Skipped steps carry their sanitised failure reason so the trace
      // viewer can explain WHY the step was skipped. Spread-conditional
      // so a normal `completed` row stays free of an empty `error` key.
      ...(result.skipped && result.skipError ? { error: result.skipError } : {}),
      // Propagate the author's `expectedSkip` opt-in so the UI can tone
      // routine optional skips down vs unexpected ones.
      ...(result.skipped && result.expectedSkip ? { expectedSkip: true } : {}),
      tokensUsed: result.tokensUsed,
      costUsd: result.costUsd,
      startedAt: new Date(started).toISOString(),
      completedAt: new Date().toISOString(),
      durationMs,
      input: step.config,
      ...rollupTelemetry(telemetryOut),
      ...privacyField(stepScope),
      ...(stepTurns.length > 0 ? { turns: traceTurns(stepTurns) } : {}),
      ...(completedProvenance ? { provenance: completedProvenance } : {}),
    });
    ctx.resumeTurns = undefined;
    visitLive = false;
    ctx.recordTurn = undefined;
    ctx.resumeAttempt = undefined;
    ctx.resumeAttemptId = undefined;
    const nextIds = chosenNextIds(step, result);
    const ending = runEndingAfter(step.id, result, ctx, budgetLimitUsd, true);
    await this.checkpoint(
      lease,
      ctx,
      trace,
      ending ? { ended: ending } : { done: { stepId: step.id, nextIds } }
    );
    await this.clearRunningStep(executionId, step.id, baseLogger);

    // Budget check — runs BEFORE step_completed so the event stream's
    // causality is honest. If this step's cost pushes the run over budget,
    // the workflow_failed event is the terminal event for this step; we do
    // not yield step_completed because the workflow failed at this step.
    // The trace entry above still records the cost so observability stays
    // intact.
    if (budgetLimitUsd && ctx.totalCostUsd > budgetLimitUsd) {
      const reason = formatBudgetExceededReason(ctx.totalCostUsd, budgetLimitUsd);
      yield workflowBudgetExceeded(ctx.totalCostUsd, budgetLimitUsd, step.id, {
        executionId: lease.executionId,
        workflowId: ctx.workflowId,
        userId: ctx.userId,
      });
      yield workflowFailed(reason, step.id, ctx);
      return {
        failed: true,
        paused: false,
        terminal: true,
        failureReason: reason,
        nextIds: [],
      };
    }

    // Skip the step_completed event for skipped steps — runStepWithStrategy
    // already yielded step_failed { willRetry: false } when the strategy
    // resolved to 'skip', and emitting both events for the same step is
    // contradictory. Matches executeParallelBatch which only emits one
    // event per skipped step. The trace entry's status: 'skipped' remains
    // the canonical record.
    if (!result.skipped) {
      yield stepCompleted(step.id, result.output, result.tokensUsed, result.costUsd, durationMs);
    }

    if (
      budgetLimitUsd &&
      ctx.totalCostUsd >= budgetLimitUsd * BUDGET_WARN_FRACTION &&
      !ctx.variables.__budgetWarned
    ) {
      ctx.variables.__budgetWarned = true;
      yield budgetWarning(ctx.totalCostUsd, budgetLimitUsd);
    }

    // `failWorkflow` is the explicit "this step authored a failure
    // termination" signal — used by `send_notification` with
    // `terminalStatus: 'failed'` so a fail-branch's tail step doesn't
    // leave the execution marked COMPLETED. Yield workflow_failed here
    // (mirroring the step-error path at 1149) so the DAG walk's main
    // loop sees `failed: true` and finalises the row accordingly.
    if (typeof result.failWorkflow === 'string' && result.failWorkflow.length > 0) {
      const reason = result.failWorkflow;
      yield workflowFailed(reason, step.id, ctx);
      return {
        failed: true,
        paused: false,
        terminal: true,
        failureReason: reason,
        nextIds: [],
      };
    }

    return {
      failed: false,
      paused: false,
      terminal: result.terminal ?? false,
      output: result.output,
      nextIds,
    };
  }

  /**
   * Execute multiple steps concurrently (parallel branches).
   *
   * Each step's executor runs via Promise.allSettled for true concurrency.
   * Results are merged into context **sequentially** after all settle to
   * avoid race conditions on `ctx.totalCostUsd` and `ctx.totalTokensUsed`.
   *
   * **Budget note:** all branches run concurrently and complete before
   * results are merged. Budget is checked after merging each branch's
   * cost — if exceeded, remaining branch results are skipped and the
   * batch is marked as failed.
   *
   * Events from all branches are collected and returned — the caller
   * yields them after this method returns.
   */
  private async executeParallelBatch(
    steps: WorkflowStep[],
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    lease: LeaseHandle,
    budgetLimitUsd: number | undefined,
    baseLogger: Logger
  ): Promise<{
    events: ExecutionEvent[];
    failed: boolean;
    paused: boolean;
    failureReason?: string;
    lastOutput?: unknown;
    nextIds: string[];
  }> {
    const { executionId } = lease;
    const allEvents: ExecutionEvent[] = [];
    const allNextIds: string[] = [];
    let lastOutput: unknown = undefined;
    let batchFailed = false;
    let batchPaused = false;
    let batchFailureReason: string | undefined;

    // Mark all steps as current (best-effort). Last-write-wins on the
    // current-step columns during parallel fan-out — the UI's running
    // indicator will track whichever branch the engine most recently
    // entered. Documented caveat.
    for (const step of steps) {
      void this.markCurrentStep(lease, step, baseLogger);
    }
    // Branches share `ctx`, and turn replay is single-cursor, so no branch
    // replays resume turns or continues a saved attempt (see `initRun`).
    ctx.resumeTurns = undefined;
    ctx.resumeAttempt = undefined;
    ctx.resumeAttemptId = undefined;
    ctx.resumeStepId = undefined;

    // Run all steps concurrently. Each step runs its full strategy
    // (including retries) independently.
    // Note: allEvents.push() from concurrent callbacks is safe because
    // Node.js is single-threaded — each push() completes atomically between awaits.
    // Each branch's own privacy scope (§127), so its trace entry records only
    // its own calls.
    const stepScopes = new Map<string, PrivacyScope>();
    const promises = steps.map(async (step) =>
      // `withSpan` activates the parallel-branch span as the OTEL active
      // context; AsyncLocalStorage forks per Promise (Node ≥ 18), so each
      // branch sees the outer workflow.execute as parent without entanglement
      // with sibling branches. `manualStatus: true` lets us set the span
      // status from the inner — necessary because the existing parallel-batch
      // contract requires errors to be collected into a descriptor for the
      // post-`Promise.allSettled` merge rather than rethrown.
      withSpan(
        SPAN_WORKFLOW_STEP,
        {
          [SUNRISE_STEP_ID]: step.id,
          [SUNRISE_STEP_TYPE]: step.type,
          [SUNRISE_EXECUTION_ID]: executionId,
        },
        async (span) => {
          const started = Date.now();
          // Per-step telemetry buffer — isolated from sibling parallel branches.
          const telemetryOut: LlmTelemetryEntry[] = [];
          allEvents.push(stepStarted(step.id, step.type, step.name, step.description));

          try {
            const stepScope = stepPrivacyScope(executionId, step.id);
            stepScopes.set(step.id, stepScope);
            const result = await runInPrivacyScope(stepScope, () =>
              this.runStepToCompletion(step, ctx, telemetryOut)
            );
            // Capture endedAt *inside* the callback — once per branch, at the
            // real finish moment. The post-`Promise.allSettled` loop runs
            // sequentially long after the slowest branch ends, so writing
            // completedAt there would collapse every branch's end timestamp
            // to ~the slowest branch's finish (all bars equal width).
            const endedAt = Date.now();
            const durationMs = endedAt - started;
            setSpanStatus(span, { code: 'ok' });
            // Stamp completedAt on this branch's running-step row so the
            // live poll can show it as "done waiting for siblings" while
            // slower branches keep going. The post-settle loop deletes
            // the row once the whole batch wraps.
            await this.markRunningStepCompleted(executionId, step.id, endedAt, baseLogger);
            return {
              step,
              result,
              durationMs,
              started,
              endedAt,
              telemetryOut,
              error: null as ExecutorError | null,
            };
          } catch (err) {
            const endedAt = Date.now();
            const durationMs = endedAt - started;
            if (err instanceof PausedForApproval) {
              // Pause is not a tracer-level error — workflow continues from the
              // pause point after admin approval. Do NOT stamp completedAt:
              // a paused branch is awaiting human input, not sibling
              // completion, and the UI distinguishes the two states.
              setSpanStatus(span, { code: 'ok' });
              return {
                step,
                result: null,
                durationMs,
                started,
                endedAt,
                telemetryOut,
                paused: true,
                payload: err.payload,
                // Carry partial cost (set by the retry loop's accumulator-aware
                // PausedForApproval rethrow) so the trace entry below records it.
                tokensUsed: err.tokensUsed,
                costUsd: err.costUsd,
                error: null,
              };
            }
            const execErr =
              err instanceof ExecutorError
                ? err
                : new ExecutorError(
                    step.id,
                    'executor_threw',
                    err instanceof Error ? err.message : 'Executor threw an unknown error',
                    err
                  );
            setSpanStatus(span, { code: 'error', message: execErr.message });
            // A failed branch is "done" — its wait segment ticks the same
            // way a successful one's does until the batch settles.
            await this.markRunningStepCompleted(executionId, step.id, endedAt, baseLogger);
            return {
              step,
              result: null,
              durationMs,
              started,
              endedAt,
              telemetryOut,
              error: execErr,
            };
          }
        },
        { manualStatus: true }
      )
    );

    const settled = await Promise.allSettled(promises);

    // Process results sequentially to merge safely.
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        // Should not happen — inner function catches all errors.
        continue;
      }
      const { step, result, durationMs, started, endedAt, telemetryOut, error } = outcome.value;

      // Handle pause (rare in parallel — only if human_approval is in a branch)
      if ('paused' in outcome.value && outcome.value.paused) {
        const pausedTokens = (outcome.value as { tokensUsed?: number }).tokensUsed ?? 0;
        const pausedCost = (outcome.value as { costUsd?: number }).costUsd ?? 0;
        ctx.totalTokensUsed += pausedTokens;
        ctx.totalCostUsd += pausedCost;
        trace.push({
          stepId: step.id,
          stepType: step.type,
          label: step.name,
          ...(step.description ? { description: step.description } : {}),
          status: 'awaiting_approval',
          output: outcome.value.payload,
          tokensUsed: pausedTokens,
          costUsd: pausedCost,
          startedAt: new Date(started).toISOString(),
          completedAt: new Date(endedAt).toISOString(),
          durationMs,
          input: step.config,
          ...rollupTelemetry(telemetryOut),
          ...privacyField(stepScopes.get(step.id)),
        });
        const batchApprovalData =
          typeof outcome.value.payload === 'object' && outcome.value.payload !== null
            ? (outcome.value.payload as Record<string, unknown>)
            : undefined;
        const batchPausedOk = await this.pauseForApproval(
          lease,
          ctx,
          trace,
          step.id,
          batchApprovalData
        );
        if (batchPausedOk) {
          allEvents.push(
            approvalRequired(step.id, batchPausedOk.approvalPayload ?? outcome.value.payload)
          );
        }
        batchPaused = true;
        continue;
      }

      if (error) {
        baseLogger.error('Workflow step failed (parallel)', error, {
          executionId,
          stepId: step.id,
          code: error.code,
        });
        // Capture partial cost from failed parallel branch.
        const failedTokens = error.tokensUsed;
        const failedCost = error.costUsd;
        ctx.totalTokensUsed += failedTokens;
        ctx.totalCostUsd += failedCost;
        trace.push({
          stepId: step.id,
          stepType: step.type,
          label: step.name,
          ...(step.description ? { description: step.description } : {}),
          status: 'failed',
          output: null,
          error: sanitizeError(error),
          tokensUsed: failedTokens,
          costUsd: failedCost,
          startedAt: new Date(started).toISOString(),
          completedAt: new Date(endedAt).toISOString(),
          durationMs,
          input: step.config,
          ...rollupTelemetry(telemetryOut),
          ...privacyField(stepScopes.get(step.id)),
        });
        await this.checkpoint(lease, ctx, trace, { ended: { stepId: step.id, kind: 'failed' } });
        await this.clearRunningStep(executionId, step.id, baseLogger);
        allEvents.push(workflowFailed(sanitizeError(error), step.id, ctx));
        batchFailed = true;
        batchFailureReason = sanitizeError(error);
        continue;
      }

      // Success — merge result into context.
      const stepResult = result as StepResult;
      mergeStepResult(ctx, step.id, stepResult);
      // Mirror the sequential path's provenance lift. Each branch in a
      // parallel batch gets its own trace row with its own optional
      // `provenance` field — there is no merging across siblings.
      const parallelProvenance = stepResult.skipped
        ? undefined
        : extractProvenance(stepResult.output);
      trace.push({
        stepId: step.id,
        stepType: step.type,
        label: step.name,
        ...(step.description ? { description: step.description } : {}),
        status: stepResult.skipped ? 'skipped' : 'completed',
        output: stepResult.output,
        // Mirror the sequential path: persist the skip reason so the UI
        // can show "Skipped: <error>" without scraping the SSE event log.
        ...(stepResult.skipped && stepResult.skipError ? { error: stepResult.skipError } : {}),
        // And the expectedSkip flag, same reasoning.
        ...(stepResult.skipped && stepResult.expectedSkip ? { expectedSkip: true } : {}),
        tokensUsed: stepResult.tokensUsed,
        costUsd: stepResult.costUsd,
        startedAt: new Date(started).toISOString(),
        completedAt: new Date(endedAt).toISOString(),
        durationMs,
        input: step.config,
        ...rollupTelemetry(telemetryOut),
        ...privacyField(stepScopes.get(step.id)),
        ...(parallelProvenance ? { provenance: parallelProvenance } : {}),
      });
      const nextIds = chosenNextIds(step, stepResult);
      const ending = runEndingAfter(step.id, stepResult, ctx, budgetLimitUsd, false);
      await this.checkpoint(
        lease,
        ctx,
        trace,
        ending ? { ended: ending } : { done: { stepId: step.id, nextIds } }
      );
      await this.clearRunningStep(executionId, step.id, baseLogger);

      if (stepResult.skipped) {
        allEvents.push(stepFailed(step.id, stepResult.skipError ?? 'Step skipped', false));
      } else {
        allEvents.push(
          stepCompleted(
            step.id,
            stepResult.output,
            stepResult.tokensUsed,
            stepResult.costUsd,
            durationMs
          )
        );
      }

      lastOutput = stepResult.output;

      // Mirror the sequential `failWorkflow` handling: if any branch of
      // a parallel batch authored a failure-termination signal, treat
      // the whole batch as failed and propagate the reason. The batch
      // already records each branch's trace row above, so the operator
      // can see which branch tripped the failure.
      if (typeof stepResult.failWorkflow === 'string' && stepResult.failWorkflow.length > 0) {
        allEvents.push(workflowFailed(stepResult.failWorkflow, step.id, ctx));
        batchFailed = true;
        batchFailureReason = stepResult.failWorkflow;
        continue;
      }

      allNextIds.push(...nextIds);

      // Budget check after merging branch cost. Push the specific
      // `workflow_budget_exceeded` event before `workflow_failed` so
      // subscribers can branch on the cap-breach case without
      // string-matching on the failure reason.
      if (budgetLimitUsd && ctx.totalCostUsd > budgetLimitUsd) {
        const reason = formatBudgetExceededReason(
          ctx.totalCostUsd,
          budgetLimitUsd,
          'during parallel batch'
        );
        allEvents.push(
          workflowBudgetExceeded(ctx.totalCostUsd, budgetLimitUsd, step.id, {
            executionId,
            workflowId: ctx.workflowId,
            userId: ctx.userId,
          })
        );
        allEvents.push(workflowFailed(reason, step.id, ctx));
        batchFailed = true;
        batchFailureReason = reason;
        break;
      }
    }

    return {
      events: allEvents,
      failed: batchFailed,
      paused: batchPaused,
      failureReason: batchFailureReason,
      lastOutput,
      nextIds: [...new Set(allNextIds)],
    };
  }

  /**
   * Run a step through its error strategy to completion (non-generator).
   * Used by executeParallelBatch where we cannot yield from inside Promise.all.
   *
   * Attempts are numbered from 0 and not persisted: resume is single-cursor
   * and re-runs a parallel branch from scratch, so it starts again at 0.
   */
  private async runStepToCompletion(
    step: WorkflowStep,
    ctx: ExecutionContext,
    telemetryOut: LlmTelemetryEntry[]
  ): Promise<StepResult> {
    const executor = getExecutor(step.type);
    const errorConfig = stepErrorConfigSchema.parse(step.config);
    const strategy = errorConfig.errorStrategy ?? ctx.defaultErrorStrategy ?? 'fail';
    const retryCount =
      typeof errorConfig.retryCount === 'number' ? errorConfig.retryCount : DEFAULT_RETRY_COUNT;
    const stepTimeoutMs = errorConfig.timeoutMs;

    // Same telemetry-accumulation rule as runStepWithStrategy: do NOT reset
    // telemetryOut between attempts so summed inputTokens/outputTokens
    // align with the summed tokensUsed/costUsd the retry loop produces.
    const invokeExecutor = async (attempt: number): Promise<StepResult> => {
      if (!stepTimeoutMs) {
        return executor(step, snapshotContext(ctx, telemetryOut, attempt, randomUUID()));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          executor(step, snapshotContext(ctx, telemetryOut, attempt, randomUUID())),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new ExecutorError(
                    step.id,
                    'step_timeout',
                    `Step "${step.name}" timed out after ${stepTimeoutMs}ms`,
                    undefined,
                    false
                  )
                ),
              stepTimeoutMs
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    if (strategy === 'retry') {
      let lastError: ExecutorError | null = null;
      // Accumulate partial cost from failed attempts so retries don't lose tokens.
      let accumulatedTokens = 0;
      let accumulatedCost = 0;
      for (let attempt = 0; attempt <= retryCount; attempt++) {
        try {
          const result = await invokeExecutor(attempt);
          // Include cost from prior failed attempts in the final result.
          result.tokensUsed += accumulatedTokens;
          result.costUsd += accumulatedCost;
          return result;
        } catch (err) {
          // Pause short-circuit: carry the retry accumulator through so
          // prior attempts' billed tokens reach the trace entry.
          if (err instanceof PausedForApproval) {
            if (accumulatedTokens === 0 && accumulatedCost === 0) throw err;
            throw new PausedForApproval(
              err.stepId,
              err.payload,
              err.tokensUsed + accumulatedTokens,
              err.costUsd + accumulatedCost
            );
          }
          // (Parallel retry doesn't catch BudgetExceeded — engine throws
          // it from outside the executor — so no symmetric path here.)
          lastError =
            err instanceof ExecutorError
              ? err
              : new ExecutorError(
                  step.id,
                  'executor_threw',
                  err instanceof Error ? err.message : 'Executor threw an unknown error',
                  err
                );
          accumulatedTokens += lastError.tokensUsed;
          accumulatedCost += lastError.costUsd;
          // Mirror runStepWithStrategy: rethrow non-retriable with the
          // accumulator so prior retriable attempts' billed tokens aren't
          // dropped from the trace.
          if (!lastError.retriable) {
            throw new ExecutorError(
              lastError.stepId,
              lastError.code,
              lastError.message,
              lastError.cause,
              false,
              accumulatedTokens,
              accumulatedCost,
              lastError.failWorkflow
            );
          }
          if (attempt < retryCount) {
            await sleep(backoffDelayMs(attempt));
          }
        }
      }
      throw lastError
        ? new ExecutorError(
            lastError.stepId,
            lastError.code,
            lastError.message,
            lastError.cause,
            lastError.retriable,
            accumulatedTokens,
            accumulatedCost,
            lastError.failWorkflow
          )
        : new ExecutorError(step.id, 'retry_exhausted', 'Retry exhausted');
    }

    try {
      return await invokeExecutor(0);
    } catch (err) {
      if (err instanceof PausedForApproval) throw err;
      const execErr =
        err instanceof ExecutorError
          ? err
          : new ExecutorError(
              step.id,
              'executor_threw',
              err instanceof Error ? err.message : 'Executor threw an unknown error',
              err
            );

      // Capture partial cost from the failed step for skip/fallback strategies.
      const partialTokens = execErr.tokensUsed;
      const partialCost = execErr.costUsd;

      const failWorkflow = failReasonAfterError(step, execErr, ctx);

      if (strategy === 'skip') {
        return {
          output: null,
          tokensUsed: partialTokens,
          costUsd: partialCost,
          skipped: true,
          skipError: sanitizeError(execErr),
          ...(errorConfig.expectedSkip ? { expectedSkip: true } : {}),
          ...(failWorkflow ? { failWorkflow } : {}),
        };
      }

      if (strategy === 'fallback') {
        if (errorConfig.fallbackStepId) {
          return {
            output: null,
            tokensUsed: partialTokens,
            costUsd: partialCost,
            nextStepIds: [errorConfig.fallbackStepId],
          };
        }
        return {
          output: null,
          tokensUsed: partialTokens,
          costUsd: partialCost,
          ...(failWorkflow ? { failWorkflow } : {}),
        };
      }

      // strategy === 'fail'
      throw execErr;
    }
  }

  /**
   * Create (or load) the `AiWorkflowExecution` row and build the
   * execution context. Returns everything the walker needs.
   */
  private async initRun(
    workflow: ExecuteWorkflowArg,
    inputData: Record<string, unknown>,
    options: ExecuteOptions,
    baseLogger: Logger
  ): Promise<{
    executionId: string;
    trace: ExecutionTraceEntry[];
    budgetLimitUsd?: number;
    ctx: ExecutionContext;
    resumeAfterStepId?: string;
    /** The walk position a crash-resume continues from (t-966). */
    resumePosition?: WalkPosition | null;
    /** What an approval resume knows was untaken at the pause (t-1077). */
    resumeUntaken?: string[];
    lease: LeaseHandle;
  }> {
    if (options.resumeFromExecutionId) {
      const row = await prisma.aiWorkflowExecution.findUnique({
        where: { id: options.resumeFromExecutionId },
      });
      if (!row) {
        throw new Error(`Execution row ${options.resumeFromExecutionId} not found`);
      }
      // Approval-resume vs. orphan-resume drives whether `recoveryAttempts` increments.
      // Approval pauses are clean state boundaries — no recovery cost. Orphan resume re-runs
      // the in-flight step so it counts against the cap that the orphan sweep enforces.
      const reason: ClaimReason =
        row.status === WorkflowStatus.RUNNING ? 'orphan-resume' : 'fresh-resume';
      const leaseToken = await claimLease(row.id, reason);
      if (!leaseToken) {
        throw new Error(`Execution ${row.id} is owned by another host (lease conflict on resume)`);
      }
      const rawTrace = row.executionTrace;
      const trace: ExecutionTraceEntry[] = Array.isArray(rawTrace)
        ? rawTrace.flatMap((entry) => {
            const parsed = executionTraceEntrySchema.safeParse(entry);
            return parsed.success ? [parsed.data] : [];
          })
        : [];
      if (Array.isArray(rawTrace) && trace.length < rawTrace.length) {
        baseLogger.warn('Resume: dropped corrupted trace entries', {
          executionId: row.id,
          totalEntries: rawTrace.length,
          validEntries: trace.length,
        });
      }
      // Rethread the persisted scope carrier so a resumed run's `tool_call`
      // dispatches stay scoped exactly as they were pre-crash. Scope is pinned
      // to the row at creation (like `versionId`) and is intentionally NOT
      // overridable by `options.scope` on resume — honouring a caller-supplied
      // scope here would let a paused run be re-scoped mid-flight. A malformed
      // payload is dropped (run continues unscoped) rather than failing resume.
      const resumeScope = resolvePersistedScope(row.scope, { executionId: row.id }, baseLogger);
      // The run's tool narrowing, likewise pinned at creation and never taken
      // from the caller on resume (t-1266). Unlike scope, an unreadable value
      // is not dropped: dropping it would offer the full tool list, so it
      // narrows every step to none instead.
      const resumeNarrowing = readPersistedToolNarrowing(row.toolNarrowing, row.id, baseLogger);
      const ctx = createContext({
        executionId: row.id,
        workflowId: workflow.id,
        userId: options.userId,
        inputData,
        ...(resumeScope ? { scope: resumeScope } : {}),
        ...(resumeNarrowing !== undefined ? { toolNarrowing: resumeNarrowing } : {}),
        defaultErrorStrategy: workflow.definition.errorStrategy,
        budgetLimitUsd: row.budgetLimitUsd ?? options.budgetLimitUsd,
        signal: options.signal,
        logger: baseLogger.withContext({ executionId: row.id }),
        ...(options.costLogMetadata ? { costLogMetadata: options.costLogMetadata } : {}),
      });
      // Rehydrate cumulative totals and stepOutputs from the trace.
      ctx.totalTokensUsed = row.totalTokensUsed;
      ctx.totalCostUsd = row.totalCostUsd;
      for (const entry of trace) {
        if (entry.status === 'completed' || entry.status === 'skipped') {
          ctx.stepOutputs[entry.stepId] = entry.output;
        }
      }
      // Multi-turn resume: if the in-flight step had recorded turns before the
      // crash, hand them to the executor via `ctx.resumeTurns` so it can replay
      // its in-memory state and continue from the next turn rather than
      // restart at turn 0. The dispatch cache (`ai_workflow_step_dispatch`)
      // makes the replay safe — already-completed tool calls return cached
      // results without re-firing.
      //
      // We look up turns on the running-step row keyed by `currentStep` (the
      // resume cursor), and they are replayed into that step only
      // (`ctx.resumeStepId`). Turn replay is single-cursor: a `parallel`
      // batch's branches are re-run (see `inFlight` below) but without
      // replay. No seeded workflow today nests multi-turn executors
      // (`agent_call`/`orchestrator`/`reflect`) inside a `parallel`; a
      // future contributor combining the two would need per-branch replay.
      if (row.currentStep) {
        const runningRow = await prisma.aiWorkflowRunningStep.findUnique({
          where: { executionId_stepId: { executionId: row.id, stepId: row.currentStep } },
          select: { turns: true, attempt: true, attemptId: true },
        });
        // The turns below belong to this attempt, so the step continues it —
        // number and id (#1143). Kept only if the step was really in flight;
        // see the walk-position check below.
        if (runningRow && (runningRow.attempt > 0 || runningRow.attemptId)) {
          ctx.resumeAttempt = runningRow.attempt;
          if (runningRow.attemptId) ctx.resumeAttemptId = runningRow.attemptId;
          ctx.resumeStepId = row.currentStep;
        }
        if (runningRow && runningRow.turns !== null && runningRow.turns !== undefined) {
          const parsedTurns = turnEntriesSchema.safeParse(runningRow.turns);
          if (parsedTurns.success && parsedTurns.data.length > 0) {
            ctx.resumeTurns = parsedTurns.data;
            ctx.resumeStepId = row.currentStep;
            baseLogger.info('Resume: restoring multi-turn step state', {
              executionId: row.id,
              currentStep: row.currentStep,
              turns: parsedTurns.data.length,
            });
          } else if (!parsedTurns.success) {
            // Operators need to identify which field/shape regressed without
            // re-parsing the row by hand. Log the first three issue paths and
            // messages alongside the count so a schema drift is visible from
            // the log alone. Drops the malformed payload and falls through to
            // a fresh-start resume — the dispatch cache prevents side-effect
            // re-fire, but the executor's in-memory state restarts at turn 0.
            baseLogger.warn('Resume: dropped malformed running-step turns', {
              executionId: row.id,
              issues: parsedTurns.error.issues.length,
              sampleIssues: parsedTurns.error.issues.slice(0, 3).map((issue) => ({
                path: issue.path.join('.'),
                message: issue.message,
              })),
            });
          }
        }
      }
      // A crash-resume continues from the walk position the run saved
      // (t-966); see `walk-position.ts`. A row with none — written before the
      // column existed — falls back to continuing after `currentStep`.
      //
      // Approval and retry-step resumes continue after their cursor, which
      // both point at a step the trace records as finished. Their saved
      // position is stale (the pause, or the retry's truncated trace), so it
      // is cleared below: should this run crash before saving its own, the
      // orphan resume then takes the cursor path, which is right for them.
      const resumePosition = reason === 'orphan-resume' ? parseWalkPosition(row.walkState) : null;
      // An approval pause leaves the position its step's iteration saved as it
      // began, and approving it (which sets the row PENDING) keeps it. Its
      // `untaken` is what the live walk had settled by then, so the resume can
      // use it (t-1077); the rest of it is stale. Retry-from-step clears the
      // failed run's position, so a position on a fresh resume is a pause's.
      // Only one that is the paused step's own, never an earlier pause's.
      const pausePosition = reason === 'fresh-resume' ? parseWalkPosition(row.walkState) : null;
      const resumeUntaken =
        pausePosition && row.currentStep && pausePosition.inFlight.includes(row.currentStep)
          ? (pausePosition.untaken ?? [])
          : [];
      // Continue an attempt — replay its turns, keep its number and id — only
      // for a step the saved position says was running alone and had not
      // finished. A row that outlived its step (its delete failed) is a
      // finished visit; a loop's next visit to that step is a new attempt.
      const cursor = row.currentStep;
      const cursorInFlight =
        resumePosition !== null &&
        cursor !== null &&
        !resumePosition.batch &&
        resumePosition.ended === undefined &&
        resumePosition.inFlight.includes(cursor) &&
        resumePosition.done[cursor] === undefined;
      if (!cursorInFlight) {
        ctx.resumeTurns = undefined;
        ctx.resumeAttempt = undefined;
        ctx.resumeAttemptId = undefined;
        ctx.resumeStepId = undefined;
      }
      if (reason === 'orphan-resume' && !resumePosition && row.walkState !== null) {
        // Saved by an engine this one cannot read (a rollback, a later shape):
        // the cursor path is a fallback that can skip the step in flight.
        baseLogger.warn('Resume: saved walk position unreadable, continuing after the cursor', {
          executionId: row.id,
          currentStep: row.currentStep,
        });
      }
      if (resumePosition) {
        baseLogger.info('Resume: continuing from the saved walk position', {
          executionId: row.id,
          inFlight: resumePosition.inFlight,
          finished: Object.keys(resumePosition.done),
        });
      }
      // Clear all running-step rows for this execution before re-entry. The
      // engine re-creates a row for each step as it runs it.
      await prisma.aiWorkflowRunningStep.deleteMany({ where: { executionId: row.id } });
      await prisma.aiWorkflowExecution.updateMany({
        where: { id: row.id, leaseToken },
        data: {
          status: WorkflowStatus.RUNNING,
          startedAt: row.startedAt ?? new Date(),
          ...(reason === 'orphan-resume' ? {} : { walkState: Prisma.DbNull }),
        },
      });
      return {
        executionId: row.id,
        trace,
        budgetLimitUsd: ctx.budgetLimitUsd,
        ctx,
        resumeAfterStepId: row.currentStep ?? undefined,
        resumePosition,
        resumeUntaken,
        lease: { executionId: row.id, token: leaseToken },
      };
    }

    const leaseToken = generateLeaseToken();
    const now = new Date();
    const row = await prisma.aiWorkflowExecution.create({
      data: {
        workflowId: workflow.id,
        versionId: workflow.versionId ?? null,
        userId: options.userId,
        // Conditional spread keeps the field absent on the row when
        // not set, matching how `versionId: null` is treated for
        // legacy executions. Only the rerun endpoint passes it today.
        ...(options.parentExecutionId ? { parentExecutionId: options.parentExecutionId } : {}),
        ...(options.replyConversationId
          ? { replyConversationId: options.replyConversationId }
          : {}),
        status: WorkflowStatus.RUNNING,
        inputData: inputData as unknown as Prisma.InputJsonValue,
        ...(options.scope ? { scope: options.scope } : {}),
        ...(options.toolNarrowing
          ? {
              toolNarrowing: options.toolNarrowing as unknown as Prisma.InputJsonValue,
            }
          : {}),
        executionTrace: [],
        totalTokensUsed: 0,
        totalCostUsd: 0,
        budgetLimitUsd: options.budgetLimitUsd ?? null,
        startedAt: now,
        leaseToken,
        leaseExpiresAt: leaseExpiry(now),
        lastHeartbeatAt: now,
      },
    });

    // Read the narrowing back through the same check a resume uses, so a
    // value that would fail on resume fails here too and the run gets the
    // same tools before and after an approval pause (t-1266).
    const freshNarrowing = options.toolNarrowing
      ? readPersistedToolNarrowing(options.toolNarrowing, row.id, baseLogger)
      : undefined;
    const ctx = createContext({
      executionId: row.id,
      workflowId: workflow.id,
      userId: options.userId,
      inputData,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(freshNarrowing !== undefined ? { toolNarrowing: freshNarrowing } : {}),
      defaultErrorStrategy: workflow.definition.errorStrategy,
      budgetLimitUsd: options.budgetLimitUsd,
      signal: options.signal,
      logger: baseLogger.withContext({ executionId: row.id }),
      ...(options.costLogMetadata ? { costLogMetadata: options.costLogMetadata } : {}),
    });

    return {
      executionId: row.id,
      trace: [],
      budgetLimitUsd: options.budgetLimitUsd,
      ctx,
      lease: { executionId: row.id, token: leaseToken },
    };
  }

  /** Walk edges from a given step id without executing it (resume helper). */
  private nextIdsAfter(byId: Map<string, WorkflowStep>, afterId: string): string[] {
    const step = byId.get(afterId);
    if (!step) return [];
    return step.nextSteps.map((e) => e.targetStepId);
  }

  private async markCurrentStep(
    lease: LeaseHandle,
    step: { id: string; type: string; name: string },
    logger: Logger,
    attempt = 0,
    attemptId: string | null = null,
    /**
     * The turns of an attempt a crash-resume continues: written with the new
     * row, so a second crash before the attempt records another turn still
     * finds the history its attempt id belongs to (#1143).
     */
    continuedTurns?: TurnEntry[]
  ): Promise<void> {
    const { executionId, token } = lease;
    try {
      // Two-step write: lease-guarded scalar refresh on the execution
      // row, then an upsert of the running-step row. The scalar refresh
      // also serves as the lease check — count=0 means a stale token,
      // and we skip the side-table write so we don't leak an orphaned
      // row owned by no host.
      const refreshed = await prisma.aiWorkflowExecution.updateMany({
        where: { id: executionId, leaseToken: token },
        data: {
          currentStep: step.id,
          leaseExpiresAt: leaseExpiry(),
          lastHeartbeatAt: new Date(),
        },
      });
      if (refreshed.count === 0) return;

      // Upsert keyed on (executionId, stepId). A step revisited by a loop
      // edge (or a row whose delete failed) re-enters the same stepId and
      // trips the unique constraint. Every resume deletes the rows before it
      // re-enters, so a conflict is always a NEW visit: it starts at the
      // caller's attempt with no turns, rather than inheriting the last
      // visit's turns under a different attempt number (#1143). Parallel
      // branches arrive with distinct stepIds so no collision: each branch
      // lands its own row, which is the whole reason this is a side table.
      await prisma.aiWorkflowRunningStep.upsert({
        where: { executionId_stepId: { executionId, stepId: step.id } },
        create: {
          executionId,
          stepId: step.id,
          label: step.name,
          stepType: step.type,
          attempt,
          attemptId,
          ...(continuedTurns && continuedTurns.length > 0
            ? { turns: continuedTurns as unknown as Prisma.InputJsonValue }
            : {}),
        },
        update: { startedAt: new Date(), attempt, attemptId, turns: Prisma.DbNull },
      });
    } catch (err) {
      // Non-fatal — but emit a warn so a connection-pool exhaustion or driver error doesn't
      // hide for minutes until the next checkpoint surfaces it.
      logger.warn('markCurrentStep: DB update failed (non-fatal)', {
        executionId,
        stepId: step.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Stamp `completedAt` on a running-step row at the moment a parallel
   * branch finishes — *without* deleting the row. The post-
   * `Promise.allSettled` loop in `executeParallelBatch` only persists the
   * trace and clears the side table after every sibling settles, so a
   * branch that finished early would otherwise read as "still running"
   * in the live poll until the slowest sibling caught up. Stamping
   * `completedAt` here lets the live poll surface a "done waiting for
   * siblings" state per branch, which the execution timeline strip
   * renders as a coloured processing portion plus a greyed wait
   * portion.
   *
   * Called from inside each branch's Promise callback in
   * `executeParallelBatch`. Not called for pause-for-approval — those
   * branches are awaiting human input, not sibling completion, and the
   * UI treats them as a separate state.
   *
   * Non-fatal: `updateMany` returns count=0 silently if a concurrent
   * finalize already swept the row.
   */
  private async markRunningStepCompleted(
    executionId: string,
    stepId: string,
    endedAt: number,
    logger: Logger
  ): Promise<void> {
    try {
      await prisma.aiWorkflowRunningStep.updateMany({
        where: { executionId, stepId },
        data: { completedAt: new Date(endedAt) },
      });
    } catch (err) {
      logger.warn('markRunningStepCompleted: DB update failed (non-fatal)', {
        executionId,
        stepId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Delete a single step's running-step row when it terminates (success,
   * failure, skip). Pause-for-approval keeps the row alive — the step
   * is still in flight, just waiting on input — so this is NOT called
   * from the pause paths. `finalize` does a sweep-delete for the whole
   * execution to catch terminate paths that don't go through here
   * (cancellation, fatal engine errors).
   *
   * Non-fatal: a missing row (e.g. a concurrent finalize cleared it
   * first) is fine. `deleteMany` returns count=0 silently rather than
   * throwing.
   */
  private async clearRunningStep(
    executionId: string,
    stepId: string,
    logger: Logger
  ): Promise<void> {
    try {
      await prisma.aiWorkflowRunningStep.deleteMany({
        where: { executionId, stepId },
      });
    } catch (err) {
      logger.warn('clearRunningStep: DB delete failed (non-fatal)', {
        executionId,
        stepId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Persist the latest turn snapshot for a specific step. Two-step write:
   * lease refresh on the execution row (count=0 → stale token, skip the
   * row update) then a `turns` update on the running-step row. The
   * `updateMany` (not `update`) tolerates a missing row: a concurrent
   * finalize that already swept the side table returns count=0 rather
   * than throwing P2025 — non-fatal in the same way the prior
   * column-write was.
   *
   * The full array is written each call (overwrite, not append).
   * Read-modify-write JSONB would race with concurrent writers — but the
   * lease guarantees only one host writes per execution, so overwrite is
   * correct.
   *
   * The refresh and the `turns` write share one transaction (t-882): the
   * refresh takes the run's row lock, as erasure does before it redacts the
   * run's turns, and anyone erased since the run started is then left out of
   * the turns written — the executor holds them in memory from before.
   *
   * Log-level branch on the clear-write case (`turns.length === 0`): the
   * empty-array write is fired by `executeSingleStep`'s `onAttemptStart`
   * callback between retry attempts. If THAT write fails AND the host
   * then crashes before attempt N+1's first successful turn record, a
   * subsequent resume will replay attempt N's stale turns. The dispatch
   * cache stops side-effect duplication, but the executor's reconstructed
   * in-memory state (orchestrator round counter, agent_call message
   * history, reflect draft) diverges from reality — token cost for the
   * dropped attempt's partial work is lost. Surface this as `error` (not
   * `warn`) so operators can monitor.
   */
  private async recordStepTurn(
    lease: LeaseHandle,
    stepId: string,
    turns: TurnEntry[],
    logger: Logger,
    /** Set on the retry-clear write: the attempt about to run, stored with the cleared turns. */
    next?: { attempt: number; attemptId: string }
  ): Promise<void> {
    const { executionId, token } = lease;
    const isClearWrite = turns.length === 0;
    try {
      await prisma.$transaction(async (tx) => {
        const refreshed = await tx.aiWorkflowExecution.updateMany({
          where: { id: executionId, leaseToken: token },
          data: {
            leaseExpiresAt: leaseExpiry(),
            lastHeartbeatAt: new Date(),
          },
        });
        if (refreshed.count === 0) return;
        const erased = isClearWrite
          ? null
          : await findErasedSinceRunStarted(tx, executionId, [turns]);
        const written = erased
          ? redactTurns(toJson(turns), (value) => redactErased(value, erased))
          : turns;
        await tx.aiWorkflowRunningStep.updateMany({
          where: { executionId, stepId },
          data: {
            turns: written as unknown as Prisma.InputJsonValue,
            ...(next ? { attempt: next.attempt, attemptId: next.attemptId } : {}),
          },
        });
      }, RUN_ROW_WRITE_OPTIONS);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (isClearWrite) {
        logger.error(
          'recordStepTurn: retry-clear write failed — next retry attempt may inherit stale turns on a subsequent crash; investigate DB connectivity',
          { executionId, stepId, error: errorMessage }
        );
      } else {
        logger.warn(
          'recordStepTurn: DB update failed (non-fatal — re-drive may restart at earlier turn)',
          { executionId, stepId, error: errorMessage }
        );
      }
    }
  }

  /**
   * Save the walk position on its own, lease-guarded, at the start of an
   * iteration whose trace has not changed since the last checkpoint (t-966).
   * Non-fatal like the other progress writes: a failure leaves the previous
   * position, and a crash-resume then re-runs from there.
   */
  private async saveWalkPosition(
    lease: LeaseHandle,
    position: WalkPosition,
    logger: Logger
  ): Promise<void> {
    try {
      await prisma.aiWorkflowExecution.updateMany({
        where: { id: lease.executionId, leaseToken: lease.token },
        data: { walkState: position },
      });
    } catch (err) {
      logger.warn('saveWalkPosition: DB update failed (non-fatal)', {
        executionId: lease.executionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * `record` says what the step this checkpoint writes means for the walk,
   * in the same update as its trace entry (t-966): `done` with the next steps
   * it chose, or `ended` when it ends the run, so a crash-resume continues
   * past it or finalises the run the same way rather than re-running it. The
   * first `ended` in an iteration wins, as it does live.
   */
  private async checkpoint(
    lease: LeaseHandle,
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    record?: WalkRecord
  ): Promise<void> {
    const { executionId, token } = lease;
    const contextPatchData = drainContextPatch(ctx);
    const walk = walkPositions.get(ctx);
    const position = walk?.position;
    if (position && record) {
      if ('done' in record) position.done[record.done.stepId] = record.done.nextIds;
      else position.ended ??= record.ended;
    }
    try {
      const result = await prisma.$transaction(async (tx) => {
        await archivePriorVerdict(tx, executionId, contextPatchData);
        const written = await tx.aiWorkflowExecution.updateMany({
          where: { id: executionId, leaseToken: token },
          data: {
            executionTrace: trace as unknown as Prisma.InputJsonValue,
            totalTokensUsed: ctx.totalTokensUsed,
            totalCostUsd: ctx.totalCostUsd,
            leaseExpiresAt: leaseExpiry(),
            lastHeartbeatAt: new Date(),
            ...(position ? { walkState: position } : {}),
            ...contextPatchData,
          },
        });
        if (written.count > 0) {
          await leaveOutErasedSinceStart(tx, executionId, ctx, trace, null, {
            patch: contextPatchData,
          });
        }
        return written;
      }, RUN_ROW_WRITE_OPTIONS);
      if (walk) walk.traceStale = false;
      if (result.count === 0) {
        // Lease lost — another host has claimed this run. The orphan sweep handed it off
        // because our heartbeat lapsed. Future writes from this run will keep no-opping;
        // the new owner is the source of truth.
        ctx.logger.warn('Checkpoint: lease lost — another host owns this run', {
          executionId,
        });
      }
    } catch (err) {
      // The row's trace is now behind the walk; the next position save must
      // write it too, or the position could name a step the trace never had.
      if (walk) walk.traceStale = true;
      ctx.logger.error('Checkpoint failed — in-memory trace may diverge from DB', {
        executionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Apply the paused-state write atomically with the lease clear. Returns the approval
   * payload as written — without anyone erased since the run started (t-841) — when the
   * UPDATE landed (we owned the lease and the row tipped to PAUSED_FOR_APPROVAL), and `null`
   * when `updateMany` returned `count: 0` (orphan handoff) or the write threw. Callers MUST
   * honour the return value: yielding `approvalRequired` on a `null` return would surface a
   * second SSE event for a row another host is driving — same single-owner-event contract as
   * `finalize` — and should yield the returned payload, not the one they passed in.
   */
  private async pauseForApproval(
    lease: LeaseHandle,
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    stepId: string,
    payload?: Record<string, unknown>
  ): Promise<{ approvalPayload?: Record<string, unknown> } | null> {
    const { executionId, token } = lease;
    let approvalPayload = payload;
    try {
      // Atomic terminal-state-and-lease-clear: the row stops being driven the moment its
      // status flips, so a separate clear UPDATE would leave a brief window where the
      // orphan sweep could mistake a paused row for a stuck-running one.
      const pause = (client: Pick<Prisma.TransactionClient, 'aiWorkflowExecution'>) =>
        client.aiWorkflowExecution.updateMany({
          where: { id: executionId, leaseToken: token },
          data: {
            status: WorkflowStatus.PAUSED_FOR_APPROVAL,
            currentStep: stepId,
            executionTrace: trace as unknown as Prisma.InputJsonValue,
            totalTokensUsed: ctx.totalTokensUsed,
            totalCostUsd: ctx.totalCostUsd,
            leaseToken: null,
            leaseExpiresAt: null,
          },
        });

      // A run holds its definition from the moment it starts, so an approver or
      // notification target erased since then is still in this step's config
      // (t-841). The pause writes them into the run and sends them on in the
      // events below, so it is a writer like any other (t-805): under erasure's
      // lock, anyone with a receipt is taken out of the payload and the trace
      // entry, by the rule erasure applies to a run (`redactErased`), before the
      // paused row is written.
      //
      // The subject locks come before the row, the order erasure takes them in,
      // so the two cannot deadlock. The rest of the trace is then checked as
      // every write of the run is (t-843, `leaveOutErasedSinceStart`).
      const named = approvalPayload ? approvalRecipients(approvalPayload) : null;
      const namesAnyone =
        named !== null && (named.addresses.length > 0 || named.userIds.length > 0);
      const result = await prisma.$transaction(
        async (tx) => {
          if (named && namesAnyone) {
            await boundLockWaits(tx, SUBJECT_LOCK_WAIT_MS);
            // Shared: other pauses and sends naming the same people need not
            // wait for this one; only an erasure must.
            const erased = await findErasedSubjects(tx, named, { shared: true });
            // The bound is for the subject locks only; the row write below
            // waits as it always has (review round 3).
            await boundLockWaits(tx, 0);
            if (erased.addresses.length > 0 || erased.userIds.length > 0) {
              approvalPayload = withoutErasedInPause(trace, stepId, approvalPayload, erased);
              // Never the address or the id: they are what was erased.
              ctx.logger.warn('pauseForApproval: left out people whose data was erased', {
                executionId,
                stepId,
                addresses: erased.addresses.length,
                userIds: erased.userIds.length,
              });
            }
          }
          const written = await pause(tx);
          if (written.count > 0) {
            const erased = await leaveOutErasedSinceStart(tx, executionId, ctx, trace, null);
            // The trace entry is already redacted; the events carry the payload.
            if (erased && approvalPayload) {
              const redacted = redactErased(toJson(approvalPayload), erased.erased);
              if (isRecord(redacted)) approvalPayload = redacted;
            }
          }
          return written;
        },
        namesAnyone
          ? { timeout: SUBJECT_LOCK_WAIT_MS + 10_000, maxWait: 10_000 }
          : RUN_ROW_WRITE_OPTIONS
      );
      if (result.count === 0) {
        // Lease lost — the orphan sweep handed this row to a new owner who is now the
        // source of truth. Suppress notification + hook + webhook + approvalRequired event
        // so we don't dispatch an approval card for a row another host is driving (which
        // would surface a confusing "approval no longer pending" error when the user clicks
        // the link).
        ctx.logger.warn('pauseForApproval: lease lost — suppressing notification + hook', {
          executionId,
          stepId,
        });
        return null;
      }
    } catch (err) {
      ctx.logger.error('pauseForApproval: DB update failed', err, { executionId });
      return null; // Don't emit events if DB update failed
    }

    const rawTimeout = approvalPayload?.timeoutMinutes;
    const timeoutMinutes = typeof rawTimeout === 'number' ? rawTimeout : undefined;
    const { approveUrl, rejectUrl, expiresAt } = buildApprovalUrls(
      executionId,
      env.BETTER_AUTH_URL,
      timeoutMinutes
    );

    const tokenExpiresAt = expiresAt.toISOString();

    const channel = dispatchApprovalNotification({
      executionId,
      workflowId: ctx.workflowId,
      stepId,
      prompt: approvalPayload?.prompt,
      notificationChannel: approvalPayload?.notificationChannel,
      approveUrl,
      rejectUrl,
      tokenExpiresAt,
    });

    const eventData = {
      executionId,
      workflowId: ctx.workflowId,
      userId: ctx.userId,
      stepId,
      prompt: approvalPayload?.prompt,
      notificationChannel: channel ?? approvalPayload?.notificationChannel,
      timeoutMinutes,
      approverUserIds: approvalPayload?.approverUserIds,
      approveUrl,
      rejectUrl,
      tokenExpiresAt,
    };

    emitHookEvent('workflow.paused_for_approval', eventData);

    // Webhook subscribers get the same event-hook payload plus human-readable
    // display names so receivers (Slack / email templates / Zapier) can
    // render a sentence without resolving IDs server-side. Threaded through
    // a background IIFE so the DB reads can't block the engine, and kept alive
    // past the response (t-903): the run pauses here, so its drain settles
    // next, and the approver's notification must not be frozen with it.
    keepRunningAfterResponse(
      (async () => {
        const [actorUserName, workflowDisplay] = await Promise.all([
          resolveUserDisplayName(ctx.userId),
          resolveWorkflowDisplay(ctx.workflowId),
        ]);
        await dispatchWebhookEvent('approval_required', {
          ...eventData,
          actorUserId: ctx.userId,
          actorUserName,
          workflowSlug: workflowDisplay.slug,
          workflowName: workflowDisplay.name,
        });
      })(),
      'Webhook dispatch for approval_required',
      { executionId: ctx.executionId }
    );
    return { approvalPayload };
  }

  /**
   * Apply the terminal-state write atomically with the lease clear. Returns the people the
   * write left out because they were erased since the run started (t-843; `erased: null`
   * when nobody was) when the UPDATE landed (we owned the lease and the row tipped to its
   * terminal state) — the terminal event and hook must leave them out too — and `false`
   * when `updateMany` returned `count: 0` — i.e. the orphan sweep handed this row to a new
   * owner before we got here. Callers MUST honour the return value: yielding the terminal
   * event or emitting the completion hook on a `false` return would produce duplicate
   * terminal events for the same execution (one from us, one from the new owner).
   */
  private async finalize(
    lease: LeaseHandle,
    ctx: ExecutionContext,
    trace: ExecutionTraceEntry[],
    status: WorkflowStatus,
    errorMessage: string | null,
    /** What the terminal event will carry, checked with the row (t-843). */
    finalOutput?: unknown
  ): Promise<false | { erased: ErasedSubjects | null }> {
    const { executionId, token } = lease;
    const contextPatchData = drainContextPatch(ctx);
    let erased: ErasedSubjects | null = null;
    const outputData = () =>
      status === WorkflowStatus.COMPLETED ? (ctx.stepOutputs as object) : Prisma.DbNull;
    try {
      const result = await prisma.$transaction(async (tx) => {
        await archivePriorVerdict(tx, executionId, contextPatchData);
        const written = await tx.aiWorkflowExecution.updateMany({
          where: { id: executionId, leaseToken: token },
          data: {
            status,
            executionTrace: trace as unknown as Prisma.InputJsonValue,
            totalTokensUsed: ctx.totalTokensUsed,
            totalCostUsd: ctx.totalCostUsd,
            completedAt: new Date(),
            errorMessage,
            outputData: outputData(),
            ...contextPatchData,
            leaseToken: null,
            leaseExpiresAt: null,
          },
        });
        if (written.count > 0) {
          const left = await leaveOutErasedSinceStart(tx, executionId, ctx, trace, errorMessage, {
            outputData,
            alsoSent: [finalOutput],
            patch: contextPatchData,
          });
          erased = left?.erased ?? null;
        }
        return written;
      }, RUN_ROW_WRITE_OPTIONS);
      if (result.count === 0) {
        ctx.logger.warn('finalize: lease lost before terminal write — another host owns this run', {
          executionId,
          status,
        });
        return false;
      }
      // Sweep any running-step rows for this execution. Covers terminate
      // paths that didn't go through `clearRunningStep` per step
      // (cancellation, fatal engine error, paused-then-failed). `currentStep`
      // on the execution row is intentionally preserved for post-mortem
      // diagnostics — only the in-flight live state needs clearing.
      try {
        await prisma.aiWorkflowRunningStep.deleteMany({ where: { executionId } });
      } catch (err) {
        ctx.logger.warn('finalize: running-step sweep failed (non-fatal)', {
          executionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Lease inspector entry — pairs with the `claimed` event at run
      // start so operators can see "claimed at T, released at T+N" for
      // every normal terminal. Fire-and-forget; failures logged inside
      // the helper, never block the engine.
      void recordReleaseEvent(executionId, token, 'engine-terminal', { status });
      return { erased };
    } catch (err) {
      ctx.logger.error('finalize: DB update failed — execution row is stale', err, {
        executionId,
      });
      throw err;
    }
  }
}

// ================================================================
// Helpers
// ================================================================

/**
 * Columns that any executor may patch on `AiWorkflowExecution` via
 * `StepResult.contextPatch`. Kept as an explicit allowlist so a
 * malformed patch can't reach into engine-internal columns
 * (`leaseToken`, `currentStep`, `status` etc.).
 */
const CONTEXT_PATCH_ALLOWLIST = new Set([
  'supervisorVerdict',
  'supervisorScore',
  'supervisorReport',
  'supervisorReviewedAt',
]);

/**
 * Drain `ctx.pendingContextPatch` into a plain object suitable for the
 * `data` block of a Prisma `updateMany`. Filters to columns in the
 * allowlist; resets the pending patch so the next checkpoint doesn't
 * re-write the same values.
 */
function drainContextPatch(ctx: ExecutionContext): Record<string, unknown> {
  const pending = ctx.pendingContextPatch;
  if (!pending) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(pending)) {
    if (CONTEXT_PATCH_ALLOWLIST.has(key)) {
      out[key] = value;
    } else {
      ctx.logger.warn('drainContextPatch: dropping non-allowlisted key', { key });
    }
  }
  ctx.pendingContextPatch = undefined;
  return out;
}

/**
 * Archive the run's stored verdict into a supervisor report the patch is about
 * to write, in place (t-951): the in-workflow step replaces the report whole,
 * and a run reviewed retroactively, then retried, would otherwise lose every
 * verdict before it. The stored verdict is read under the run's row lock, as
 * the review route reads it, so neither writer drops the other's.
 */
async function archivePriorVerdict(
  tx: Prisma.TransactionClient,
  executionId: string,
  patch: Record<string, unknown>
): Promise<void> {
  if (!isRecord(patch.supervisorReport)) return;
  await lockRunRow(tx, executionId);
  const stored = await tx.aiWorkflowExecution.findUnique({
    where: { id: executionId },
    select: STORED_VERDICT_SELECT,
  });
  if (stored) {
    patch.supervisorReport = withPriorArchived(patch.supervisorReport, stored, executionId);
  }
}

/**
 * The step's turns as the trace entry keeps them. `agent_call` reasoning
 * (signed, possibly summarized thinking blocks) is resume state only: it stays
 * on the running-step row, which outlives the step only while it is paused or
 * in flight and is stripped from the org export, and is left out of
 * `executionTrace`, which is kept, shown in the trace viewer and exported.
 */
function traceTurns(turns: TurnEntry[]): TurnEntry[] {
  return turns.map((turn) => {
    if (turn.kind !== 'agent_call' || turn.phase !== 'continuing' || !turn.reasoning) return turn;
    const { reasoning: _reasoning, ...rest } = turn;
    return rest;
  });
}

/** Sanitize an error for client-facing text. */
function sanitizeError(err: ExecutorError): string {
  // `executor_threw` wraps raw upstream errors (e.g. LLM provider failures)
  // whose messages may contain sensitive internals — return a generic message.
  if (err.code === 'executor_threw') {
    return `Step "${err.stepId}" failed unexpectedly`;
  }
  // All other codes are authored by us and safe to forward.
  return err.message;
}

function backoffDelayMs(attempt: number): number {
  return Math.min(500 * Math.pow(2, attempt), 5_000);
}

function attachRetryToTrace(
  trace: ExecutionTraceEntry[],
  stepId: string,
  retry: NonNullable<ExecutionTraceEntry['retries']>[number]
): WalkPosition['retryContextAt'] {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i].stepId === stepId) {
      const existing = trace[i].retries ?? [];
      trace[i] = { ...trace[i], retries: [...existing, retry] };
      // Where it went, for the walk position (t-966).
      return { entry: i, retry: existing.length, step: stepId };
    }
  }
  return undefined;
}

/**
 * A bounded retry back-edge: it sends the walk back to a step already run, so
 * it is not a dependency of its target.
 */
function isBoundedRetryEdge(edge: WorkflowStep['nextSteps'][number]): boolean {
  return Boolean(edge.maxRetries && edge.maxRetries > 0 && edge.condition);
}

/** The steps a step's forward edges lead to: every edge but a bounded retry. */
function forwardTargets(step: WorkflowStep): string[] {
  return step.nextSteps.filter((edge) => !isBoundedRetryEdge(edge)).map((e) => e.targetStepId);
}

/**
 * The reason a step whose own work failed still fails the run with, when its
 * error strategy skips it (or falls back with no fallback step): a
 * `send_notification` marked `terminalStatus: 'failed'` ends its branch as a
 * failed run whether or not its send works (t-1078). The executor's own reason
 * (from the notice body) when it gave one; otherwise the error itself, which
 * covers a step timeout and anything thrown before the executor could add it.
 * A cancelled run's abort is left alone, so the run still ends as cancelled.
 */
function failReasonAfterError(
  step: WorkflowStep,
  err: ExecutorError,
  ctx: Readonly<ExecutionContext>
): string | undefined {
  if (ctx.signal?.aborted) return undefined;
  if (err.failWorkflow) return err.failWorkflow;
  const endsRunFailed =
    step.type === 'send_notification' &&
    isRecord(step.config) &&
    step.config.terminalStatus === 'failed';
  return endsRunFailed ? sanitizeError(err) : undefined;
}

/** The steps a finished step hands on to: the ones it chose, else every outgoing edge. */
function chosenNextIds(step: WorkflowStep, result: StepResult): string[] {
  return result.nextStepIds && result.nextStepIds.length > 0
    ? result.nextStepIds
    : step.nextSteps.map((edge) => edge.targetStepId);
}

/**
 * How a finished step ends the run, if it does, for its checkpoint to record
 * in the walk position (see `checkpoint`). Checked in the order the live walk
 * acts on them. A parallel batch ignores `terminal` live, so its branches pass
 * `honoursTerminal: false`.
 */
function runEndingAfter(
  stepId: string,
  result: StepResult,
  ctx: ExecutionContext,
  budgetLimitUsd: number | undefined,
  honoursTerminal: boolean
): WalkPosition['ended'] {
  if (budgetLimitUsd && ctx.totalCostUsd > budgetLimitUsd) return { stepId, kind: 'budget' };
  if (typeof result.failWorkflow === 'string' && result.failWorkflow.length > 0) {
    return { stepId, kind: 'failWorkflow', message: result.failWorkflow };
  }
  if (honoursTerminal && result.terminal === true) return { stepId, kind: 'terminal' };
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The approval payload without the people in `erased`, and the paused step's
 * trace entry — its config (`input`) and its payload (`output`), which the
 * approval routes read approvers from — rewritten to match, in place, by the
 * rule erasure applies to a run (t-841).
 */
function withoutErasedInPause(
  trace: ExecutionTraceEntry[],
  stepId: string,
  payload: Record<string, unknown> | undefined,
  erased: ErasedSubjects
): Record<string, unknown> | undefined {
  const entry = trace.findLast((e) => e.stepId === stepId && e.status === 'awaiting_approval');
  if (entry) {
    if (entry.input !== undefined) entry.input = redactErased(toJson(entry.input), erased);
    entry.output = redactErased(toJson(entry.output), erased);
  }
  if (!payload) return payload;
  const redacted = redactErased(toJson(payload), erased);
  return isRecord(redacted) ? redacted : payload;
}

/**
 * Take anyone erased since the run started out of what it holds, and out of
 * the row just written, in the transaction that wrote it (t-843).
 *
 * A run holds its input, step outputs and trace in memory and writes the trace
 * whole at every step, so a write after an erasure would restore what the
 * erasure removed. Call it after the write: the write has locked the row, so
 * an erasure that held the row first has committed and its receipt is seen,
 * and one that comes after waits for this transaction and reads what it wrote.
 * When anyone is found the trace, `ctx.inputData` and `ctx.stepOutputs` are
 * redacted in place by the rule erasure applies to a run (`redactErased`), so
 * later steps and writes carry the redacted values, and the row is written
 * again with them. Null when nobody was erased: the one indexed query in
 * `findErasedSinceRunStarted` is then the whole cost.
 */
async function leaveOutErasedSinceStart(
  tx: Prisma.TransactionClient,
  executionId: string,
  ctx: ExecutionContext,
  trace: ExecutionTraceEntry[],
  errorMessage: string | null,
  {
    outputData,
    alsoSent = [],
    patch = {},
  }: {
    outputData?: () => object;
    /**
     * Values the caller sends on after the write and redacts itself from the
     * result — the completion event's output, which holds the last step's
     * output as it was before any redaction.
     */
    alsoSent?: unknown[];
    /**
     * The context patch the write carried. Its supervisor report quotes step
     * outputs, so it is checked and rewritten with the rest (t-882).
     */
    patch?: Record<string, unknown>;
  } = {}
): Promise<{ erased: ErasedSubjects } | null> {
  const report = patch.supervisorReport;
  const erased = await findErasedSinceRunStarted(tx, executionId, [
    ctx.inputData,
    ctx.stepOutputs,
    trace,
    errorMessage,
    report,
    ...alsoSent,
  ]);
  if (!erased) return null;

  for (const entry of trace) {
    const redacted = redactErased(toJson(entry), erased);
    if (isRecord(redacted)) Object.assign(entry, redacted);
  }
  const outputs = redactErased(toJson(ctx.stepOutputs), erased);
  if (isRecord(outputs)) Object.assign(ctx.stepOutputs, outputs);
  const input = redactErased(toJson(ctx.inputData), erased);
  if (isRecord(input)) ctx.inputData = input;
  const error = errorMessage === null ? null : redactErased(errorMessage, erased);

  await tx.aiWorkflowExecution.updateMany({
    where: { id: executionId },
    data: {
      executionTrace: trace as unknown as Prisma.InputJsonValue,
      inputData: ctx.inputData as Prisma.InputJsonValue,
      ...(typeof error === 'string' ? { errorMessage: error } : {}),
      ...(outputData ? { outputData: outputData() } : {}),
      ...(isRecord(report)
        ? { supervisorReport: redactErased(toJson(report), erased) ?? Prisma.DbNull }
        : {}),
    },
  });
  // Never the address or the id: they are what was erased.
  ctx.logger.warn('Run write: left out people whose data was erased', {
    executionId,
    addresses: erased.addresses.length,
    userIds: erased.userIds.length,
  });
  return { erased };
}
