/**
 * Capability types
 *
 * Shared type definitions for the capability dispatcher. Pure types —
 * no runtime, no Next.js imports.
 */

import type { ZodType } from 'zod';
import type { ToolNarrowingPerson } from '@/lib/orchestration/chat/tool-narrowing';

/**
 * Uniform result shape returned by every capability execution. The
 * chat handler translates this into a `ChatEvent` of type
 * `capability_result` (see `types/orchestration.ts`).
 */
export interface CapabilityResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
  /**
   * When true, the chat handler should NOT feed this result back to
   * the LLM for a follow-up turn. Set this when the result already
   * contains the final answer the user asked for (e.g. a cost
   * estimate), so we skip a wasteful second round-trip.
   */
  skipFollowup?: boolean;
  /** Additional structured data (e.g. approval timeout config). */
  metadata?: Record<string, unknown>;
}

/**
 * Execution context supplied by the caller (usually the chat handler
 * or an admin API route). Capabilities should treat this as read-only.
 */
export interface CapabilityContext {
  userId: string | null;
  agentId: string;
  conversationId?: string;
  /**
   * The `AiWorkflowExecution.id` this dispatch belongs to, when it came from a
   * workflow step. Set by the `tool_call` executor, which dispatches under a
   * synthetic `workflow:${workflowId}` label rather than a real agent id.
   *
   * The dispatcher's cost log needs it because that label is NOT an
   * `AiAgent.id`: writing it to `AiCostLog.agentId` violates
   * `ai_cost_log_agentId_fkey` (P2003), which `logCost` swallows — so before
   * this existed, every capability invoked from a workflow logged an error and
   * recorded no cost row at all. `AiCostLog.workflowExecutionId` is the column
   * that actually models this relationship.
   */
  workflowExecutionId?: string;
  /**
   * The workflow step this dispatch came from — `WorkflowStep.id`, except an
   * `orchestrator` delegation's synthetic id, `<step>_delegate_<agentSlug>`. Set beside
   * {@link CapabilityContext.workflowExecutionId} by the `agent_call` and
   * `tool_call` executors; absent outside a workflow.
   */
  stepId?: string;
  /**
   * Which attempt of {@link CapabilityContext.stepId} this dispatch runs in:
   * 0 for the first, 1 for the first retry under `errorStrategy: 'retry'`, and
   * so on. Every attempt of a step otherwise dispatches with the same identity,
   * so this says which retry it is. To key per-attempt state, use
   * {@link CapabilityContext.stepAttemptId}: the number restarts at 0 each
   * time a loop brings the walk back to the step, or an operator retries it.
   *
   * A run resumed after a crash **continues** the attempt it stopped in — it
   * replays that attempt's turns — so the number carries across the resume
   * rather than restarting at 0. Branches of a `parallel` step are re-run from
   * scratch on resume and start again at 0. Absent outside a workflow. (#1143)
   *
   * An `orchestrator` step's delegations dispatch under a synthetic step id,
   * `<step>_delegate_<agentSlug>`, with the orchestrator's attempt number.
   */
  stepAttempt?: number;
  /**
   * An id for the attempt this dispatch runs in, unique in the run. Key
   * per-attempt state (a read budget, a scratchpad) on it: every run of a
   * step's executor — a retry, a loop's next visit, an operator's retry-step,
   * a parallel branch, each `orchestrator` delegation — gets a new one, so no
   * two attempts share it. The one exception is deliberate: a crash-resume
   * continues the attempt the run stopped in (it replays that attempt's
   * turns), so it keeps that attempt's id. Opaque — compare it, do not parse
   * it. Absent outside a workflow. (#1143)
   */
  stepAttemptId?: string;
  /**
   * Extra keys the caller wants on this dispatch's `AiCostLog.metadata` row.
   *
   * Two things ride on this, and both are about where an operator can SEE the
   * spend rather than whether it was recorded:
   *
   * - **`stepId`.** Both execution readers filter cost rows with
   *   `const stepId = extractStepId(row.metadata); if (!stepId) continue;`
   *   (`executions/[id]/route.ts` and its `live/` sibling), so a row without
   *   one is dropped from the execution detail and live cost panels entirely.
   *   `loadPastRuns` in `cost-estimation/workflow-cost.ts` cannot attribute it
   *   either.
   * - **Evaluation tags.** An evaluation run stamps
   *   `{ evaluationRunId, role }` onto `ExecuteOptions.costLogMetadata`, and
   *   the executors thread it into their own `logCost` calls. Without a carrier
   *   it stops at the capability boundary, so evaluation spend that runs
   *   through a tool is untagged.
   *
   * The dispatcher **merges this under its own keys** — see step 9 — so a
   * caller cannot overwrite `slug` or `success` by supplying them here.
   * Populated by the executors; absent on a direct dispatch. (#600)
   */
  costLogMetadata?: Record<string, unknown>;
  /**
   * Free-form context from the chat handler (e.g. the current entity
   * being discussed). Capabilities can inspect but shouldn't require
   * it.
   */
  entityContext?: Record<string, unknown>;
  /**
   * Whether {@link CapabilityContext.scope} came from a carrier the platform
   * wrote, and may therefore drive the scope binding at dispatch.
   *
   * `true` for the persisted, admin-written carriers — an `McpApiKey.scope`, an
   * `AiWorkflowExecution.scope`, a nested `run_workflow` inheriting its
   * parent's. **Absent for a consumer-supplied scope**, which
   * `POST /api/v1/chat/stream` accepts straight from an untrusted request body
   * and whose own schema says it is "a routing/context hint, never proof of
   * authorization".
   *
   * Default (absent) means **not** authoritative, so a caller added later that
   * forgets this flag loses the binding rather than gaining one — the safe
   * direction for both mistakes.
   */
  scopeIsAuthoritative?: boolean;
  /**
   * Optional free-form scope map populated by the dispatcher's caller.
   * Generic by design — core names no keys and no core capability reads
   * it; it is purely a carrier threaded through to `execute()`.
   * Downstream consumers read well-known keys (e.g. a module slug) so a
   * capability can refuse to run outside its intended scope. Vanilla
   * behaviour is unchanged when `scope` is undefined.
   */
  scope?: Record<string, string>;
  /**
   * The resolved per-agent binding's `customConfig` JSON, surfaced by the
   * dispatcher so a capability can read its own per-binding configuration
   * (e.g. a per-agent allowlist) inside `execute()` without re-querying
   * `AiAgentCapability` — the dispatcher already resolved that binding a
   * moment earlier. Opaque carrier like `scope`: core sets it from the
   * binding but reads no keys, so a consumer must validate it (e.g. Zod)
   * before use. `null` when the binding carries no config, including the
   * synthesized default-allow binding for an agent with no explicit pivot
   * row. Populated only by the dispatcher; absent when a caller constructs
   * a context directly.
   */
  customConfig?: Record<string, unknown> | null;
  /**
   * The resolved binding's `isEnabled` flag, surfaced alongside
   * `customConfig`. On the normal dispatch path this is always `true` at
   * execute time (a disabled binding is rejected before execution); it is
   * carried for parity with the resolved binding. Populated only by the
   * dispatcher; absent when a caller constructs a context directly.
   */
  isEnabled?: boolean;
  /**
   * The person a chat turn was for, when this dispatch is part of one or of a
   * workflow one started (t-1266). Set by the chat handler, and by the
   * `agent_call` / `tool_call` executors of a run that carries one. Read by
   * `run_workflow`, which saves it on the run it starts so that run's steps
   * are narrowed by the tool-narrowing seam for the same person. Absent on any
   * other dispatch: a run started without it is not narrowed.
   */
  toolNarrowing?: ToolNarrowingPerson;
}

/**
 * Shape stored in `AiCapability.functionDefinition` (JSON column).
 * Mirrors the OpenAI function-calling schema so it can be passed
 * straight through to any OpenAI-compatible provider.
 */
export interface CapabilityFunctionDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/**
 * Metadata loaded by the dispatcher from the `AiCapability` table.
 */
export interface CapabilityRegistryEntry {
  id: string;
  slug: string;
  name: string;
  category: string;
  functionDefinition: CapabilityFunctionDefinition;
  requiresApproval: boolean;
  /** Per-capability approval timeout in ms; null = use global default. */
  approvalTimeoutMs: number | null;
  /** Calls per minute; null = unlimited. */
  rateLimit: number | null;
  /**
   * True when the capability is naturally safe to re-run — destination handles
   * duplicates (pure read, upsert keyed on stable input). The engine's
   * `tool_call` executor skips the dispatch cache for these, avoiding a DB
   * write per call. Default false: assume side effects until the author opts in.
   */
  isIdempotent: boolean;
  isActive: boolean;
  /**
   * Emergency-disable state. Distinct from `isActive`: `quarantineState`
   * is reserved for incident response (a vendor API misbehaving, a tool
   * returning wrong data), while `isActive` is the routine on/off switch.
   * The dispatcher returns `capability_quarantined` with `mode` + `reason`
   * in metadata so agents can react. `quarantineUntil` is checked at read
   * time — a past timestamp is treated as `active`.
   */
  quarantineState: QuarantineState;
  quarantineReason: string | null;
  quarantineUntil: Date | null;
}

/** Capability quarantine state. See `CapabilityRegistryEntry.quarantineState`. */
export type QuarantineState = 'active' | 'quarantined-soft' | 'quarantined-hard';

/**
 * Per-agent capability binding — merged view of `AiAgentCapability`
 * (pivot) + `AiCapability` (base config).
 */
export interface AgentCapabilityBinding {
  slug: string;
  isEnabled: boolean;
  /** `customRateLimit ?? rateLimit` from the underlying capability. */
  effectiveRateLimit: number | null;
  /**
   * The pivot row's `customConfig` JSON (`AiAgentCapability.customConfig`),
   * normalised to a plain object or `null` (a non-object JSON value or a
   * missing config becomes `null`). `null` for the synthesized default-allow
   * binding an agent with no explicit pivot row falls back to.
   */
  customConfig: Record<string, unknown> | null;
  functionDefinition: CapabilityFunctionDefinition;
  requiresApproval: boolean;
}

/** Convenience alias for the Zod schema a capability uses to validate its args. */
export type CapabilitySchema<TArgs> = ZodType<TArgs>;

/**
 * Decision returned by a {@link CapabilityGuard}. `allow: false` blocks the
 * dispatch with a `capability_guard_denied` result; the optional `reason` is
 * folded into the (client-surfaced) message, so keep it free of internal ids.
 */
export interface CapabilityGuardDecision {
  allow: boolean;
  reason?: string;
}

/**
 * A pre-execute predicate a fork can attach to a capability registration to
 * gate a dispatch on the generic {@link CapabilityContext} — typically its
 * `scope` carrier, so a tool can refuse to run outside its intended
 * module/tenant. Runs after the per-agent binding gate and *before* the
 * rate-limit gate, so a denied call consumes no rate token. Async-capable.
 *
 * Core ships no guards; this is purely a fork seam. A guard that throws fails
 * **closed** (the dispatch is denied) — a guard whose purpose is to restrict
 * must not be bypassed by its own bug.
 */
export type CapabilityGuard = (
  context: CapabilityContext
) => CapabilityGuardDecision | Promise<CapabilityGuardDecision>;

/**
 * Options for `CapabilityDispatcher.register`. Every field is opt-in; the
 * no-options call behaves exactly as before.
 */
export interface CapabilityRegisterOptions {
  /**
   * Override the in-memory handler key (defaults to `capability.slug`). Lets a
   * fork register one capability class under a namespaced slug.
   *
   * ⚠️ The override slug MUST correspond to an **active** `AiCapability` row:
   * the dispatcher's registry / quarantine / binding / rate-limit gates all
   * look the DB up by this same slug, so an override with no active row dies at
   * `capability_inactive` before the handler ever runs. Forks whose module
   * system creates the namespaced rows satisfy this automatically.
   */
  slug?: string;
  /** Pre-execute guard for this registration; see {@link CapabilityGuard}. */
  guard?: CapabilityGuard;
  /**
   * Scope keys this capability is **bound** by — each names a parameter of the
   * same name that carries the caller's scope value.
   *
   * `{ scopedBy: 'projectId' }` says: when an authoritative caller's scope pins
   * `projectId`, supply it as the `projectId` argument if the caller omitted
   * one, and refuse the dispatch if the caller named anything else. See
   * `.context/orchestration/capabilities.md` for the exact guarantee.
   *
   * **Opt-in, and deliberately not inferred.** An earlier design derived the
   * binding from the capability's published `functionDefinition.parameters` and
   * switched itself on whenever a scope map was present. That is admin-editable
   * JSON which need not agree with the Zod schema the author wrote, and "a
   * scope map exists" is not the same question as "this tool is scoped" — three
   * review rounds found four separate ways for that inference to be wrong
   * (#586). Naming the binding here makes it a fact the capability author
   * states rather than one the dispatcher guesses.
   *
   * A capability that declares nothing is never folded and never refused.
   */
  scopedBy?: string | readonly string[];
}
