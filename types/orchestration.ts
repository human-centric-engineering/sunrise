/**
 * Agent Orchestration Types
 *
 * TypeScript types for the Agent Orchestration Layer including
 * agent configuration, workflows, conversations, knowledge base,
 * evaluation, cost tracking, and provider configuration.
 */

import type { EmbeddingsPolicy } from '@/lib/orchestration/privacy/settings-policy';
import type {
  ConfidentialPolicy,
  PrivacyMode,
  SensitivityGroup,
} from '@/lib/privacy/adapters/types';
import type {
  User,
  AiAgent,
  AiCapability,
  AiConversation,
  AiMessage,
  AiWorkflow,
  AiWorkflowExecution,
  AiWorkflowVersion,
  AiKnowledgeDocument,
  AiKnowledgeChunk,
  AiEvaluationSession,
  AiEvaluationLog,
  AiCostLog,
  AiProviderConfig,
  AiProviderModel,
} from '@/types/prisma';
import type { ProvenanceItem } from '@/lib/orchestration/provenance/types';
import type {
  LlmFinishReason,
  LlmReasoningBlock,
  ProviderTools,
  ReasoningEffort,
  ServiceTier,
  Verbosity,
} from '@/lib/orchestration/llm/types';

// ============================================================================
// Enums
// ============================================================================

/** LLM provider identifiers */
export const AgentProvider = {
  ANTHROPIC: 'anthropic',
  OPENAI: 'openai',
  OLLAMA: 'ollama',
  TOGETHER: 'together',
} as const;
export type AgentProvider = (typeof AgentProvider)[keyof typeof AgentProvider];

/** How a capability is executed */
export const ExecutionType = {
  INTERNAL: 'internal',
  API: 'api',
  WEBHOOK: 'webhook',
} as const;
export type ExecutionType = (typeof ExecutionType)[keyof typeof ExecutionType];

/** Workflow execution lifecycle states */
export const WorkflowStatus = {
  PENDING: 'pending',
  RUNNING: 'running',
  PAUSED_FOR_APPROVAL: 'paused_for_approval',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const;
export type WorkflowStatus = (typeof WorkflowStatus)[keyof typeof WorkflowStatus];

/** Chat message roles */
export const MessageRole = {
  USER: 'user',
  ASSISTANT: 'assistant',
  SYSTEM: 'system',
  TOOL: 'tool',
} as const;
export type MessageRole = (typeof MessageRole)[keyof typeof MessageRole];

/** Evaluation session lifecycle states */
export const EvaluationStatus = {
  DRAFT: 'draft',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  ARCHIVED: 'archived',
} as const;
export type EvaluationStatus = (typeof EvaluationStatus)[keyof typeof EvaluationStatus];

/** Types of evaluation log events */
export const EventType = {
  USER_INPUT: 'user_input',
  AI_RESPONSE: 'ai_response',
  CAPABILITY_CALL: 'capability_call',
  CAPABILITY_RESULT: 'capability_result',
  ERROR: 'error',
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

/** Cost log operation types */
export const CostOperation = {
  CHAT: 'chat',
  TOOL_CALL: 'tool_call',
  EMBEDDING: 'embedding',
  EVALUATION: 'evaluation',
  TRANSCRIPTION: 'transcription',
  /**
   * Image / PDF attachment processing. Priced flat per attachment for
   * v1 — actual provider billing rolls up under the chat-completion
   * row; this operation tracks attachment-specific overhead the
   * platform charges for serving the modality.
   */
  VISION: 'vision',
  /**
   * Post-upload BM25 keyword enrichment on a knowledge document — runs
   * a chat completion per chunk to generate 3–8 keyword phrases. Split
   * from the regular `chat` operation so the Costs admin can show how
   * much operators have spent on this opt-in enrichment.
   */
  KNOWLEDGE_ENRICH_KEYWORDS: 'knowledge.enrich_keywords',
  /**
   * Outbound messages dispatched via `send_message_to_channel`
   * (SMS, WhatsApp, future channels). Separated from `chat` and
   * `tool_call` so Costs analytics can isolate per-channel vendor spend
   * (Twilio per-segment SMS, Meta WhatsApp conversation pricing) from
   * LLM spend. Metadata carries `{ provider, channel }`.
   */
  OUTBOUND_MESSAGE: 'outbound_message',
  /**
   * Subject execution (agent chat or workflow run) inside a batch
   * evaluation run. One row per case; tagged with `evaluationRunId`
   * in metadata. Split from `chat` so Costs analytics can isolate the
   * cost of running test cases from the cost of serving real users.
   */
  EVALUATION_BATCH: 'evaluation.batch',
  /**
   * Model-based grader call (faithfulness, groundedness, relevance,
   * custom rubric, RAG metrics) inside an evaluation run. One row per
   * case×grader pair (aggregated per run when written). Split from
   * `evaluation` so the existing manual-session summary spend stays
   * comparable to historical rows.
   */
  EVALUATION_JUDGE: 'evaluation.judge',
} as const;
export type CostOperation = (typeof CostOperation)[keyof typeof CostOperation];

/** Knowledge document processing states */
export const DocumentStatus = {
  PROCESSING: 'processing',
  READY: 'ready',
  FAILED: 'failed',
} as const;
export type DocumentStatus = (typeof DocumentStatus)[keyof typeof DocumentStatus];

/** LLM provider types */
export const ProviderType = {
  ANTHROPIC: 'anthropic',
  OPENAI_COMPATIBLE: 'openai-compatible',
} as const;
export type ProviderType = (typeof ProviderType)[keyof typeof ProviderType];

// ============================================================================
// Workflow Types
// ============================================================================

/**
 * Workflow step type identifier.
 *
 * This is an open string type — not a closed union — so new step types
 * can be added to the knowledge base and used in workflows without
 * modifying this file.
 *
 * Initial step types:
 * - "chain"           — sequential LLM calls
 * - "route"           — conditional branching
 * - "parallel"        — concurrent execution
 * - "reflect"         — self-critique loop
 * - "tool_call"       — capability invocation
 * - "plan"            — planning/decomposition
 * - "human_approval"  — pause for human review
 * - "rag_retrieve"    — knowledge base retrieval
 * - "llm_call"        — single LLM invocation
 *
 * Additional types (e.g. "orchestrator_worker", "blackboard", "debate")
 * can be registered via the knowledge base without code changes.
 */
export type WorkflowStepType = string;

/** Well-known step types for autocomplete and documentation */
export const KNOWN_STEP_TYPES = [
  'chain',
  'route',
  'parallel',
  'reflect',
  'tool_call',
  'plan',
  'human_approval',
  'rag_retrieve',
  'llm_call',
  'guard',
  'evaluate',
  'judge_call',
  'external_call',
  'agent_call',
  'chat_turn',
  'send_notification',
  'orchestrator',
  'supervisor',
  'report',
] as const;

/** A conditional edge connecting workflow steps */
export interface ConditionalEdge {
  /** ID of the target step */
  targetStepId: string;
  /** Optional condition expression; if omitted, edge is unconditional */
  condition?: string;
  /**
   * Maximum number of times this edge may loop back to an already-visited
   * step. Only meaningful on back-edges (edges that point to an ancestor
   * in the DAG). Requires a `condition` so the loop only triggers on
   * specific outcomes. The DAG validator permits cycles on edges that
   * carry this property; the engine tracks iteration count at runtime.
   */
  maxRetries?: number;
  /**
   * Authoring-only: absolute (x, y) of a quadratic-bezier control point
   * in flow coordinates. Lets the canvas bow an edge around intervening
   * nodes — important for retry back-edges that would otherwise cut
   * through the forward steps. Persisted on save and re-applied on
   * load. The engine ignores this field.
   */
  _layout?: {
    controlPointX: number;
    controlPointY: number;
  };
}

/** A single step in a workflow DAG */
export interface WorkflowStep {
  /** Unique step identifier within the workflow */
  id: string;
  /** Human-readable step name */
  name: string;
  /**
   * Optional one-or-two sentence explanation of why this step exists and what
   * it contributes. Surfaces on hover and in the expanded trace row in the
   * execution viewer, and renders as a `<Textarea>` in the workflow builder's
   * block-config panel. Capped at 500 chars by the Zod schema.
   */
  description?: string;
  /** Step type — see WorkflowStepType for known types */
  type: WorkflowStepType;
  /** Step-specific configuration */
  config: Record<string, unknown>;
  /** Outgoing edges to subsequent steps */
  nextSteps: ConditionalEdge[];
}

/** Complete workflow DAG definition stored in AiWorkflowVersion.snapshot */
export interface WorkflowDefinition {
  /** All steps in the workflow */
  steps: WorkflowStep[];
  /** ID of the first step to execute */
  entryStepId: string;
  /** How to handle step failures */
  errorStrategy: 'retry' | 'fallback' | 'skip' | 'fail';
}

// ============================================================================
// Workflow Execution Events (Session 5.2)
// ============================================================================

/**
 * Platform-agnostic workflow execution event.
 *
 * Returned by `OrchestrationEngine.execute()` as `AsyncIterable<ExecutionEvent>`.
 * The API layer converts these to SSE frames via `sseResponse`.
 *
 * Event ordering invariant (happy path):
 *   `workflow_started` → N × (`step_started` → `step_completed`) → `workflow_completed`
 *
 * On failure:
 *   `... → step_failed → workflow_failed`
 *
 * On pause:
 *   `... → step_started → approval_required` (stream ends here;
 *   execution row transitions to `paused_for_approval`).
 */
export type ExecutionEvent =
  | { type: 'workflow_started'; executionId: string; workflowId: string }
  | {
      type: 'step_started';
      stepId: string;
      stepType: WorkflowStepType;
      label: string;
      /** Optional `WorkflowStep.description` so the live execution panel can surface it without waiting for the persisted trace entry. Absent when the step has no description configured. */
      description?: string;
    }
  | {
      type: 'step_completed';
      stepId: string;
      output: unknown;
      tokensUsed: number;
      costUsd: number;
      durationMs: number;
    }
  | { type: 'step_failed'; stepId: string; error: string; willRetry: boolean }
  | {
      type: 'step_retry';
      fromStepId: string;
      targetStepId: string;
      attempt: number;
      maxRetries: number;
      reason: string;
      // True when the retry budget is exhausted and `targetStepId`
      // points to a sibling fallback edge instead of the retry target.
      exhausted?: boolean;
    }
  | { type: 'approval_required'; stepId: string; payload: unknown }
  | { type: 'budget_warning'; usedUsd: number; limitUsd: number }
  | {
      // Fires before `workflow_failed` when the cause is the
      // per-execution cap, so webhook subscribers can branch on the
      // more-specific event (runaway-loop guard from improvement #39)
      // without writing a string-match on `workflow_failed.error`.
      // The terminal `workflow_failed` still follows.
      type: 'workflow_budget_exceeded';
      usedUsd: number;
      limitUsd: number;
      failedStepId: string;
    }
  | {
      type: 'workflow_completed';
      output: unknown;
      totalTokensUsed: number;
      totalCostUsd: number;
    }
  | { type: 'workflow_failed'; error: string; failedStepId?: string };

/**
 * One entry in the persisted `AiWorkflowExecution.executionTrace` JSON array.
 *
 * The engine writes one entry per completed step (or per terminally-failed
 * step). Survives process restarts and is the source of truth for the
 * execution detail view.
 *
 * The trailing optional fields (`input`, `model`, `provider`, `inputTokens`,
 * `outputTokens`, `llmDurationMs`) were added in the trace-viewer / latency
 * attribution work (item 10 of `improvement-priorities.md`). They are all
 * optional so historical rows continue to parse cleanly — `executionTraceSchema`
 * is back-compatible.
 */
/**
 * One turn within a multi-turn step (`agent_call`, `orchestrator`, `reflect`).
 *
 * Persisted mid-flight to `AiWorkflowExecution.currentStepTurns` so a crashed
 * run resumes from the next turn rather than restarting the whole step. On
 * step termination the engine moves the array into the trace entry's `turns`
 * field; from then on the entries are read-only history.
 *
 * Discriminated by `kind` so each step type carries the state shape its
 * executor needs to resume:
 *  - `agent_call` — one tool-iteration: assistant content + the tool call/
 *    result it triggered. Replay rebuilds `currentMessages` for the next LLM
 *    call without re-firing the tool dispatch (the dispatch cache handles
 *    that).
 *  - `orchestrator` — one round: the planner's reasoning + every delegation's
 *    outcome + a final-answer hint. Replay restores the `rounds` array; the
 *    next planner call sees them as prior context.
 *  - `reflect` — one iteration: the draft after this round's revision +
 *    convergence flag. Replay restores the latest draft and resumes the loop.
 */
export type TurnEntry = AgentCallTurn | OrchestratorTurn | ReflectTurn;

/**
 * Fields shared by every `agent_call` iteration entry, regardless of phase.
 * Not exported on its own — `AgentCallTurn` is the public union below.
 */
interface AgentCallTurnBase {
  kind: 'agent_call';
  /** 0-indexed tool-iteration counter within the step. Increments per LLM call. */
  index: number;
  /** Outer turn index when in multi-turn mode; absent in single-turn mode. */
  outerTurn?: number;
  /** Assistant content from the LLM response that closed this iteration. */
  assistantContent: string;
  tokensUsed: number;
  costUsd: number;
  /**
   * Provider web searches this iteration ran. Summed on resume, so the
   * agent's per-reply search limit holds across a crash. Absent means none.
   */
  webSearchRequests?: number;
}

/**
 * A continuing iteration — the assistant called a tool and the dispatched
 * result is captured. Replay re-emits this as the assistant + tool message
 * pair when rebuilding `currentMessages`.
 */
export interface AgentCallTurnContinuing extends AgentCallTurnBase {
  phase: 'continuing';
  toolCall: { id: string; name: string; arguments: Record<string, unknown> };
  /** The dispatcher's result for `toolCall`, JSON-serialisable. */
  toolResult: unknown;
  /**
   * The reasoning blocks the provider returned with this turn, replayed on
   * resume (Anthropic rejects a continued tool loop without them when
   * thinking is on). Kept on the running-step checkpoint only — the engine
   * strips it from the `executionTrace` copy of the turns.
   */
  reasoning?: LlmReasoningBlock[];
}

/**
 * A terminal iteration — the assistant produced final content with no tool
 * call (either the LLM declined to call a tool, or a `skipFollowup`
 * capability synthesised the result). Resume short-circuits when the last
 * prior turn is `terminal`.
 */
export interface AgentCallTurnTerminal extends AgentCallTurnBase {
  phase: 'terminal';
}

/**
 * Discriminated by `phase`. The 2 valid runtime states are continuing
 * (toolCall + toolResult required) and terminal (both absent). The split
 * makes one-sided entries (toolCall without toolResult, etc.) unrepresentable
 * — both at the TS layer and after Zod parse.
 */
export type AgentCallTurn = AgentCallTurnContinuing | AgentCallTurnTerminal;

export interface OrchestratorTurn {
  kind: 'orchestrator';
  /** 1-indexed round number, matching the `rounds` array shape. */
  round: number;
  plannerReasoning?: string;
  delegations: Array<{
    agentSlug: string;
    message: string;
    output: unknown;
    tokensUsed: number;
    costUsd: number;
    error?: string;
  }>;
  plannerTokensUsed: number;
  plannerCostUsd: number;
  /** Final answer if the planner returned one this round (signals stop). */
  finalAnswer?: string;
}

export interface ReflectTurn {
  kind: 'reflect';
  /** 0-indexed iteration counter. */
  iteration: number;
  /** Draft text after this iteration's critique/revision. */
  draft: string;
  /** True when this iteration triggered the convergence stop ("no further changes"). */
  converged: boolean;
  tokensUsed: number;
  costUsd: number;
}

export interface ExecutionTraceEntry {
  stepId: string;
  stepType: WorkflowStepType;
  label: string;
  /**
   * Snapshot of `WorkflowStep.description` at execution time. Carried onto
   * every trace entry by the engine so the viewer can show step context on
   * hover and in the expanded row without rejoining to the workflow
   * snapshot. Absent when the step had no description configured.
   */
  description?: string;
  status: 'completed' | 'failed' | 'skipped' | 'awaiting_approval' | 'rejected';
  output: unknown;
  error?: string;
  /**
   * Set by the engine when a skipped step's config carries
   * `expectedSkip: true`. Lets the trace viewer style routine optional
   * skips (missing API key, missing allowlist host) differently from
   * unexpected failures that happened to land on a `skip` strategy.
   */
  expectedSkip?: boolean;
  tokensUsed: number;
  costUsd: number;
  startedAt: string;
  completedAt?: string;
  durationMs: number;
  /**
   * Snapshot of the step's resolved config at execution time. Mirrors
   * `step.config` (post-validation) so the trace viewer can show what the
   * step received without joining back through the workflow definition.
   */
  input?: unknown;
  /**
   * Resolved model id for the step's LLM work, if any. For multi-turn
   * executors (`agent_call`, `orchestrator`) this is the model used for the
   * final turn. Absent for non-LLM steps.
   */
  model?: string;
  /** Resolved provider slug. Same shape rules as `model`. */
  provider?: string;
  /** Sum of input tokens across every LLM turn the step issued. */
  inputTokens?: number;
  /** Sum of output tokens across every LLM turn the step issued. */
  outputTokens?: number;
  /**
   * Wall-clock spent inside LLM calls. The difference `durationMs - llmDurationMs`
   * approximates engine + tool I/O overhead. Absent for non-LLM steps.
   */
  llmDurationMs?: number;
  /**
   * Request envelope from the final LLM turn this step issued. Rolled up
   * from `stepTelemetry[]` by `rollupTelemetry()`. Surfaces what we sent
   * to the provider (max-tokens cap, temperature, response shape, tool
   * count) so a `400 Unsupported parameter` is self-diagnosing in the
   * trace viewer instead of forcing an engine-log dive.
   *
   * Optional and last-turn-only — for parity with `model`/`provider`
   * which also reflect the final turn on multi-turn executors.
   */
  requestParams?: LlmRequestParamsSnapshot;
  /**
   * Bounded-retry events fired from this step. Each entry corresponds to one
   * `step_retry` event the engine yielded after the executor returned. When
   * `exhausted` is true the retry budget was spent and `targetStepId` points
   * at the sibling fallback edge instead of the retry target.
   */
  retries?: Array<{
    attempt: number;
    maxRetries: number;
    reason: string;
    targetStepId: string;
    exhausted?: boolean;
  }>;
  /**
   * Per-turn checkpoints for multi-turn step types. Absent for single-shot
   * steps. Populated from the engine's in-memory accumulator on step
   * termination, so a completed multi-turn step's full turn history is
   * preserved in the trace for the admin viewer.
   */
  turns?: TurnEntry[];
  /**
   * Source attribution lifted from `output.sources` by the engine. See
   * `lib/orchestration/provenance/types.ts` for the contract. Absent when
   * the step's output didn't carry a valid `sources` array. The trace
   * viewer and structured approval UI render this as pills with hover
   * detail; it is the workflow-step analogue of chat citations.
   */
  provenance?: ProvenanceItem[];
  /**
   * What the LLM privacy layer found in this step's provider calls (§127),
   * including calls a capability made. Counts only. Absent when the layer
   * scanned no call.
   */
  privacy?: PrivacySummary;
  /**
   * View-time enrichment for `agent_call` steps. The API loader resolves
   * the step's `config.agentSlug` against the current AiAgent registry
   * (one batched lookup per execution-detail load) and attaches the
   * resolved id + display name so the trace viewer can render an
   * "Agent · {name}" chip with a link to `/admin/orchestration/agents/{id}`.
   * Absent for non-agent_call steps and for agent_call steps whose
   * slug no longer matches an active agent (renamed / archived).
   */
  agent?: {
    id: string;
    slug: string;
    name: string;
  };
}

/**
 * One decided human-approval step, flattened for the admin history view.
 * Derived from the `human_approval` trace entries on a workflow execution
 * after they've transitioned out of `awaiting_approval`. Multiple rows can
 * come from a single execution if its workflow has more than one approval
 * gate.
 */
export interface ApprovalHistoryEntry {
  /** Synthetic id: `<executionId>:<stepId>`. Stable across pagination. */
  id: string;
  executionId: string;
  workflowId: string;
  workflowName: string;
  stepId: string;
  stepLabel: string;
  decision: 'approved' | 'rejected';
  /** Coarse-grained channel the decision came in through. */
  medium: 'admin' | 'token-external' | 'token-chat' | 'token-embed' | 'unknown';
  /** Resolved when `medium === 'admin'` and the user still exists. */
  approverUserId: string | null;
  approverName: string | null;
  /** Raw `actor` value from the trace entry's output (debugging surface). */
  actorLabel: string | null;
  /** Optional admin notes (approve) or required reason (reject). */
  notes: string | null;
  reason: string | null;
  /** When the engine paused execution and asked for a decision. */
  askedAt: string;
  /** When the decision was recorded. */
  decidedAt: string;
  /** `decidedAt - askedAt`, in milliseconds. */
  waitDurationMs: number;
}

/**
 * One LLM turn's telemetry, accumulated on `ExecutionContext.stepTelemetry`
 * during step execution. The engine drains the array after the executor
 * returns and rolls it into the step's trace entry.
 *
 * Each call site (`runLlmCall`, `agent_call`'s `runSingleTurn`) appends one
 * entry per `provider.chat()` invocation.
 */
export interface LlmTelemetryEntry {
  /** Model id used for this turn (resolved). */
  model: string;
  /** Provider slug used for this turn (resolved, may be a fallback). */
  provider: string;
  /** Input tokens reported by the provider for this turn. */
  inputTokens: number;
  /** Output tokens reported by the provider for this turn. */
  outputTokens: number;
  /** Wall-clock time spent inside `provider.chat()` for this turn, in ms. */
  durationMs: number;
  /**
   * Optional origin tag for steps whose telemetry mixes calls of
   * different intent (today: only `orchestrator`, which makes its own
   * planner LLM calls AND invokes sub-agents that push their own
   * telemetry to the SAME `ctx.stepTelemetry`).
   *
   * When tagged, `rollupTelemetry()` uses the last `'planner'` entry
   * for the trace's headline `model` / `provider` / `requestParams`,
   * but continues to sum token counts and durations across BOTH
   * planner and delegation entries (the trace row's totals must still
   * reflect the full work the step did).
   *
   * When absent (every other step type), entries are treated equally
   * and the LAST entry wins for the headline — the existing behaviour
   * before this tag was introduced.
   */
  source?: 'planner' | 'delegation';
  /**
   * Snapshot of the request envelope sent to the provider for this turn.
   * Lets the execution detail view show exactly what was sent when a
   * provider rejects a parameter (`400 Unsupported parameter: …`). The
   * provider class may rewrite field names on the wire (e.g.
   * `max_tokens` → `max_completion_tokens` for OpenAI reasoning models);
   * the snapshot records the platform-neutral values we passed at the
   * `LlmOptions` boundary, not the wire-level shape.
   */
  requestParams?: LlmRequestParamsSnapshot;
}

/**
 * Caller-supplied request parameters captured on an `LlmTelemetryEntry`
 * and rolled up onto the trace entry. All fields are optional — only
 * fields with a meaningful value are persisted (undefined fields signal
 * "caller didn't specify, provider default applied").
 */
export interface LlmRequestParamsSnapshot {
  /** Token cap passed in `LlmOptions.maxTokens`. */
  maxTokens?: number;
  /** Temperature passed in `LlmOptions.temperature`. */
  temperature?: number;
  /**
   * Shape of `response_format` when set. The full schema body, when
   * applicable, lives in `ExecutionTraceEntry.input` (the step config
   * snapshot) — we don't duplicate it here.
   */
  responseFormat?: 'json_object' | 'json_schema';
  /** Count of tool definitions sent. Absent / 0 for non-tool calls. */
  toolCount?: number;
  /**
   * Reasoning-effort bucket the caller selected, if any. Only meaningful
   * on models that accept it — the provider class drops the field
   * silently for non-reasoning models, but the snapshot still records
   * the caller intent so a misconfiguration (caller set 'high' on a
   * model that ignores it) is visible in the trace.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * The further model parameters the caller set (`modelParamOptions`), in
   * the same spirit: a provider drops one its model can't take, and this
   * keeps what was asked for.
   */
  stopSequences?: string[];
  topP?: number;
  verbosity?: Verbosity;
  parallelToolCalls?: boolean;
  serviceTier?: ServiceTier;
  /** The tools the provider was asked to run itself (Anthropic web search). */
  providerTools?: ProviderTools;
}

/**
 * Per-step executor return value. Executors are pure functions w.r.t.
 * context — they return a `StepResult` and the engine merges it back
 * into the live `ExecutionContext`.
 */
export interface StepResult {
  /** Structured step output — written to `ctx.stepOutputs[stepId]`. */
  output: unknown;
  /** Token count consumed by this step (0 for non-LLM steps). */
  tokensUsed: number;
  /** Cost incurred by this step in USD (0 for non-LLM steps). */
  costUsd: number;
  /**
   * Explicit next step ids — overrides the step's declared `nextSteps`.
   * Used by `route` (branch selection) and `parallel` (fan-out control).
   * If omitted, the engine follows `step.nextSteps` as written.
   */
  nextStepIds?: string[];
  /**
   * If true, terminates the workflow with `workflow_completed` immediately
   * after this step. Used by the final step of a chain to signal completion.
   */
  terminal?: boolean;
  /**
   * If true, the step was skipped due to the `skip` error strategy.
   * The engine records a `'skipped'` trace entry instead of `'completed'`.
   */
  skipped?: boolean;
  /**
   * When `skipped` is true, carries the sanitised error message so the
   * parallel batch handler can emit a `step_failed` SSE event.
   */
  skipError?: string;
  /**
   * Mirrors `step.config.expectedSkip`. When true, the workflow author
   * explicitly marked this skip as routine (e.g. an optional enrichment
   * step whose dependency is missing); the engine carries it onto the
   * trace entry so the viewer can tone the row down.
   */
  expectedSkip?: boolean;
  /**
   * If set, terminates the workflow with status `FAILED` after this
   * step's trace entry is written. The string becomes the
   * `errorMessage` on the execution row and the `reason` on the
   * `workflow_failed` event.
   *
   * Use this for steps that author a structured "this is a failure
   * branch" — e.g. a `send_notification` configured with
   * `terminalStatus: 'failed'` that mails an admin AND wants the
   * workflow's final status to reflect the underlying problem. Without
   * this, a terminal `send_notification` on a fail-branch leaves the
   * execution marked COMPLETED, which misrepresents what happened.
   *
   * Mutually exclusive with `terminal` — if both are set, `failWorkflow`
   * wins (failure-termination is the more specific signal).
   */
  failWorkflow?: string;
  /**
   * Generic mechanism for an executor to request that specific columns
   * on the backing `AiWorkflowExecution` row be updated alongside the
   * normal trace / token / cost write. The engine merges the patch into
   * the data block of the next `checkpoint()` and `finalize()` Prisma
   * update so writes stay lease-guarded.
   *
   * The supervisor step is the first user — it populates
   * `{ supervisorVerdict, supervisorScore, supervisorReport,
   *    supervisorReviewedAt }` so the verdict is queryable without
   * parsing the trace.
   *
   * Allowed keys must correspond to columns the engine knows about; the
   * engine filters unknown keys defensively before writing.
   */
  contextPatch?: Record<string, unknown>;
}

/** Minimal summary of a workflow execution row, for list views. */
export interface WorkflowExecutionSummary {
  id: string;
  workflowId: string;
  status: WorkflowStatus;
  totalTokensUsed: number;
  totalCostUsd: number;
  startedAt: Date;
  completedAt: Date | null;
  currentStep: string | null;
}

/** Shape returned by the executions list API and consumed by the table component. */
export interface ExecutionListItem {
  id: string;
  workflowId: string;
  status: string;
  totalTokensUsed: number;
  totalCostUsd: number;
  startedAt: string | null;
  createdAt: string;
  completedAt: string | null;
  workflow: { id: string; name: string };
  /**
   * Milliseconds the execution has spent in its current step (oldest
   * branch wins for parallel fan-out). Computed server-side from the
   * `AiWorkflowRunningStep` side table at list time. `null` for any
   * execution that is not currently running, has no recorded running
   * step row, or has reached a terminal state. The admin executions
   * list highlights the row when this exceeds the configured stuck
   * threshold in minutes.
   */
  timeInCurrentStepMs: number | null;
}

// ============================================================================
// Supervisor — neutral post-hoc audit of a workflow execution
// ============================================================================

export type SupervisorVerdict = 'pass' | 'concerns' | 'fail' | 'inconclusive';
export type SupervisorSeverity = 'low' | 'medium' | 'high';
export type SupervisorConfidence = 'low' | 'medium' | 'high';

export interface SupervisorCitation {
  /** Step id the supervisor is grounding this claim against. */
  evidenceStepId: string;
  /** Verbatim quote from that step's output. Validated against `ctx.stepOutputs`. */
  evidenceQuote: string;
}

export interface SupervisorStrength {
  claim: string;
  evidenceStepId: string;
  evidenceQuote: string;
}

export interface SupervisorWeakness {
  severity: SupervisorSeverity;
  claim: string;
  /** Null only when the supervisor declares "no specific step at fault, but…". */
  evidenceStepId: string | null;
  evidenceQuote: string | null;
  recommendation: string;
}

export interface SupervisorAnomaly {
  stepId: string;
  observation: string;
}

export interface SupervisorPreviousVerdict {
  verdict: SupervisorVerdict;
  score: number | null;
  reviewedAt: string;
  triggeredBy: 'in_workflow' | 'retroactive';
}

/**
 * The structured output a supervisor step returns. Stored on the
 * execution row (Phase 3) and emitted via `StepResult.output`.
 *
 * `parseFailure` is only populated when the verdict is `'inconclusive'` —
 * i.e. the LLM returned malformed JSON twice and the executor wrote the
 * raw response here so it isn't lost.
 */
export interface SupervisorReport {
  verdict: SupervisorVerdict;
  score: number;
  summary: string;
  strengths: SupervisorStrength[];
  weaknesses: SupervisorWeakness[];
  anomalies: SupervisorAnomaly[];
  unverifiedAreas: string[];
  confidence: SupervisorConfidence;
  /** Citations the post-hoc validator stripped. Preserved for debugging. */
  invalidCitations?: Array<{
    location: 'strength' | 'weakness';
    index: number;
    reason: 'unknown_step_id' | 'quote_not_found';
    evidenceStepId: string;
    evidenceQuote: string;
  }>;
  /** Audit trail for retroactive re-reviews (Phase 4). */
  previousVerdicts?: SupervisorPreviousVerdict[];
  /** Identity of the trigger. Set by the executor / retroactive endpoint. */
  triggeredBy?: 'in_workflow' | 'retroactive';
  /** Raw response captured when JSON parsing failed twice (verdict === 'inconclusive'). */
  parseFailure?: { rawResponse: string; reason: string };
}

// ============================================================================
// Streaming Chat Events
// ============================================================================

/**
 * Platform-agnostic chat event type.
 *
 * Returned by the streaming chat handler as AsyncIterable<ChatEvent>.
 * The API layer converts these to SSE frames.
 */
export type ChatEvent =
  // `messageId` is the persisted user message. Absent on an agent-opened turn
  // (#474), which persists no user row by design. The shared validator
  // (`chat-events.ts`) already had this optional; the TS type was stricter
  // than the wire contract. No bundled consumer reads it off `start`.
  | { type: 'start'; conversationId: string; messageId?: string }
  | { type: 'content'; delta: string }
  | {
      // Admin-only: the model's reasoning text as it streams (Claude's
      // summarized thinking, or an OpenAI-compatible provider's reasoning
      // deltas). Emitted only when the request sets `includeTrace: true`,
      // so consumer and embed streams never carry it. Cleared by
      // `content_reset` along with the content. The persisted copy is
      // `MessageMetadata.reasoningSummary`.
      type: 'reasoning';
      delta: string;
    }
  | { type: 'status'; message: string }
  | {
      type: 'capability_result';
      capabilitySlug: string;
      result: unknown;
      /**
       * Admin-only diagnostic payload — populated when the chat request
       * sets `includeTrace: true`. Carries the validated arguments, the
       * dispatch latency, success state and any error code so internal
       * surfaces (learning lab, agent test tab, evaluation runner) can
       * render an inline `<MessageTrace>` strip under the assistant turn.
       * Omitted for consumer surfaces so tool arguments never leak.
       */
      trace?: ToolCallTrace;
    }
  | {
      type: 'capability_results';
      results: Array<{ capabilitySlug: string; result: unknown; trace?: ToolCallTrace }>;
    }
  | { type: 'warning'; code: string; message: string }
  | { type: 'content_reset'; reason: string }
  | { type: 'citations'; citations: Citation[] }
  | { type: 'approval_required'; pendingApproval: PendingApproval }
  | {
      type: 'done';
      tokenUsage: TokenUsage;
      costUsd: number;
      provider?: string;
      model?: string;
      /**
       * Why the provider stopped generating, for the FINAL turn of the
       * tool loop. `'length'` means the response was cut off at the token
       * cap — the text is a fragment, not a complete answer.
       *
       * Added because a consumer that parses the assistant text has no
       * other way to tell "the model produced the wrong shape" from "the
       * model was interrupted mid-shape", and reports the second as the
       * first. The evaluation judge did exactly that: it recorded
       * `score: null, reasoning: "not valid JSON"` — a wrong verdict, in a
       * row an operator reads — for a judge that had simply run out of
       * tokens (#594).
       *
       * Optional and additive: absent when the provider reports nothing,
       * and no existing consumer has to read it.
       */
      finishReason?: LlmFinishReason;
      /**
       * Admin-only: per-component estimate of input-token usage so the
       * UI can show why a small user message can still cost hundreds
       * of tokens (system prompt, tool schemas, history, etc.).
       *
       * Only present when the request opted in via `includeTrace: true`.
       * The total is an *estimate* via the model's tokeniser; it should
       * be close to but not identical to `tokenUsage.inputTokens`.
       */
      inputBreakdown?: InputBreakdown;
      /**
       * Additional models invoked during this turn beyond the main chat
       * LLM — embeddings fired by `search_knowledge_base`, the rolling
       * conversation summariser, etc. Aggregated server-side so the
       * cost summary can mention them without per-call plumbing on the
       * client. Empty / absent when no side-effect models ran.
       */
      sideEffectModels?: SideEffectModelUsage[];
    }
  // `reference` only when the turn crashed: the code the crash was logged under.
  | { type: 'error'; code: string; message: string; reference?: string }
  | {
      // Fires when the per-turn cost cap is breached mid-loop. The
      // streaming handler aborts the in-flight LLM stream, skips any
      // pending tool dispatches, persists the partial assistant
      // message with `metadata.endedReason = 'budget_exceeded'`, and
      // dispatches the `chat.budget_exceeded_per_turn` webhook before
      // emitting this terminal event.
      //
      // `usedUsd` is the running per-turn cost AT THE MOMENT the cap
      // was first observed crossed (≥ `limitUsd`). Discrete event so
      // consumer UIs can render a specific "your request was capped"
      // affordance instead of guessing from a generic `error` code.
      type: 'budget_exceeded_per_turn';
      code: 'budget_exceeded_per_turn';
      message: string;
      usedUsd: number;
      limitUsd: number;
    };

/**
 * A model invocation that happened during a chat turn but isn't the
 * main LLM completion. Surfaces in the admin cost-summary strip so
 * operators can see *all* the model spend for a turn — currently
 * `embedding` (per `search_knowledge_base` query and per persisted
 * message) and `summarizer` (when the rolling history-summary path
 * fires) populate this list. `costUsd` may be `0` for local providers
 * (Ollama, etc.) or when the model is missing from the registry.
 */
export interface SideEffectModelUsage {
  kind: 'embedding' | 'summarizer';
  model: string;
  provider?: string;
  /** Number of distinct calls aggregated into this entry (defaults to 1). */
  callCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

/**
 * One slice of input-token usage attributed to a specific source
 * (system prompt, tool definitions, history, user message, …).
 *
 * `content` is the exact text that was tokenised. It may be omitted for
 * categories where the raw text is too large to ship or already
 * available elsewhere (e.g. the conversation history — visible in the
 * chat bubbles already).
 */
export interface InputBreakdownPart {
  tokens: number;
  chars: number;
  content?: string;
}

/**
 * Per-component breakdown of the input prompt sent to the LLM for one
 * turn. All sections are optional except `systemPrompt` and
 * `userMessage` — those two always exist. Values are estimates from
 * the model's tokeniser and should be treated as approximate.
 */
export interface InputBreakdown {
  systemPrompt: InputBreakdownPart;
  contextBlock?: InputBreakdownPart;
  userMemories?: InputBreakdownPart & { count: number };
  conversationSummary?: InputBreakdownPart;
  /**
   * Conversation history (prior user/assistant/tool turns). Content
   * omitted because it's already visible in the chat thread above.
   */
  conversationHistory?: InputBreakdownPart & {
    messageCount: number;
    droppedCount: number;
  };
  /** Tool / capability definitions serialised as JSON schemas. */
  toolDefinitions?: InputBreakdownPart & { count: number; names: string[] };
  /** Estimated tokens consumed by binary attachments (images, PDFs). */
  attachments?: { tokens: number; count: number };
  userMessage: InputBreakdownPart;
  /**
   * Per-message scaffolding the provider adds around our content: role
   * markers, message delimiters, the tool envelope, assistant priming,
   * and any tokeniser drift the local estimate doesn't capture.
   *
   * Computed as `usage.inputTokens − sum(other sections)` on the
   * `done` event so the breakdown total always equals the model's
   * reported input-token count exactly. Omitted when the LLM call
   * failed before usage was reported (then `totalEstimated` falls back
   * to the local-estimator sum).
   */
  framingOverhead?: InputBreakdownPart;
  /**
   * Total input tokens for the turn. After reconciliation against the
   * model's reported `usage.inputTokens`, this equals the model's count
   * exactly; before reconciliation it's the local-estimator sum.
   */
  totalEstimated: number;
}

/**
 * Inline diagnostic captured per capability dispatch for admin chat
 * surfaces. Mirrors what the dispatcher already records internally
 * (args, latency, success) plus the resolved USD cost figure when the
 * underlying `logCost` calculation is reusable.
 *
 * Persisted on the assistant message as `MessageMetadata.toolCalls` so
 * the post-hoc conversation trace viewer can render the same component
 * without recomputing from tool-role messages.
 */
export interface ToolCallTrace {
  /** Capability slug, e.g. `search_knowledge_base`. */
  slug: string;
  /** Validated arguments the LLM passed to the capability. */
  arguments: unknown;
  /** Wall-clock dispatch duration. */
  latencyMs: number;
  /** USD cost attributed to this call when known; omitted otherwise. */
  costUsd?: number;
  success: boolean;
  errorCode?: string;
  /**
   * Truncated stringified result for inline preview — kept compact so
   * persisted JSON metadata stays well under Prisma's column budget.
   */
  resultPreview?: string;
  /**
   * If the capability invoked a secondary model (e.g. the embedding
   * model for `search_knowledge_base`), describe that call here so the
   * chat handler can roll it up into the turn's
   * {@link SideEffectModelUsage} aggregate. Stored per-call here so
   * the post-hoc trace viewer can attribute it to the originating tool;
   * the aggregated total goes on the assistant message metadata
   * separately.
   */
  sideEffectModel?: SideEffectModelUsage;
}

/**
 * Carried on `approval_required` ChatEvent and persisted on
 * `MessageMetadata.pendingApproval` so chat reloads recover the card.
 *
 * Tokens are HMAC strings (see `lib/orchestration/approval-tokens.ts`).
 * The chat surface — admin or embed widget — builds the final URL at
 * POST time, pointing at its channel-specific sub-route
 * (`…/approve/chat`, `…/approve/embed`). Keeping tokens here rather
 * than full URLs makes the persisted shape channel-agnostic across
 * future surfaces (MCP, CLI).
 */
export interface PendingApproval {
  executionId: string;
  stepId: string;
  prompt: string;
  /** ISO 8601 token expiry. */
  expiresAt: string;
  approveToken: string;
  rejectToken: string;
}

/** Token usage breakdown */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

// ============================================================================
// System Instructions History
// ============================================================================

/** Entry in AiAgent.systemInstructionsHistory */
export interface SystemInstructionsHistoryEntry {
  instructions: string;
  changedAt: string;
  changedBy: string;
}

// ============================================================================
// Message Metadata
// ============================================================================

/**
 * What the LLM privacy layer found across the provider calls of one chat
 * turn or one workflow step (§127). Counts by entity type and adapter ids
 * only: never a value, never request text. Absent when the layer scanned no
 * call (mode `off`, or only local providers).
 *
 * @see .context/privacy/llm-privacy-layer.md
 */
export interface PrivacySummary {
  /** The strictest mode any scanned call ran under. */
  mode: PrivacyMode;
  /** Chat calls scanned. */
  calls: number;
  /** Detections in chat calls, by entity type. */
  counts: Record<string, number>;
  /** Embedding calls scanned. Counted, never altered. */
  embeddingCalls: number;
  /** Detections in embedding inputs, by entity type. */
  embeddingCounts: Record<string, number>;
  /**
   * A detector or classifier failed on a call and the call went ahead without
   * it, or an outside classifier was skipped as not approved for the org.
   */
  degraded?: true;
  /** Ids of the adapters that failed. */
  failedAdapters?: string[];
  /**
   * Ids of outside sensitivity classifiers skipped because the call's org has
   * not approved them (§128 t-1255). Not failures: another classifier looked.
   */
  notApprovedAdapters?: string[];
  /** Why the stage refused calls, when it did (`PrivacyRefusalReason` values). Nothing was sent on those. */
  refused?: string[];
  /** Placeholders a reply wrote that no call issued, left visible as written. */
  unresolved?: number;
  /**
   * Attachments sent as they were uploaded although nothing could read them
   * (§129): under `detect`, which changes nothing sent, so nothing in them
   * was counted. Absent when none.
   */
  unreadableAttachments?: number;
  /**
   * Attachments sent as they were uploaded, unchecked, under a mode that
   * protects (`pseudonymise`, `redact`), because nothing could read them and
   * the agent's "Send attachments that cannot be checked" switch is on
   * (§129 t-1259): each file's name and media type, in upload order. Nothing
   * in them was masked or counted. Absent when none.
   */
  uncheckedAttachments?: { name: string; mediaType: string }[];
  /**
   * Confidential content found in what the calls sent, by group: category
   * names only, each list sorted (§130). Absent when none was found.
   */
  sensitivity?: Partial<Record<SensitivityGroup, string[]>>;
  /**
   * What the confidential-content policy did with the calls that held each
   * group's content (§130): every decision any of them got, in
   * {@link CONFIDENTIAL_DECISIONS} order, so a turn whose chat call was sent
   * and whose knowledge-search embedding was refused reads both. Absent for a
   * group nothing was found of.
   */
  confidential?: Partial<Record<SensitivityGroup, ConfidentialDecision[]>>;
}

/**
 * What a confidential-content policy did with a call holding a group's
 * content (§130), least to most strict: sent (`allowed`), sent and the user
 * told once (`warned`), or not sent (`refused`).
 */
export const CONFIDENTIAL_DECISIONS = ['allowed', 'warned', 'refused'] as const;

export type ConfidentialDecision = (typeof CONFIDENTIAL_DECISIONS)[number];

/**
 * Diagnostic metadata stored in `AiMessage.metadata`.
 *
 * Shape varies by message role:
 * - `assistant` messages carry `tokenUsage`, `latencyMs`, `costUsd`
 * - `tool` messages carry `toolCall` (singular) and `result`
 * - error-marker messages carry `error` + `errorCode`
 *
 * **Provenance lives elsewhere.** Citations, capability-call traces, the
 * model that produced the message, the agent/workflow versions in effect
 * at message time — these moved to first-class columns on `AiMessage`
 * (`modelId`, `agentVersionId`, `workflowVersionId`, …) and a typed
 * {@link MessageProvenance} bundle in `AiMessage.provenance`. Anything
 * that grounds or attributes the message belongs there, not here.
 *
 * All fields are optional and JSON-serializable so the object can be
 * written directly to a Prisma `Json` column without runtime conversion.
 */
export interface MessageMetadata {
  // Present on assistant messages
  tokenUsage?: TokenUsage;
  latencyMs?: number;
  costUsd?: number;
  /**
   * Set on the synthetic assistant message persisted when a workflow
   * triggered via the `run_workflow` capability paused on a
   * `human_approval` step. Drives the in-chat approval card and lets a
   * reload recover the pending state. Cleared by the chat surface once
   * the underlying execution row reaches a terminal state.
   */
  pendingApproval?: PendingApproval;
  /**
   * Additional model invocations during the turn beyond the main LLM
   * (embeddings, the rolling summariser). Mirrors the `done` event's
   * `sideEffectModels` field so the cost-summary strip can render the
   * full picture even on reloads / when replayed from history.
   */
  sideEffectModels?: SideEffectModelUsage[];
  /**
   * The model's readable reasoning for this turn, concatenated as it streamed
   * (Claude's summarized thinking, or an OpenAI-compatible provider's
   * reasoning deltas). Always persisted when the provider sent any, so the
   * admin trace viewer can show it; it streams live only on `includeTrace`.
   * Display only — the replayable thinking blocks are not stored here.
   */
  reasoningSummary?: string;
  /**
   * What the LLM privacy layer found in the turn's provider calls (§127).
   * Set on the terminal assistant message; counts only.
   */
  privacy?: PrivacySummary;
  // Present on tool messages
  toolCall?: { id: string; name: string; arguments: unknown };
  result?: unknown;
  /**
   * Tool calls the assistant requested on this turn. Persisted on every
   * assistant message that emitted any `tool_calls`, including turns
   * where the assistant returned no text (common for reasoning models).
   * The next turn's message-builder rehydrates this onto the `LlmMessage`
   * `toolCalls` field so the subsequent `tool` role rows have the
   * required preceding `tool_calls` reference — OpenAI rejects orphaned
   * tool messages with a 400.
   */
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  // Present on error-marker messages (persisted when streaming fails completely)
  error?: boolean;
  errorCode?: string;
  /**
   * Set on every row a chat turn persisted when the privacy layer refused the
   * turn under `block` (§127 t-1014): its user message, and any assistant
   * tool-call and tool-result rows from earlier iterations of the tool loop.
   * The rows stay in the transcript and the audit trail; every reader that
   * resends a conversation to a provider leaves them out
   * (`isLeftOutOfHistory`), so the next turn does not carry the details the
   * policy refused, and the conversation can go on.
   */
  excludedFromHistory?: 'privacy_blocked' | 'privacy_confidential';
  /**
   * Set on the assistant message persisted when the streaming chat
   * handler aborts a turn before the LLM signalled completion. The
   * conversation row still reflects what was streamed; this marker
   * lets a reload distinguish "model finished" from "we cut it off."
   *
   *   `'budget_exceeded'` — per-turn cost cap breached (improvement #39)
   *   `'tool_loop_cap'`   — `MAX_TOOL_ITERATIONS` reached without convergence
   */
  endedReason?: 'budget_exceeded' | 'tool_loop_cap';
  /**
   * Companion to `endedReason: 'budget_exceeded'` — the running per-turn
   * total at the moment the cap was observed crossed, and the cap that
   * was breached. Surfaced in the admin trace viewer; consumer surfaces
   * may show only the configurable user-facing copy.
   */
  budgetExceededDetail?: { usedUsd: number; limitUsd: number };
  /**
   * Fork-owned metadata, supplied by the caller via
   * `ChatRequest.messageMetadata` and stored verbatim (#475).
   *
   * Namespaced under a single `app` key so it can never collide with a platform
   * field above — including one a future release adds. The platform never reads
   * or interprets its contents.
   *
   * The use case this exists for: recording *why* a turn happened when the
   * reason is the app's, not the user's — a scheduled check-in, a replay, an
   * agent-initiated follow-up, or a server-composed opening turn (#474).
   * Without it the only options were to encode a sentinel string in the message
   * text and keep a list of every version ever shipped, or to `UPDATE` a
   * core-owned table after the fact.
   */
  app?: Record<string, unknown>;
}

// ============================================================================
// Message Provenance
// ============================================================================

/**
 * Per-message audit substrate, stored in `AiMessage.provenance` (JSONB).
 *
 * Mirrors the supervisor-on-execution pattern (5 scalars + 1 JSON bundle
 * on `AiWorkflowExecution`): the scalar columns on `AiMessage`
 * (`agentVersionId`, `workflowExecutionId`, `workflowVersionId`,
 * `modelId`, `providerSlug`) are the indexed pins; this bundle holds the
 * richer evidence tree.
 *
 * Three trails converge here:
 *
 * 1. **citations** — KB chunks the LLM cited via `[N]` markers, captured
 *    by the streaming chat handler. Each citation pins
 *    `documentVersion` + `contentHash` *at message-creation time* so a
 *    later re-ingestion of the same document does not silently change
 *    what an auditor sees.
 * 2. **workflowSources** — `output.sources` items emitted by the
 *    terminal step of any workflow that fired this message (via the
 *    `run_workflow` capability). Snapshotted at result-handling time so
 *    the message row is self-describing for audit without joining back
 *    to the execution trace.
 * 3. **capabilityCalls** — every capability dispatch that ran during the
 *    turn that produced the message. Always populated for assistant
 *    messages that used tools (no `includeTrace` gate — audit substrate
 *    is not an admin debug toggle).
 *
 * Returned alongside scalar pins by
 * `GET /api/v1/admin/orchestration/conversations/{id}/provenance`,
 * rendered as deterministic Markdown by `renderConversationMarkdown`.
 */
export interface MessageProvenance {
  /**
   * KB chunks cited by the LLM in this message. Markers align with
   * `[N]` references in the message `content`. Empty or absent for
   * non-RAG turns.
   */
  citations?: Citation[];
  /**
   * Snapshot of the terminal workflow step's `output.sources` for
   * messages produced by `run_workflow`. Absent when the message did
   * not originate from a workflow capability call.
   */
  workflowSources?: ProvenanceItem[];
  /**
   * Capability calls dispatched during the turn that produced this
   * message. Each entry includes args, latency, success/error, and an
   * optional truncated result preview. Always populated for assistant
   * messages that fired at least one capability.
   */
  capabilityCalls?: ToolCallTrace[];
}

/**
 * A source attribution surfaced by an agent response.
 *
 * Citations map a numeric marker (e.g. `[1]`, `[2]`) the LLM emits in
 * its content to the underlying knowledge-base chunk it was drawn from.
 * The streaming chat handler accumulates them across the tool loop,
 * exposes the marker to the LLM via a `marker` field on each tool
 * result item (so the model can reference them in prose), persists the
 * envelope onto the assistant message metadata, and emits a `citations`
 * event before `done` so clients can render a sources panel.
 */
export interface Citation {
  /** Monotonic marker assigned by the chat handler (1-indexed). */
  marker: number;
  chunkId: string;
  documentId: string;
  documentName: string | null;
  /**
   * Hash of the document's content at the moment this citation was
   * produced. Snapshotted from `AiKnowledgeDocument.fileHash` (the
   * SHA-256 the ingestion pipeline stores for dedup). Lets an auditor
   * detect a silent re-ingestion of the same `documentId`: if today's
   * hash differs from this one, the chunk the LLM saw is no longer
   * available verbatim. Null on legacy citations created before the
   * snapshot landed.
   */
  contentHash: string | null;
  /**
   * Monotonic version of the document at citation time. Distinct from
   * `contentHash` for the human-readable "v3" surface; the hash is the
   * cryptographic identity. Item 31 (KB freshness scanner) increments
   * this on re-ingestion; until that ships, the column may stay null
   * and the hash carries the audit signal alone.
   */
  documentVersion: number | null;
  /** Section heading, or "Page N" for PDF-derived chunks. */
  section: string | null;
  patternNumber: number | null;
  patternName: string | null;
  /** Truncated excerpt of the source chunk for verification UI. */
  excerpt: string;
  /** Combined ranking score, normalised to [0, 1]. */
  similarity: number;
  /** Hybrid mode only: (1 − cosine_distance) component before weighting. */
  vectorScore?: number;
  /** Hybrid mode only: ts_rank_cd BM25-flavoured component before weighting. */
  keywordScore?: number;
  /** Hybrid mode only: blended `vectorWeight × vectorScore + bm25Weight × keywordScore`. */
  finalScore?: number;
}

// ============================================================================
// API Input/Output Types
// ============================================================================

/** Budget snapshot for an agent's month-to-date spend (list-view summary). */
export interface BudgetSummary {
  withinBudget: boolean;
  spent: number;
  limit: number | null;
  remaining: number | null;
  globalCapExceeded?: boolean;
  /** Set when the agent's org has reached its own monthly cap (§110 t-788). */
  orgCapExceeded?: boolean;
}

/** Enriched agent row returned by the list endpoint. */
export type AiAgentListItem = AiAgent & {
  _count: { capabilities: number; conversations: number };
  _budget: BudgetSummary | null;
  /**
   * Providers the agent names that its org is no longer approved for — its
   * calls are refused until a platform admin grants them (§120 t-745). `[]`
   * when none; `null` when unknown: no org in scope, or the org's provider policy could not be read.
   */
  _unapprovedProviders: string[] | null;
  creator?: { name: string | null };
  profile: { id: string; name: string; slug: string; isSystem: boolean } | null;
};

/** Enriched workflow row returned by the list endpoint. */
export type AiWorkflowListItem = AiWorkflow & {
  _count: { executions: number };
};

/**
 * `AiWorkflow` plus the joined published version, returned by the single-
 * workflow endpoints. The builder reads the snapshot from `publishedVersion`
 * (or `draftDefinition` when present) — the legacy `workflowDefinition`
 * column has been removed.
 *
 * `definitionVersion` is the version of what the builder edits, sent back as
 * `If-Match` when it saves, publishes or discards (§122 t-900).
 */
export type AiWorkflowWithVersion = AiWorkflow & {
  publishedVersion: AiWorkflowVersion | null;
  definitionVersion: string;
};

/** Minimal agent projection nested in capability list items. */
export interface CapabilityAgentRef {
  id: string;
  name: string;
  slug: string;
  isActive: boolean;
}

/** Enriched capability row returned by the list endpoint. */
export type AiCapabilityListItem = AiCapability & {
  /** The caller's org's agents with it attached (every agent at `single`). */
  _agents: CapabilityAgentRef[];
  /** Agents in other orgs with it attached, active or not: counted, never named (§107 t-752). */
  _otherOrgAgentCount: number;
};

/** Enriched knowledge-tag row returned by the list endpoint. */
export interface KnowledgeTagListItem {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
  documentCount: number;
  agentCount: number;
}

/** Agent with its capabilities loaded */
export type AgentWithCapabilities = AiAgent & {
  capabilities: Array<{
    capability: AiCapability;
    isEnabled: boolean;
    customConfig: unknown;
    customRateLimit: number | null;
  }>;
};

/** Conversation with messages loaded */
export type ConversationWithMessages = AiConversation & {
  messages: AiMessage[];
  agent: Pick<AiAgent, 'id' | 'name' | 'slug'>;
};

/** Workflow with execution history */
export type WorkflowWithExecutions = AiWorkflow & {
  executions: AiWorkflowExecution[];
};

/** Knowledge document with chunk count */
export type DocumentWithChunks = AiKnowledgeDocument & {
  chunks: AiKnowledgeChunk[];
};

/**
 * Lightweight tag reference returned inline on each document by the admin
 * documents list endpoint. The full KnowledgeTag row carries description and
 * timestamps; the table only needs id/slug/name to render chips.
 */
export interface DocumentTagRef {
  id: string;
  slug: string;
  name: string;
}

/**
 * Shape returned by `GET /admin/orchestration/knowledge/documents` for each
 * row. Same as the Prisma row plus inline tags (flattened from the join
 * table) so the admin table can render tag chips without a per-row fetch.
 *
 * Excludes the fat `originalContent` / `processedContent` Text columns —
 * those exist only for the Document Clean Up flow and the list endpoint
 * deliberately omits them to keep payload small. The cleanup page reads
 * them via its own per-document fetch.
 */
export type KnowledgeDocumentListItem = Omit<
  AiKnowledgeDocument,
  'originalContent' | 'processedContent' | 'editLockHolder' | 'editLockAcquiredAt'
> & {
  tags?: DocumentTagRef[];
  /**
   * Distinct BM25 keyword count across this document's chunks. Computed
   * server-side via `string_to_array` + `unnest` on
   * `AiKnowledgeChunk.keywords`. Drives the "BM25 keywords" column on
   * the admin documents table; clicking opens a modal that lists the
   * keywords and offers post-upload enrichment.
   */
  distinctKeywordCount?: number;
  /**
   * Number of active agents that can search this document. Mirrors the
   * resolver in `lib/orchestration/knowledge/resolveAgentDocumentAccess.ts`:
   * full-mode agents always count, restricted agents count when they have
   * a direct grant, share a tag with the document, or the document is
   * `scope = 'system'`. Drives the "Uses" column on the admin documents
   * table; clicking opens a modal listing each agent and the path that
   * grants access.
   */
  agentCount?: number;
};

/** Evaluation session with logs */
export type EvaluationSessionWithLogs = AiEvaluationSession & {
  logs: AiEvaluationLog[];
  /** Null when the underlying agent has been deleted (relation is SetNull) */
  agent: Pick<AiAgent, 'id' | 'name' | 'slug'> | null;
};

/** Per-agent cost summary for a time period (distinct from the dashboard CostSummary in cost-reports.ts). */
export interface AgentCostSummary {
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  byProvider: Record<string, number>;
  byModel: Record<string, number>;
  byOperation: Record<string, number>;
  entries: AiCostLog[];
}

// ============================================================================
// Orchestration Settings (Phase 4 Session 4.4)
// ============================================================================

/** Task categories that resolve to a default model via the settings singleton. */
export const TASK_TYPES = ['routing', 'chat', 'reasoning', 'embeddings', 'audio'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/**
 * Tunable weights for knowledge-base search. All fields are optional —
 * `resolveSearchWeights` in `lib/orchestration/knowledge/search.ts` falls
 * back to built-in defaults for any field that is absent. This lets the
 * admin form persist partial overrides (e.g. just `hybridEnabled: true`).
 */
export interface SearchConfig {
  /**
   * Vector-only mode: cosine-distance reduction for keyword-matching chunks
   * (non-positive, e.g. -0.02). Ignored when `hybridEnabled` is true.
   */
  keywordBoostWeight?: number;
  /** Multiplier applied to the vector similarity score (e.g. 1.0). Used in both modes. */
  vectorWeight?: number;
  /**
   * When true, switch to hybrid (BM25-flavoured + vector) ranking using
   * `vectorWeight × vector_score + bm25Weight × ts_rank_cd(searchVector, …)`.
   * When false/undefined, behaviour is byte-for-byte the legacy vector-only path.
   */
  hybridEnabled?: boolean;
  /**
   * Multiplier on the keyword (BM25-flavoured) score when hybrid is enabled.
   * Range 0.1–2.0; defaults to 1.0 when `hybridEnabled` is true and no value set.
   * Ignored when `hybridEnabled` is false/undefined.
   */
  bm25Weight?: number;
}

/** Action taken when an approval gate times out. */
export type ApprovalDefaultAction = 'deny' | 'allow';

/** Input guard behaviour for prompt injection detection. */
export type InputGuardMode = 'log_only' | 'warn_and_continue' | 'block';

/** Output guard behaviour for topic boundary enforcement. */
export type OutputGuardMode = 'log_only' | 'warn_and_continue' | 'block';

/** Escalation notification configuration stored in settings JSON column. */
export interface EscalationConfig {
  emailAddresses: string[];
  webhookUrl?: string;
  notifyOnPriority: 'all' | 'high' | 'medium_and_above';
}

/** Admin-editable defaults for the orchestration layer. */
export interface OrchestrationSettings {
  id: string;
  slug: 'global';
  /**
   * Hydrated map of `TaskType` → canonical model id. Empty stored slots
   * are filled from `computeDefaultModelMap()` so runtime callers (chat
   * handler, etc.) always have a value. Use `defaultModelsStored` to
   * see what the operator actually saved.
   */
  defaultModels: Record<TaskType, string>;
  /**
   * Raw stored map — only contains keys the operator has explicitly
   * saved. Missing or empty-string entries mean "not set". UIs that
   * need to distinguish "saved" from "system suggestion" (settings
   * form, wizard's `persistSuggestedDefaults`) should read this; the
   * runtime resolver should keep using `defaultModels`.
   */
  defaultModelsStored: Partial<Record<TaskType, string>>;
  /** Month-to-date global spend cap in USD, or `null` to disable. */
  globalMonthlyBudgetUsd: number | null;
  /** Tunable search weights, or `null` to use built-in defaults. */
  searchConfig: SearchConfig | null;
  /** Timestamp of the last successful knowledge-base seed. */
  lastSeededAt: Date | null;
  /** Default timeout (ms) for approval gates, or `null` to disable. */
  defaultApprovalTimeoutMs: number | null;
  /** Action when approval gate times out. */
  approvalDefaultAction: ApprovalDefaultAction | null;
  /** Input guard behaviour for prompt injection detection. `null` = disabled. */
  inputGuardMode: InputGuardMode | null;
  /** Output guard behaviour for topic boundary enforcement. `null` = disabled. */
  outputGuardMode: OutputGuardMode | null;
  /**
   * Citation guard behaviour. Validates that responses grounded in
   * retrieved knowledge include `[N]` markers matching the citation
   * envelope. `null` = inherit `log_only`.
   */
  citationGuardMode: OutputGuardMode | null;
  /** Days to retain webhook delivery logs, or `null` for no auto-cleanup. */
  webhookRetentionDays: number | null;
  /**
   * Days to retain dead-lettered (`exhausted`) webhook deliveries, or `null`
   * to prune them on `webhookRetentionDays` like any other delivery.
   */
  webhookDlqRetentionDays: number | null;
  /** Days to retain cost logs, or `null` for no auto-cleanup. */
  costLogRetentionDays: number | null;
  /** Days to retain admin audit log rows, or `null` for no auto-cleanup. */
  auditLogRetentionDays: number | null;
  /** Days to retain terminal workflow executions, or `null` for no auto-cleanup. */
  executionRetentionDays: number | null;
  /** Days to retain terminal evaluation sessions/runs, or `null` for no auto-cleanup. */
  evaluationRetentionDays: number | null;
  /** Max active conversations per user per agent, or `null` for unlimited. */
  maxConversationsPerUser: number | null;
  /** Max messages per conversation, or `null` for unlimited. */
  maxMessagesPerConversation: number | null;
  /** Escalation notification routing config, or `null` if not configured. */
  escalationConfig: EscalationConfig | null;
  /**
   * Allowlist of origins permitted to call the public embed-channel
   * approval endpoints (`/api/v1/orchestration/approvals/:id/{approve,reject}/embed`).
   * Empty array (default) means no embed-channel approval requests are
   * accepted — admins must opt in by adding the customer site origins
   * before in-chat approvals will work from a partner site.
   */
  embedAllowedOrigins: string[];
  /**
   * Org-wide kill switch for the voice-input feature. Default `true` —
   * agents with `enableVoiceInput=true` get the mic surface. Flip to
   * `false` to disable transcription across every agent at once
   * (incident response, compliance pause, pre-launch sandbox) without
   * editing each agent row.
   */
  voiceInputGloballyEnabled: boolean;
  /**
   * Org-wide kill switch for image attachments on chat. Default `true`
   * — agents with `enableImageInput=true` get the attach affordance.
   * Flip to `false` to disable image input across every agent at once
   * without editing each agent row.
   */
  imageInputGloballyEnabled: boolean;
  /**
   * Org-wide kill switch for PDF / document attachments on chat.
   * Default `true` — agents with `enableDocumentInput=true` get the
   * attach affordance for PDFs. Flip to `false` to disable document
   * input across every agent at once.
   */
  documentInputGloballyEnabled: boolean;
  /**
   * FK to `AiProviderModel.id` — the embedding model the vector
   * columns are currently sized for. Null means "use the legacy
   * provider-priority resolver"; the operator hasn't picked yet.
   *
   * Changing this requires running `npm run embeddings:reset` and
   * re-uploading documents because pgvector locks dimension at the
   * column level. See `lib/orchestration/knowledge/embedder.ts`.
   */
  activeEmbeddingModelId: string | null;
  /**
   * Minutes a running execution may spend in its current step before
   * the executions list flags the row as "stuck-looking" and the
   * live-engine dashboard counts it in the stuck-age band. Clamped to
   * [1, 1440] on read and write; default 5.
   */
  stuckExecutionThresholdMins: number;
  /**
   * Org-wide default for per-execution cost cap (USD). Falls back to
   * this when a workflow has no `maxCostPerExecutionUsd` AND the
   * execute call passes no explicit `budgetLimitUsd`. Null = no org
   * default (executions stay uncapped unless caller / workflow sets a
   * value). See `lib/orchestration/llm/cost-caps.ts`.
   */
  defaultMaxCostPerExecutionUsd: number | null;
  /**
   * Org-wide default for per-turn cost cap (USD) on chat. Falls back
   * to this when an agent has no `maxCostPerTurnUsd`. Null = no org
   * default (chat turns stay uncapped at the per-turn layer; the
   * agent's monthly budget still applies). See
   * `lib/orchestration/llm/cost-caps.ts`.
   */
  defaultMaxCostPerTurnUsd: number | null;
  /**
   * The LLM privacy layer's install-wide mode (§127). `null` when the stored
   * value is not a mode: the privacy stage then refuses every protected call
   * until it is fixed, rather than guess. `off` on an install upgraded to it,
   * `detect` on a new one.
   */
  privacyMode: PrivacyMode | null;
  /** Entity types the privacy layer leaves alone. Exclusions, so a new type is protected. */
  privacyIgnoredEntityTypes: string[];
  /** Apply the privacy layer to `isLocal` providers too. */
  privacyProtectLocalProviders: boolean;
  /**
   * `allow` or `local_only`: under `pseudonymise` or stricter, `local_only`
   * refuses an embedding call to a provider that is not `isLocal`.
   */
  privacyEmbeddingsPolicy: EmbeddingsPolicy;
  /**
   * What a call holding confidential content of each group may do (§130).
   * `allow` on an install upgraded to it; on a new one, `warn` for Personal
   * and `allow` for Commercial. An agent's own policy only tightens these.
   */
  privacyConfidentialPersonal: ConfidentialPolicy;
  privacyConfidentialCommercial: ConfidentialPolicy;
  /**
   * The model for confidential messages (§130 t-1038): a turn whose agent's
   * provider a group's policy does not permit is answered on it instead.
   * `null` when not set, and then such a turn is refused.
   */
  confidentialModel: ConfidentialModelBinding | null;
  /**
   * Organisations' own AI keys (§137 t-1044): while on, an org's calls on a
   * provider row it has saved a key for go out on that key. Off by default;
   * turned on only while a sealed-secret master key is configured.
   */
  orgProviderKeysEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** A provider and one of its models: the model for confidential messages (§130 t-1038). */
export interface ConfidentialModelBinding {
  providerSlug: string;
  model: string;
}

/**
 * How `calculateLocalSavings()` derived its savings number. Only one mode
 * is currently reachable: local rows have local model ids, so there is no
 * direct hosted equivalent — every row prices against the cheapest
 * non-local model in the same tier. The union is kept as a single literal
 * so additional modes can be added here without changing the consumer shape.
 *
 *   - `tier_fallback` — every local row was priced against the cheapest
 *     non-local model in the same tier.
 */
export type SavingsMethodology = 'tier_fallback';

/** Result of `calculateLocalSavings({ dateFrom, dateTo })`. */
export interface LocalSavingsResult {
  usd: number;
  methodology: SavingsMethodology;
  /** Count of `AiCostLog` rows considered. */
  sampleSize: number;
  dateFrom: string;
  dateTo: string;
}

/** Provider config with creator info */
export type ProviderConfigWithCreator = AiProviderConfig & {
  creator: Pick<User, 'id' | 'name'>;
};

/** Knowledge search result */
export interface KnowledgeSearchResult {
  chunk: AiKnowledgeChunk;
  /**
   * Combined ranking score, normalised to [0, 1] (higher = more relevant).
   * In vector-only mode, derived from cosine similarity + keyword boost.
   * In hybrid mode, the blended `vectorWeight × vector_score + bm25Weight × keyword_score`.
   */
  similarity: number;
  documentName?: string;
  /**
   * Hash of the underlying document's content at the time this chunk was
   * ingested. Forwarded onto `Citation.contentHash` by the chat handler so
   * an auditor can detect a silent re-ingestion of the same documentId.
   */
  documentContentHash?: string | null;
  /** Hybrid mode only: the (1 - cosine_distance) component before weighting. */
  vectorScore?: number;
  /** Hybrid mode only: the ts_rank_cd BM25-flavoured score before weighting. */
  keywordScore?: number;
  /** Hybrid mode only: the blended score `vectorWeight × vectorScore + bm25Weight × keywordScore`. */
  finalScore?: number;
}

/** Knowledge graph node */
export interface GraphNode {
  id: string;
  name: string;
  type: 'kb' | 'document' | 'chunk';
  value: number;
  status?: string;
  category: number;
  metadata?: Record<string, unknown>;
}

/** Knowledge graph link */
export interface GraphLink {
  source: string;
  target: string;
  label?: string;
}

/** Knowledge graph category */
export interface GraphCategory {
  name: string;
}

/** Knowledge graph statistics */
export interface GraphStats {
  documentCount: number;
  completedCount: number;
  chunkCount: number;
  totalTokens: number;
}

/** Knowledge graph data (returned by graph endpoint) */
export interface GraphData {
  nodes: GraphNode[];
  links: GraphLink[];
  categories: GraphCategory[];
  stats: GraphStats;
}

/** Summary of a pattern for the pattern explorer card grid */
export interface PatternSummary {
  patternNumber: number;
  patternName: string;
  description: string | null;
  chunkCount: number;
}

// ============================================================================
// Workflow Template Types (seed data + UI)
// ============================================================================

/** A concrete business scenario a workflow template can solve. */
export interface WorkflowTemplateUseCase {
  /** Short title, e.g. "E-commerce returns processing". */
  title: string;
  /** 1-2 sentence description of the business problem. */
  scenario: string;
}

/** A single agentic pattern referenced by a template (for display). */
export interface WorkflowTemplatePattern {
  /** Pattern number from the canonical 21 agentic design patterns (1–21). */
  number: number;
  /** Display name — must match the canonical name or a registered alias in `KNOWN_PATTERNS`. */
  name: string;
}

/**
 * One of the 21 canonical Agentic Design Patterns.
 *
 * Sourced from `prisma/seeds/data/chunks/chunks.json` (the seed data that
 * loads the patterns into the orchestration knowledge base) which mirrors
 * Antonio Gullí's *Agentic Design Patterns*. The same numbering appears in
 * `.claude/skills/orchestration-agent-architect/references/patterns-{1-to-10,11-to-21}.md`.
 *
 * `aliases` holds the short display names templates may use as a substitute
 * for the canonical name (e.g. "RAG" for "Knowledge Retrieval (RAG)").
 * Both are accepted by `isValidPatternReference()`.
 */
export interface KnownPattern {
  readonly number: number;
  readonly canonicalName: string;
  readonly aliases: readonly string[];
}

/**
 * The 21 canonical Agentic Design Patterns — single source of truth.
 *
 * A drift test in `tests/unit/types/orchestration-patterns.test.ts` asserts
 * this constant agrees with the chunk metadata in
 * `prisma/seeds/data/chunks/chunks.json`. If they diverge the test fails.
 */
export const KNOWN_PATTERNS: readonly KnownPattern[] = [
  { number: 1, canonicalName: 'Prompt Chaining', aliases: [] },
  { number: 2, canonicalName: 'Routing', aliases: [] },
  { number: 3, canonicalName: 'Parallelisation', aliases: [] },
  { number: 4, canonicalName: 'Reflection', aliases: [] },
  { number: 5, canonicalName: 'Tool Use', aliases: [] },
  { number: 6, canonicalName: 'Planning', aliases: [] },
  { number: 7, canonicalName: 'Multi-Agent Collaboration', aliases: ['Multi-Agent'] },
  { number: 8, canonicalName: 'Memory Management', aliases: ['Memory'] },
  { number: 9, canonicalName: 'Learning & Adaptation', aliases: [] },
  { number: 10, canonicalName: 'State Management (MCP)', aliases: ['MCP'] },
  { number: 11, canonicalName: 'Goal Setting & Monitoring', aliases: [] },
  { number: 12, canonicalName: 'Exception Handling & Recovery', aliases: [] },
  { number: 13, canonicalName: 'Human-in-the-Loop', aliases: ['HITL'] },
  { number: 14, canonicalName: 'Knowledge Retrieval (RAG)', aliases: ['RAG'] },
  {
    number: 15,
    canonicalName: 'Inter-Agent Communication (A2A)',
    aliases: ['A2A', 'Inter-Agent Communication'],
  },
  { number: 16, canonicalName: 'Resource-Aware Optimisation', aliases: [] },
  { number: 17, canonicalName: 'Reasoning Techniques', aliases: [] },
  { number: 18, canonicalName: 'Guardrails & Safety', aliases: ['Guardrails'] },
  { number: 19, canonicalName: 'Evaluation & Monitoring', aliases: ['Evaluation'] },
  { number: 20, canonicalName: 'Prioritisation', aliases: [] },
  { number: 21, canonicalName: 'Exploration & Discovery', aliases: [] },
] as const;

/**
 * Returns true iff `(number, name)` matches a `KNOWN_PATTERNS` entry's
 * `number` and either its `canonicalName` or one of its `aliases`.
 */
export function isValidPatternReference(number: number, name: string): boolean {
  const known = KNOWN_PATTERNS.find((p) => p.number === number);
  if (!known) return false;
  return name === known.canonicalName || known.aliases.includes(name);
}

/**
 * Static description + DAG for a built-in workflow template.
 *
 * The `slug` doubles as the `AiWorkflow.slug` when the seeder upserts
 * this template into the database.
 */
export interface WorkflowTemplate {
  /** URL-safe unique identifier. Used as `AiWorkflow.slug` by the seeder. */
  slug: string;
  /** Friendly title shown in the dropdown + description dialog. */
  name: string;
  /** One-sentence summary used as `AiWorkflow.description` on seed. */
  shortDescription: string;
  /** Patterns referenced by this recipe — rendered as badges. */
  patterns: readonly WorkflowTemplatePattern[];
  /** Short prose describing the flow. */
  flowSummary: string;
  /** Concrete business scenarios this template addresses. */
  useCases: readonly WorkflowTemplateUseCase[];
  /** The full DAG loaded onto the canvas when the user picks this template. */
  workflowDefinition: WorkflowDefinition;
}

/**
 * Template-intrinsic metadata stored in `AiWorkflow.metadata` Json column.
 * Populated by the 004 seed unit and served to the UI via the workflows API.
 */
export interface WorkflowTemplateMetadata {
  flowSummary: string;
  useCases: readonly { title: string; scenario: string }[];
  patterns: readonly { number: number; name: string }[];
}

// ============================================================================
// Provider Selection Matrix
// ============================================================================

/** Provider tier roles for the selection matrix decision heuristic.
 *
 * Until 2026-05-16 this enum included `local_sovereign`, which conflated
 * deployment locus with capability tier. The audit workflow repeatedly
 * produced wrong proposals (e.g. labelling Qwen2.5-72B as an embedding
 * engine) because the enum forced false choices. Deployment locus now
 * lives in `deploymentProfiles` (see {@link DEPLOYMENT_PROFILES}); the
 * tier role is restricted to actual capability classification. */
export const TIER_ROLES = [
  'thinking',
  'worker',
  'infrastructure',
  'control_plane',
  'embedding',
] as const;
export type TierRole = (typeof TIER_ROLES)[number];

/** Deployment locus profiles — orthogonal to {@link TIER_ROLES}.
 *
 * A model can carry one or more profiles. `hosted` is the most common
 * (vendor-managed API); `sovereign` means the operator's own
 * infrastructure. Designed for future expansion (`edge`, `air_gapped`)
 * without breaking the enum semantics. */
export const DEPLOYMENT_PROFILES = ['hosted', 'sovereign'] as const;
export type DeploymentProfile = (typeof DEPLOYMENT_PROFILES)[number];

/** Rating levels used for reasoning depth, cost efficiency, and context length. */
export const RATING_LEVELS = ['very_high', 'high', 'medium', 'none'] as const;
export type RatingLevel = (typeof RATING_LEVELS)[number];

/** Context length levels. */
export const CONTEXT_LENGTH_LEVELS = ['very_high', 'high', 'medium', 'n_a'] as const;
export type ContextLengthLevel = (typeof CONTEXT_LENGTH_LEVELS)[number];

/** Latency rating levels. */
export const LATENCY_LEVELS = ['very_fast', 'fast', 'medium'] as const;
export type LatencyLevel = (typeof LATENCY_LEVELS)[number];

/** Tool-use capability levels. */
export const TOOL_USE_LEVELS = ['strong', 'moderate', 'none'] as const;
export type ToolUseLevel = (typeof TOOL_USE_LEVELS)[number];

/** Model capability types storable in the matrix.
 *
 * Excludes `unknown`, which is a discovery-only placeholder for models
 * whose role can't be inferred from id. The catalogue (live `/v1/models`
 * fetch) renders `unknown`; the curated matrix does not.
 *
 * Runtime paths exist for `chat`, `reasoning` (via `chat()`),
 * `embedding`, `audio` (via optional `transcribe()`), `vision` (image
 * parts in `chat()`), and `documents` (PDF parts in `chat()`). `image`
 * (generation — DALL-E, gpt-image, Imagen) and `moderation` are
 * storage-only — operators can register rows so they appear in audits
 * and inventory, but the engine does not invoke them.
 *
 * Note: `image` means image *generation*; `vision` means image *input*
 * to a chat model. They are distinct capabilities on different models.
 */
export const MODEL_CAPABILITIES = [
  'chat',
  'reasoning',
  'embedding',
  'audio',
  'image',
  'moderation',
  'vision',
  'documents',
] as const;
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

/** Capabilities the orchestration engine does not invoke at runtime.
 *
 * The form and matrix surface a "storage-only" note on rows whose
 * capability set is a subset of this list. If an engine path is ever
 * added for one of these capabilities, update both this constant and
 * the UI notes in lockstep.
 */
export const STORAGE_ONLY_CAPABILITIES = [
  'image',
  'moderation',
] as const satisfies readonly ModelCapability[];
export type StorageOnlyCapability = (typeof STORAGE_ONLY_CAPABILITIES)[number];

/** Embedding quality levels. */
export const EMBEDDING_QUALITY_LEVELS = ['high', 'medium', 'budget'] as const;
export type EmbeddingQuality = (typeof EMBEDDING_QUALITY_LEVELS)[number];

/** Task intents for the decision heuristic — maps to tier roles. */
export const TASK_INTENTS = [
  'thinking',
  'doing',
  'fast_looping',
  'high_reliability',
  'private',
  'embedding',
] as const;
export type TaskIntent = (typeof TASK_INTENTS)[number];

/** Human-readable tier metadata for display. */
export const TIER_ROLE_META: Record<TierRole, { label: string; description: string }> = {
  thinking: {
    label: 'Thinking',
    description: 'Expensive, sparse use — planning, decomposition, critical reasoning',
  },
  worker: {
    label: 'Worker',
    description: 'Cheap, parallel — tool execution, summarisation, transformations',
  },
  infrastructure: { label: 'Infrastructure', description: 'Scaling, latency-sensitive loops' },
  control_plane: {
    label: 'Control Plane',
    description: 'Fallback logic, A/B testing, cost routing, enterprise compliance',
  },
  embedding: {
    label: 'Embedding',
    description: 'Vector embedding models for semantic search and retrieval',
  },
};

/** Human-readable deployment-profile metadata for display. */
export const DEPLOYMENT_PROFILE_META: Record<
  DeploymentProfile,
  { label: string; description: string }
> = {
  hosted: {
    label: 'Hosted',
    description: 'Vendor-managed API — no local infrastructure required',
  },
  sovereign: {
    label: 'Sovereign',
    description:
      "Runs on the operator's own infrastructure — for privacy, compliance, or offline capability",
  },
};

// ---------------------------------------------------------------------------
// Pairwise verdict (Phase 3.5a)
// ---------------------------------------------------------------------------

/**
 * Per-case pairwise verdict row, persisted as part of the experiment-level
 * `pairwiseVerdict` blob.
 */
export interface PairwiseVerdictCase {
  /** Position of the dataset case (stable across edits — the join key). */
  casePosition: number;
  /** Judge's forced-choice verdict. */
  verdict: 'A' | 'B' | 'tie';
  /** One-sentence reasoning the judge returned. */
  reasoning: string;
  /**
   * Set when the case was skipped (one variant missing a result, or the
   * judge agent errored). Verdict is then 'tie' by convention.
   */
  error?: string;
}

/**
 * Stored on `AiExperiment.pairwiseVerdict`. Written by the
 * `/experiments/:id/verdicts` endpoint after running `pairwise_judge_agent`
 * across both variants' per-case outputs. Single-blob storage — rerunning
 * overwrites with a new judge slug + timestamp.
 */
export interface PairwiseVerdictSummary {
  /** Slug of the judge agent (kind='judge') the verdict was run with. */
  judgeAgentSlug: string;
  /** Variant whose outputs are labelled 'A' in the per-case verdicts. */
  variantAId: string;
  /** Variant whose outputs are labelled 'B' in the per-case verdicts. */
  variantBId: string;
  /** ISO timestamp of when the verdict was last computed. */
  computedAt: string;
  /** Number of (A, B) case pairs the judge actually scored. */
  casesScored: number;
  /**
   * Number of case pairs that were skipped — either variant missing a
   * result, or the judge errored and we defaulted the verdict to 'tie'.
   */
  casesFailed: number;
  /** Aggregate tally — sums to `casesScored`. */
  counts: { A: number; B: number; tie: number };
  /** Per-case detail, sorted by ascending `casePosition`. */
  perCase: PairwiseVerdictCase[];
}

// Re-export Prisma model types for convenience
export type {
  AiAgent,
  AiCapability,
  AiConversation,
  AiMessage,
  AiWorkflow,
  AiWorkflowExecution,
  AiKnowledgeDocument,
  AiKnowledgeChunk,
  AiEvaluationSession,
  AiEvaluationLog,
  AiCostLog,
  AiProviderConfig,
  AiProviderModel,
};
