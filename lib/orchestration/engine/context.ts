/**
 * Execution context — shared state passed to every executor.
 *
 * The context accumulates token counts, cost, and per-step outputs as
 * the engine walks the DAG. Executors receive a **frozen snapshot** and
 * return a `StepResult`; the engine calls `mergeStepResult()` to fold
 * the result back into the live context.
 *
 * This keeps executors side-effect-free w.r.t. context mutation, which
 * makes them trivial to unit-test and protects against executors
 * accidentally clobbering each other's state during parallel branches.
 */

import type { Logger } from '@/lib/logging';
import type { LlmTelemetryEntry, StepResult, TurnEntry } from '@/types/orchestration';
import { platformScope } from '@/lib/orchestration/scope';
import type { RunToolNarrowing } from '@/lib/orchestration/chat/tool-narrowing';

/**
 * Context passed to each step executor.
 *
 * Most fields are read-only from the executor's perspective; the only
 * mutable scratchpad is `variables`. Even there, executors should
 * prefer adding scoped sub-keys rather than mutating existing ones.
 */
export interface ExecutionContext {
  /** `AiWorkflowExecution.id` of the row backing this run. */
  executionId: string;
  /** `AiWorkflow.id` being executed. */
  workflowId: string;
  /** User who initiated the execution. Forwarded to cost-tracking. */
  userId: string | null;
  /** The raw `inputData` supplied by the caller. */
  inputData: Record<string, unknown>;
  /**
   * Optional free-form scope carrier for this run, mirroring
   * `CapabilityContext.scope`. The engine forwards it verbatim into the
   * `CapabilityContext` built by the `tool_call` executor, so a capability
   * can refuse to run outside its intended scope. Sourced from
   * `AiWorkflowExecution.scope` (so it survives crash-resume) — core names
   * no keys and no built-in capability reads it. Undefined leaves behaviour
   * unchanged.
   */
  scope?: Record<string, string>;
  /**
   * Whether {@link ExecutionContext.scope} may bind a capability's arguments.
   * Declared so the compiler can see it at every forwarding site — it was set
   * on this object without being declared here, and the executors that build
   * the real `CapabilityContext` dropped it in silence (#586).
   */
  scopeIsAuthoritative?: boolean;
  /**
   * The person this run is narrowed for, when `run_workflow` started it from
   * chat (t-1266): read from `AiWorkflowExecution.toolNarrowing`, so it
   * survives an approval pause and a resume. `'unreadable'` when the saved
   * value failed its schema, which narrows every step to no tools. Absent for
   * a run not started from chat, which is not narrowed. See
   * `narrowWorkflowStepTools` in `lib/orchestration/chat/tool-narrowing.ts`.
   */
  toolNarrowing?: RunToolNarrowing;
  /** Map of `step.id` → that step's structured output so far. */
  stepOutputs: Record<string, unknown>;
  /** Free-form scratchpad for executors (planner state, loop counters, ...). */
  variables: Record<string, unknown>;
  /** Running total of tokens consumed by LLM calls in this execution. */
  totalTokensUsed: number;
  /** Running total of cost incurred by this execution in USD. */
  totalCostUsd: number;
  /** Optional hard cap on `totalCostUsd`. When exceeded, the engine aborts. */
  budgetLimitUsd?: number;
  /** Workflow-level default error strategy — used when a step doesn't specify its own. */
  defaultErrorStrategy: 'retry' | 'fallback' | 'skip' | 'fail';
  /** External cancellation signal forwarded to provider calls. */
  signal?: AbortSignal;
  /** Child logger scoped to `{ executionId, workflowId }`. */
  logger: Logger;
  /**
   * Per-step LLM telemetry accumulator. Snapshots produced by
   * `snapshotContext` always carry their own array (the engine threads
   * one in via `telemetryOut` so it can drain entries after the executor
   * returns). The live context produced by `createContext` carries an
   * empty array as well, but it is never read in production — the engine
   * only reads from the per-step `telemetryOut` array.
   *
   * Optional on the type so existing test fixtures that build literal
   * ExecutionContext shapes don't have to change. Production callers
   * (engine, `runLlmCall`, `agent_call`) all set or guard the array.
   */
  stepTelemetry?: LlmTelemetryEntry[];
  /**
   * Resume state for multi-turn step types. When non-empty, the executor
   * (`agent_call`, `orchestrator`, `reflect`) is being re-invoked after a
   * crash and should restore its in-memory state from these entries rather
   * than starting from turn 0. The engine populates this from the
   * resume target's `AiWorkflowRunningStep.turns` on the resume path and
   * clears it after the first multi-turn step terminates — a one-shot
   * field for the in-flight step only.
   *
   * Single-shot step types ignore this field; their crash safety comes from
   * the dispatch cache, not turn replay.
   */
  resumeTurns?: TurnEntry[];
  /**
   * The step `resumeTurns` and `resumeAttempt` were recorded by.
   * `executeSingleStep` hands them only to that step and drops them for any
   * other, so a resume never replays one step's state into the next (t-966).
   */
  resumeStepId?: string;
  /**
   * The attempt the resume target was on when the run stopped, read from its
   * `AiWorkflowRunningStep.attempt`. `resumeTurns` belong to that attempt, so
   * the engine continues it rather than restarting the step's attempt count
   * at 0 (#1143). Set and cleared alongside `resumeTurns`.
   */
  resumeAttempt?: number;
  /** The id of that attempt (`AiWorkflowRunningStep.attemptId`), set alongside `resumeAttempt`. */
  resumeAttemptId?: string;
  /**
   * Which attempt of the current step this snapshot runs in: 0 for the first,
   * 1 for the first retry, and so on, continuing across a resume. Set only on
   * the snapshot handed to an executor — the live context is shared by
   * parallel branches, so it never carries one. The executors that dispatch
   * capabilities forward it as `CapabilityContext.stepAttempt`.
   */
  stepAttempt?: number;
  /**
   * An id for this attempt of the current step, unique in the run: minted
   * fresh each time the engine runs a step's executor, and reused only when
   * a crash-resume continues the attempt the run stopped in. Set only on
   * executor snapshots. The capability-dispatching executors forward it as
   * `CapabilityContext.stepAttemptId` (#1143).
   */
  stepAttemptId?: string;
  /**
   * Mid-step checkpoint hook. Multi-turn executors call this after each
   * completed turn to persist progress. The engine's implementation appends
   * to an in-memory accumulator AND writes the full array to the
   * step's `AiWorkflowRunningStep.turns` (lease-guarded by a paired
   * lease-refresh on the execution row). The lease is refreshed so a
   * long single step doesn't lose ownership while a heartbeat tick is
   * queued.
   *
   * Optional on the type so single-shot executors and test fixtures can
   * ignore it. The engine sets this field for every step; calling it from
   * any executor is no-op safe.
   */
  recordTurn?: (turn: TurnEntry) => Promise<void>;
  /**
   * Accumulated column patches from `StepResult.contextPatch`. The
   * engine spreads this into the data block of the next checkpoint /
   * finalize Prisma update so writes stay lease-guarded. Later patches
   * shallow-overwrite earlier values for the same key — the most recent
   * supervisor invocation wins.
   *
   * Not mutated by executors directly; only `mergeStepResult` writes
   * here. Engine code reads + clears.
   */
  pendingContextPatch?: Record<string, unknown>;
  /**
   * Extra key/value pairs that LLM-cost-emitting executors (`agent_call`,
   * `chat_turn`, and the judge-driven executors) spread into the
   * `metadata` field they pass to `logCost`. The intended use is the
   * evaluation worker tagging every cost row a workflow-as-subject run
   * generates with `{ evaluationRunId, role: 'subject' }` — the
   * empirical cost estimator reads those rows back by metadata.
   *
   * Executors must merge (not replace) their own metadata so per-step
   * fields like `stepId` / `iteration` still land on the row.
   */
  costLogMetadata?: Record<string, unknown>;
}

/**
 * Build a fresh `ExecutionContext`. The engine calls this once at the
 * start of `execute()` before yielding `workflow_started`.
 */
export function createContext(params: {
  executionId: string;
  workflowId: string;
  userId: string | null;
  inputData: Record<string, unknown>;
  scope?: Record<string, string>;
  toolNarrowing?: RunToolNarrowing;
  defaultErrorStrategy?: 'retry' | 'fallback' | 'skip' | 'fail';
  budgetLimitUsd?: number;
  signal?: AbortSignal;
  logger: Logger;
  costLogMetadata?: Record<string, unknown>;
}): ExecutionContext {
  return {
    executionId: params.executionId,
    workflowId: params.workflowId,
    userId: params.userId,
    inputData: params.inputData,
    stepOutputs: {},
    variables: {},
    totalTokensUsed: 0,
    totalCostUsd: 0,
    defaultErrorStrategy: params.defaultErrorStrategy ?? 'fail',
    budgetLimitUsd: params.budgetLimitUsd,
    signal: params.signal,
    logger: params.logger,
    stepTelemetry: [],
    // Authoritative: persisted on the execution/schedule/trigger row by an
    // admin route and re-validated on read by `resolvePersistedScope`.
    // Authoritative by construction: this scope came off
    // `AiWorkflow{Execution,Schedule,Trigger}.scope`, whose writers are the
    // admin execute/rerun routes, the scheduler, and the inbound trigger route.
    // `run_workflow` — the one path that could carry a consumer-supplied scope
    // into `engine.execute()` — drops a non-authoritative one rather than
    // passing it, so the column never holds a consumer's hint. If a new writer
    // of that column appears, it must uphold this.
    //
    // **One writer is not purely operator config**, and a fork adapter author
    // should know it: the inbound route merges an adapter's `normalise()`
    // scope UNDER the operator's static `AiWorkflowTrigger.scope`, so an
    // adapter may contribute a key the operator did not pin — derived from the
    // verified request payload. That is not an escalation (absent the key the
    // binding would be `unpinned` on it, leaving the caller's own argument
    // unchecked, so the adapter key is strictly more restrictive), but it does
    // mean a bound value can originate from a payload rather than from config.
    ...platformScope(params.scope),
    ...(params.toolNarrowing !== undefined ? { toolNarrowing: params.toolNarrowing } : {}),
    ...(params.costLogMetadata ? { costLogMetadata: params.costLogMetadata } : {}),
  };
}

/**
 * Fold a `StepResult` back into the live context.
 *
 * - Records `result.output` under `ctx.stepOutputs[stepId]`.
 * - Accumulates `tokensUsed` and `costUsd` onto the running totals.
 *
 * Returns the mutated context for fluent chaining; the context is
 * mutated in place so holders of the reference see the new totals.
 */
export function mergeStepResult(
  ctx: ExecutionContext,
  stepId: string,
  result: StepResult
): ExecutionContext {
  ctx.stepOutputs[stepId] = result.output;
  ctx.totalTokensUsed += result.tokensUsed;
  ctx.totalCostUsd += result.costUsd;
  if (result.contextPatch) {
    ctx.pendingContextPatch = { ...(ctx.pendingContextPatch ?? {}), ...result.contextPatch };
  }
  return ctx;
}

/**
 * Produce a read-only snapshot of the context to pass to an executor.
 *
 * `Object.freeze` is shallow — executors that want to mutate
 * `stepOutputs` or `variables` will get a clear runtime error rather
 * than silently corrupting shared state during parallel branches.
 *
 * `stepTelemetry` is a write channel: every snapshot gets its OWN array
 * so concurrent parallel branches don't interleave. When the engine wants
 * to capture telemetry from a specific step, it passes its own array via
 * `telemetryOut` and reads the entries back after the executor returns.
 * Callers that don't pass `telemetryOut` (e.g., test harnesses) still get
 * a correctly-typed empty array — pushes are silently discarded.
 *
 * `stepAttempt` and `stepAttemptId` say which attempt of the step this
 * snapshot runs in (see `ExecutionContext`); the engine passes both on every
 * executor call.
 */
export function snapshotContext(
  ctx: ExecutionContext,
  telemetryOut?: LlmTelemetryEntry[],
  stepAttempt?: number,
  stepAttemptId?: string
): Readonly<ExecutionContext> {
  return Object.freeze({
    ...ctx,
    stepOutputs: Object.freeze({ ...ctx.stepOutputs }),
    variables: Object.freeze({ ...ctx.variables }),
    stepTelemetry: telemetryOut ?? [],
    ...(stepAttempt !== undefined ? { stepAttempt } : {}),
    ...(stepAttemptId !== undefined ? { stepAttemptId } : {}),
  });
}
