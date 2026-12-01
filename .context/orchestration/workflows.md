# Workflows

Structural validation for the `WorkflowDefinition` JSON. Lives in `lib/orchestration/workflows/` and is consumed by the admin `/validate` route, the `/execute` route pre-flight, the builder UI, and the runtime orchestration engine.

**Execution** is implemented by `OrchestrationEngine` at `lib/orchestration/engine/` — see [`engine.md`](./engine.md) for the event stream, executor registry, checkpoint lifecycle, and error strategies. This file covers **authoring-time** validation only.

**Versioning.** Workflow definitions are stored as a chain of immutable `AiWorkflowVersion` rows (erasure is the one exception) pinned by `AiWorkflow.publishedVersionId`, plus an in-progress `draftDefinition` column. PATCH writes to the draft; explicit publish promotes to a new version; executions pin to the published version at trigger time. The full model is documented in [`workflow-versioning.md`](./workflow-versioning.md). Anti-pattern: reading `workflow.workflowDefinition` directly — that column is gone.

## Module Layout

```
lib/orchestration/workflows/
├── validator.ts   # validateWorkflow() — pure logic, no DB, no I/O
└── index.ts       # barrel: exports validateWorkflow + types
```

Everything under `lib/orchestration/workflows/` is **platform-agnostic** — no `next/*` imports, no Prisma calls, no `process.env` reads. The validator runs just as well inside a browser-side workflow editor as it does inside a route handler.

## The `WorkflowDefinition` Shape

Defined in `types/orchestration.ts`:

```typescript
interface WorkflowDefinition {
  entryStepId: string;
  errorStrategy: 'retry' | 'fallback' | 'skip' | 'fail';
  steps: WorkflowStep[];
}

interface WorkflowStep {
  id: string;
  name: string;
  description?: string; // optional 1–2 sentence operator-facing context; capped at 500 chars
  type: 'llm_call' | 'tool_call' | 'human_approval' | 'chain' | /* ... */;
  config: Record<string, unknown>;
  nextSteps: ConditionalEdge[]; // { targetStepId: string; condition?: string; maxRetries?: number }
}
```

The optional `description` is the "why this step exists and what it contributes" copy shown inside the expanded accordion body of the execution trace viewer (the collapsed row stays compact; it's a reveal-on-expand field). Authoring guidance lives in [`workflow-builder.md` § Step description](../admin/workflow-builder.md#step-description). Capped at 500 chars by the Zod schema; `.trim()` is applied so a paste-with-blank-lines doesn't persist.

Zod validates the **shape** (in `createWorkflowSchema` / `updateWorkflowSchema`). `validateWorkflow` validates the **structure**: reachability, cycles, per-type config requirements.

## `validateWorkflow(def)`

```typescript
import { validateWorkflow } from '@/lib/orchestration/workflows';

const result = validateWorkflow(workflow.workflowDefinition);
if (!result.ok) {
  // result.errors is Array<{ code, message, stepId?, path? }>
}
```

Pure function. Returns `{ ok: boolean, errors: WorkflowValidationError[] }`. Never throws — malformed input surfaces as a populated `errors` array.

### Algorithm summary

1. **Duplicate ids** — scan `steps`, flag any repeated `id` (first pass, before anything else, so later passes can safely assume ids are unique).
2. **Missing entry** — check `entryStepId` resolves to a real step. If it doesn't, reachability and cycle checks are **skipped** (they'd cascade into meaningless errors).
3. **Unknown targets** — every `nextSteps.targetStepId` on every step must resolve.
4. **Per-type config** — `human_approval` requires `config.prompt`, `tool_call` requires `config.capabilitySlug`, `guard` requires `config.rules`, `evaluate` requires `config.rubric`, `external_call` requires `config.url`, `agent_call` requires `config.agentSlug`, `route` requires at least 2 entries in `config.routes`.
5. **Reachability** — BFS from `entryStepId`; any step not visited is an orphan.
6. **Cycle detection** — DFS with gray/black colouring. When a back-edge into a gray node is found, the validator checks for a **bounded retry exemption**: if the edge has both `maxRetries > 0` and a `condition`, the back-edge is allowed (the engine will enforce the retry cap at runtime). Otherwise, the DFS stack is sliced to produce the cycle `path`. Unconditional back-edges and back-edges without `maxRetries` are still flagged as cycles.

## Error codes

All errors are typed — the `code` field is the contract, **never** assert on `message` (tests depend on this). UI should render by code.

| `code`                        | `stepId?` | `path?` | Meaning                                                                                                                                                                                                                                                                                  |
| ----------------------------- | --------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MISSING_ENTRY`               | —         | —       | `entryStepId` does not resolve to any step. Cycle & reachability checks are skipped when this fires.                                                                                                                                                                                     |
| `DUPLICATE_STEP_ID`           | ✓         | —       | Two or more steps share the same `id`.                                                                                                                                                                                                                                                   |
| `UNKNOWN_TARGET`              | ✓         | —       | A step's `nextSteps[].targetStepId` doesn't match any step in the workflow.                                                                                                                                                                                                              |
| `UNREACHABLE_STEP`            | ✓         | —       | Step is not reachable from `entryStepId` via BFS — i.e. an orphan.                                                                                                                                                                                                                       |
| `CYCLE_DETECTED`              | —         | ✓       | Workflows must be DAGs. `path` contains the cycle (first → ... → first) for error rendering. **Exception:** back-edges with `maxRetries > 0` AND a `condition` are treated as bounded retry loops and exempted — see [engine.md → Bounded retry loops](./engine.md#bounded-retry-loops). |
| `MISSING_APPROVAL_PROMPT`     | ✓         | —       | A `human_approval` step is missing `config.prompt`, which the approval UI needs to render the decision.                                                                                                                                                                                  |
| `MISSING_CAPABILITY_SLUG`     | ✓         | —       | A `tool_call` step is missing `config.capabilitySlug`, which the dispatcher needs to resolve the handler.                                                                                                                                                                                |
| `MISSING_GUARD_RULES`         | ✓         | —       | A `guard` step is missing `config.rules`, which defines the safety rules to check against.                                                                                                                                                                                               |
| `MISSING_EVALUATE_RUBRIC`     | ✓         | —       | An `evaluate` step is missing `config.rubric`, which the scorer needs to assess the output.                                                                                                                                                                                              |
| `MISSING_EXTERNAL_URL`        | ✓         | —       | An `external_call` step is missing `config.url`, which is the target endpoint for the HTTP call.                                                                                                                                                                                         |
| `MISSING_AGENT_SLUG`          | ✓         | —       | An `agent_call` step is missing `config.agentSlug`, which identifies the agent to invoke.                                                                                                                                                                                                |
| `INSUFFICIENT_ROUTE_BRANCHES` | ✓         | —       | A `route` step has fewer than two branches in `config.routes`. Routes need at least two options to classify.                                                                                                                                                                             |

`INVALID_STEP_CONFIG` is not the validator's: it comes from `stepConfigErrors()`
(`lib/orchestration/workflows/step-config.ts`, #1133), which publish, rollback,
the Validate report and dry-run run beside it. It names a step (`stepId`) whose
`config` fails what the engine parses it with when the step runs (its error
settings, and its executor's schema), such as an `agent_call` with
`maxToolIterations` over 20. Publish answers it with a 400; the reports list it
with the validator's codes.

### Example error payload

```json
{
  "ok": false,
  "errors": [
    {
      "code": "UNKNOWN_TARGET",
      "stepId": "a",
      "message": "Step 'a' references unknown target 'ghost'"
    },
    {
      "code": "CYCLE_DETECTED",
      "path": ["a", "b", "c", "a"],
      "message": "Cycle detected: a → b → c → a"
    }
  ]
}
```

## `semanticValidateWorkflow(def)`

```typescript
import { semanticValidateWorkflow } from '@/lib/orchestration/workflows';

const result = await semanticValidateWorkflow(workflow.workflowDefinition);
if (!result.ok) {
  // result.errors is Array<{ code, message, stepId }>
}
```

DB-backed validation that checks whether a workflow's steps reference real, active resources. Separated from the pure structural `validateWorkflow()` so callers without DB access can still run structural checks independently.

Lives in `lib/orchestration/workflows/semantic-validator.ts`. Requires Prisma + model registry.

### Algorithm

1. **Collect references** — single pass over steps to extract unique model overrides (from `llm_call`, `route`, `reflect`, `guard`, `evaluate`, `plan`, `orchestrator` steps) and capability slugs (from `tool_call` steps).
2. **Batch DB queries** — two parallel queries: active providers and active capabilities matching the collected slugs.
3. **Check model overrides** — each `modelOverride` is a model pin ([§ Step model pins](#step-model-pins)). A bare id must exist in the model registry; a pin naming its provider must name an active catalogue row of that provider (or the registry's entry for the id must be that provider's), the one extra query this needs running only when a pair is present. Either way the provider it runs on — the pin's, else the registry's — must be active, and at `multi` approved for the org.
4. **Check capability slugs** — each `capabilitySlug` must match an active capability.

### Semantic error codes

| `code`                   | `stepId` | Meaning                                                                                    |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------ |
| `UNKNOWN_MODEL_OVERRIDE` | yes      | Step references a model not in the registry, or a provider that offers no model of that id |
| `INACTIVE_PROVIDER`      | yes      | Step's model override belongs to an inactive provider                                      |
| `PROVIDER_NOT_APPROVED`  | yes      | At `multi`, the override's provider is not one the org is approved for (§120 t-743)        |
| `INACTIVE_CAPABILITY`    | yes      | `tool_call` step references an inactive or unknown capability                              |
| `INACTIVE_AGENT`         | yes      | `agent_call` step references an inactive or unknown agent                                  |

The `/validate` and `/dry-run` endpoints run both structural and semantic validation. `PROVIDER_NOT_APPROVED` is checked on the save paths only — workflow create (`POST /workflows`) and save-as-template, which otherwise publish a v1 without semantic checks, plus publish, rollback and `/validate` — and not by execution or `/dry-run`, where a step the call-time gate refuses takes its own error strategy rather than failing the whole run up front. Publish and rollback re-check only providers the new version **introduces**: one the replaced published version already used is not refused, so a workflow stranded by a later policy change can still publish an unrelated edit. Unlike the other semantic checks, an unreadable provider policy fails the save (500) rather than being skipped; `/validate`, which saves nothing, skips it with a logged error instead. This check also covers `supervisor` steps' overrides, which the existence checks above do not. On create and save-as-template, which run no existence check, an override whose model the registry cannot resolve is refused too where the policy applies, since its provider cannot be checked. At `single` and for the install org none of this runs. The workflow builder UI currently runs structural checks only (semantic checks require DB access).

## Consumers

| Consumer                                   | Purpose                                                               |
| ------------------------------------------ | --------------------------------------------------------------------- |
| `POST /workflows/:id/validate`             | Live validation endpoint — wraps the result in `successResponse`      |
| `POST /workflows/:id/execute` (pre-flight) | Blocks a bad DAG from reaching the engine (400 with same error shape) |
| Session 5.1b workflow editor UI            | Live validation inside the editor as the admin edits a definition     |
| Engine pre-flight at `/execute`            | Defence-in-depth structural check before each run                     |

## Admin UI

Sessions 5.1a + 5.1b shipped the visual builder at `/admin/orchestration/workflows`, `/new`, and `/[id]`. The builder round-trips `WorkflowDefinition` JSON through React Flow via pure-TS mappers, persisting node x/y into `step.config._layout` so the next open restores the layout.

**What it ships:** canvas + pattern palette, single `PatternNode` custom type for all 19 step types (15 originals + `supervisor` + `report` + `chat_turn` + `judge_call`), per-step config editors, live debounced validation (this validator + FE-only extra checks), red-ring errors, and a save flow (create via details dialog → POST; edit via direct PATCH).

**What it defers:** Chain sub-step editor and inline edge-condition editing are future work.

**Built-in templates (5.1c).** The toolbar's "Use template" dropdown loads 12 built-in composition recipes. They are code (`BUILTIN_WORKFLOW_TEMPLATES` in `prisma/seeds/data/templates/`), served to every org, with that org's own templates, by `GET /api/v1/admin/orchestration/workflows/templates` — not database rows (§116 t-727; the rows an earlier seed wrote are retired, see [`workflow-builder.md`](../admin/workflow-builder.md#retired-rows)). Each recipe is a full `WorkflowDefinition` demonstrating one or more of the canonical 21 agentic design patterns (see `.context/orchestration/patterns-and-steps.md` for the layered model and `KNOWN_PATTERNS` in `types/orchestration.ts` for the canonical list). The 12 templates: Customer Support, Content Pipeline, SaaS Backend, Research Agent, Conversational Learning, Data Pipeline, Outreach Safety, Code Review, Autonomous Research, Cited Knowledge Advisor, Scheduled Source Monitor, Inbound Conversation Handler. Picking one loads its definition onto the canvas; saving creates the org's own workflow.

**UI-side default config conventions.** The step registry's `defaultConfig` holds editor-facing defaults that the backend validator does not currently inspect — e.g. `llm_call.temperature = 0.7`, `parallel.timeoutMs = 60000`, `parallel.stragglerStrategy = 'wait-all'`, `rag_retrieve.topK = 5`, `rag_retrieve.similarityThreshold = 0.7`, `human_approval.timeoutMinutes = 60`. They ride along on the stored `WorkflowStep.config` JSON and are honoured opportunistically by the runtime executors (see [`engine.md`](./engine.md)). The same goes for `step.config._layout` — UI metadata, ignored by the validator and the engine.

**FE-only extra checks.** The builder also runs `runExtraChecks()` from `components/admin/orchestration/workflow-builder/extra-checks.ts` alongside `validateWorkflow()`. It adds `DISCONNECTED_NODE`, `PARALLEL_WITHOUT_MERGE`, and `MISSING_REQUIRED_CONFIG` codes that duplicate or extend this validator's coverage so the red ring appears instantly on the canvas. Session 5.2 will unify this into the backend validator when the registry lives on both sides.

See [`.context/admin/workflow-builder.md`](../admin/workflow-builder.md) for the full builder reference — pages, registry, node type, canvas interactions, layout persistence, and scope.

## Runtime execution

The validator only covers authoring. Runtime execution lives in `lib/orchestration/engine/` and is documented in full at [`engine.md`](./engine.md). Quick links:

- **`OrchestrationEngine.execute(workflow, inputData, options)`** — async generator yielding `ExecutionEvent`s and checkpointing to `AiWorkflowExecution` after each step.
- **Executor registry** — one executor per `WorkflowStep.type`; each executor self-registers via the barrel at `lib/orchestration/engine/executors/index.ts`.
- **Error strategies** — `retry`, `fallback`, `skip`, `fail` per step; budget enforcement with 80% warning.
- **`expectedSkip` flag** — optional step-config boolean (default `false`). When `errorStrategy: 'skip'` fires on a step that has `expectedSkip: true`, the trace entry carries the flag through so the admin UI renders the row as muted "Optional step skipped: <reason>" rather than the standard skip styling, and the expanded view uses a slate "Skip reason" pane instead of a red "Error" pane. The diagnostic is preserved either way; the flag only tones down styling for steps you actively expect to skip in normal operation (optional enrichment, missing env vars, vendor downtime). Don't use it for skips that signal a broken integration. Wired through `stepErrorConfigSchema`, `StepResult.expectedSkip`, `ExecutionTraceEntry.expectedSkip`.
- **Joins** — a step with edges in from several steps runs once every one of them has run or can no longer run. Two guards may share a failure step through their `fail` edges, and a `route`'s branches may meet at one join; a join after a `parallel` step still waits for every branch. See [engine.md → Joins and untaken steps](./engine.md#joins-and-untaken-steps).
- **`terminalStatus: 'failed'`** — a `send_notification` step with it ends the run FAILED with its interpolated body as the reason, whether the notice was sent or its send failed and was skipped (`errorStrategy: 'skip'`, or `'fallback'` with no `fallbackStepId`). A skipped send keeps its delivery error on the trace entry (t-1078). The executor carries the reason on the error (`ExecutorError.failWorkflow`) and the engine's skip path puts it on the skipped result. When the executor could not (the step hit its `timeoutMs`), the engine fails the run with the step's error instead. With a `fallbackStepId`, the failed send hands on to that step and the run carries on: the fallback step owns the branch's outcome.
- **Human approval pause** — `human_approval` executor interpolates `prompt` against the live `ExecutionContext` (so `{{stepId.output}}` references expand to accumulated upstream outputs) then throws `PausedForApproval` carrying the interpolated text. Engine flips the row to `paused_for_approval` and exits cleanly. The admin UI renders the prompt as markdown — see [`admin/orchestration-approvals.md`](../admin/orchestration-approvals.md#expand-view).

The three execute/read/approve admin routes are live; see [`admin-api.md`](./admin-api.md#executions) for the HTTP contract.

## Idempotency and crash safety

A long-running workflow can be killed mid-step by a deploy, an OOM, a Vercel function timeout, or a process restart. The recovery model in [`engine.md`](./engine.md#recovery-model) handles re-driving the execution; this section documents what each side-effecting step type does to stay safe across the re-drive.

The mechanism is a **dispatch cache** keyed on a deterministic idempotency key. Before firing a side effect the executor calls `lookupDispatch(key)` — a cache hit returns the prior result and skips the side effect entirely. After a successful side effect the executor calls `recordDispatch({...})`, which inserts a row keyed on `idempotencyKey UNIQUE` — under the run's row lock, with anyone erased since the run started left out of the cached result, since a re-drive replays it into the trace (see `.context/privacy/data-erasure.md`). The schema and helpers live in `lib/orchestration/engine/dispatch-cache.ts`; the underlying table is `AiWorkflowStepDispatch` (FK CASCADE to `AiWorkflowExecution`, so dropping a failed execution drops its cache rows).

**Key shape (deterministic per attempt):**

```text
${executionId}:${stepId}                  # single-shot steps
${executionId}:${stepId}:turn=${N}        # multi-turn steps (per-turn keying for the inner state work)
```

Per-attempt-index is intentionally absent — the engine's `recoveryAttempts` cap means a step that throws is not retried in-place; the run is re-driven from the last completed step, and a step with no successful prior dispatch has no cache row to hit. The miss IS the right behaviour.

### Per-step-type behaviour

| Step type           | What's cached                                    | How a re-drive behaves                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `external_call`     | The full `StepResult` (status + body)            | Cache hit → return cached response, no HTTP request fires. Cache miss → fire the HTTP call. The `Idempotency-Key` header is auto-derived from the cache key when the author hasn't supplied `config.idempotencyKey`, so cooperative remotes also dedup on retry. Author overrides are preserved: a literal string is sent verbatim, and `'auto'` still mints a fresh UUID per call (preserved from the prior contract).  |
| `send_notification` | The full `StepResult` (sent flag + channel info) | Cache hit → return cached result, no email/webhook fires. Cache miss → fire the send. The webhook path POSTs to the step's `webhookUrl` with the cache key as its `Idempotency-Key` header, which only a receiver that honours it uses, so the dispatch row is the load-bearing dedup gate; the email path benefits from the row plus whatever idempotency the email provider already does.                              |
| `tool_call`         | The full `StepResult` (capability data)          | Reads the capability's `isIdempotent` flag (default `false`). When `false`: cache lookup-then-dispatch; on success record the result. When `true`: cache is bypassed entirely — the destination handles dedup naturally, no need to grow the cache. Failed dispatches throw before the cache write, so transient errors aren't cached and a re-run can succeed.                                                          |
| `agent_call`        | Per-turn (each tool iteration)                   | Single-turn mode resumes at the next iteration with a rebuilt `currentMessages` array. Multi-turn mode falls back to a fresh start — the dispatch cache still dedups inner tool calls. See [`engine.md` recovery model](./engine.md#recovery-model) for the turn replay contract.                                                                                                                                        |
| `chat_turn`         | Nothing (re-runs the LLM + re-persists)          | Re-driving a `chat_turn` step re-invokes the provider and writes a new pair of `AiMessage` rows — there's no per-step dedup gate today. Safe-to-retry on transient provider failures (each retry costs the same as a fresh first call); avoid putting it inside a `parallel` branch unless you want both branches to produce + persist separate replies. Cost-cap enforcement still applies via the engine's outer loop. |
| `orchestrator`      | Per-round                                        | Resumes at the next round; prior rounds' planner LLM calls and delegations are never re-fired. See [`engine.md`](./engine.md#recovery-model).                                                                                                                                                                                                                                                                            |
| `reflect`           | Per-iteration                                    | Resumes at the next iteration with the prior draft restored. See [`engine.md`](./engine.md#recovery-model).                                                                                                                                                                                                                                                                                                              |

`llm_call`, `chain`, `parallel`, `route`, `guard`, `evaluate`, `judge_call`, `plan`, `rag_retrieve`, `human_approval` are not in the table because they do not have external side effects — `llm_call` and `judge_call` re-run (paying the token cost), the rest are pure dispatch logic over already-completed steps.

### Step model pins

A step's `config.modelOverride` (`llm_call`, `route`, `reflect`, `guard`, `evaluate`, `plan`, `orchestrator`, `supervisor`, `chat_turn`) is a **model pin**: `provider::model`, so a step pinned to Azure's `gpt-4o` runs on Azure and not on whichever provider the model registry gives `gpt-4o` (§136 t-1068; the format and its helpers are in [`llm-providers.md` § A pin names its provider](./llm-providers.md#a-pin-names-its-provider-136-t-1068)). Empty or absent means the `chat` task default, itself a pin.

- **A bare model id still works, unchanged:** it runs on the provider the registry gives the id. Every workflow saved before t-1068 is one; nothing is rewritten, and a step's pin names its provider once someone picks its model again in the builder.
- **The builder writes pairs.** Its model picker (`block-editors/model-override-field.tsx`) offers the catalogue's active chat models whose provider is set up and active (`toModelOptions`, as the default-models form scopes its options), one option per provider's model, read once per builder. A value the catalogue does not hold is kept and shown as itself (`gpt-4o (by model id, no provider)`) rather than dropped.
- **`chat_turn`** is the one step with a provider of its own (its agent's). A bare override replaces the model on that binding; a pin naming a provider runs there, without the agent's fallbacks (even when it names the agent's own provider), and so is checked on save (it must exist, and at `multi` its provider must be approved) and counted as a use of that model. An empty override is no override.
- **Pricing is by model id**, as an agent's turns are.
- **For a fork's own executor**: pass `config.modelOverride` to `runLlmCall` unchanged and it is resolved. Reading it as a model id yourself (a registry lookup, a cost estimate) takes `pinModelId(...)` from `@/lib/orchestration/llm/model-pin` first.

### `chat_turn` — conversational step with auto-loaded history

The `chat_turn` step is the workflow-side analogue of the streaming chat handler. It closes the parity gap where `llm_call` is single-shot (no history) and `agent_call` only does within-step multi-turn (no cross-run memory).

Config (`chatTurnConfigSchema`):

- `agentSlug` (string, required) — which agent's system prompt + provider + model to use
- `conversationId` (string, required) — template-interpolated; for inbound-trigger flows the canonical value is `{{trigger.conversationId}}`
- `message` (string, required) — the new user message; template-interpolated (e.g. `{{trigger.text}}`)
- `historyLimit` (number, default 20) — how many prior `AiMessage` rows to load (oldest-first; user + assistant roles only)
- `persistMessages` (boolean, default true) — whether to write the new user + assistant turns to `AiMessage`. Set `false` for preview / what-if runs that shouldn't pollute the conversation log
- `temperature` / `maxTokens` / `modelOverride` / `reasoningEffort` — step-level overrides that beat the agent's defaults

Behaviour:

1. Loads up to `historyLimit` prior `AiMessage` rows for the conversation, oldest-first, leaving out what a later call must not resend (`isLeftOutOfHistory`): error markers, and the rows of a turn the LLM privacy layer refused under `block` (§127 t-1014), which resent would be refused again.
2. Composes the agent's system prompt via the same `resolveEffectivePrompt` + `composeSystemPromptString` path the streaming chat handler uses (persona / voice / guardrails inheritance is byte-identical).
3. Builds `[system, ...history, user]` and calls `provider.chat()`.
4. Persists both new turns to `AiMessage` in one transaction with provenance pins (`agentVersionId`, `workflowExecutionId`, `providerSlug`, `modelId`).
5. Logs cost under `CostOperation.CHAT` with `metadata.source: 'chat_turn'` + `metadata.historyTurnsLoaded`.
6. Persistence failure does NOT block the step output — logged + swallowed so a partial write can't break the workflow; the next run's history will be one turn shorter but the workflow still completes.

v1 scope (deliberately): no tool calls (chain a `tool_call` step after, or use `agent_call` if you need mid-turn capability dispatch), no streaming (workflows are batch), no citations (chain `rag_retrieve` before and interpolate). All additive in v2 without breaking the public contract.

The `tpl-inbound-conversation-handler` template ([source](../../prisma/seeds/data/templates/inbound-conversation-handler.ts)) is the canonical two-step shape: `chat_turn` → `tool_call(send_message_to_channel)`. Covered end-to-end by [`tests/integration/orchestration/inbound-chat-turn-loop.test.ts`](../../tests/integration/orchestration/inbound-chat-turn-loop.test.ts) which asserts the cross-execution memory loop with a stateful in-memory Prisma mock.

### Capability `isIdempotent` opt-out

When a capability is naturally safe to re-run (a pure read, an upsert keyed on stable input, a stateless calculation), set `isIdempotent: true` on the `AiCapability` row to skip the dispatch cache:

```typescript
// Example: a "search-knowledge" capability that returns the same result
// for the same query — no harm in re-running, no need to record dispatch.
await prisma.aiCapability.update({
  where: { slug: 'search-knowledge' },
  data: { isIdempotent: true },
});
```

The default is `false` — the conservative assumption is that capabilities have side effects, so a re-drive must consult the cache. Only flip the flag for capabilities whose destination handles re-runs by construction.

### The lookup → fire → record contract

```typescript
import {
  buildIdempotencyKey,
  lookupDispatch,
  recordDispatch,
} from '@/lib/orchestration/engine/dispatch-cache';

const cacheKey = buildIdempotencyKey({ executionId: ctx.executionId, stepId: step.id });
let cached: StepResult | null = null;
try {
  cached = await lookupDispatch<StepResult>(cacheKey);
} catch (err) {
  // Treat lookup failures as a cache miss (warn-and-continue) — symmetric with
  // the post-fire recordDispatch error posture below.
  ctx.logger.warn('dispatch cache lookup failed; treating as miss', { ... });
}
if (cached !== null) {
  return cached; // skip the side effect entirely
}

// Fire the side effect (HTTP call, send email, dispatch capability, ...)
const stepResult = await fireSideEffect();

try {
  // recordDispatch derives the idempotency key from the parts internally —
  // callers pass executionId/stepId/turnIndex (DispatchKeyParts), never the
  // pre-built key string. This eliminates the parallel-parameter drift class
  // where lookup and record could disagree.
  await recordDispatch({
    executionId: ctx.executionId,
    stepId: step.id,
    result: stepResult,
  });
} catch (err) {
  // P2002 is handled inside recordDispatch (returns false). Other DB errors are non-fatal —
  // log and continue; the re-drive's cache miss will re-fire (the cooperative remote's
  // Idempotency-Key honour is the second layer of dedup for HTTP).
  ctx.logger.warn('failed to record dispatch; re-drive may re-fire side effect', { ... });
}
return stepResult;
```

`recordDispatch` returns `boolean`: `true` on insert, `false` on the P2002 unique-constraint violation. A `false` return means another host won the race (the brief window between the orphan sweep claiming a row and the original host's heartbeat noticing it lost the lease — see [`engine.md`](./engine.md#recovery-model)). All three side-effecting executors deliberately discard the boolean: the loser of the dispatch-row race is by definition the loser of the lease race, and PR 1's lease-loss model cancels the loser's terminal events on the next checkpoint write. The loser's in-flight result is computed but never observed downstream, so re-reading the winner's cached result would be wasted work.

Catching P2002 explicitly avoids the read-then-write race a `findUnique` + `create` pattern would introduce.

## Extending the validator

If a new step type (`WorkflowStep.type`) carries required config, add the check at the per-type-config pass in `validator.ts`. Rules:

- Add a new `code` variant to the `WorkflowValidationError['code']` union.
- Update the error-codes table above — this doc is the source of truth for error rendering.
- Add a unit test in `tests/unit/lib/orchestration/workflows/validator.test.ts` that asserts on the new `code`, not on the message.
- Never make the validator read from the DB or call `process.env`. If a check needs external data, it belongs in the engine, not the validator.

## Reasoning effort on step configs

An `llm_call` step also accepts `stopSequences`, `topP`, `verbosity`, `parallelToolCalls` and `serviceTier` (`modelParamFields` in `lib/validations/orchestration.ts`), with the same meaning and per-model dropping as on an agent; other step types don't take them yet — adding one is that spread plus `<ModelParamsFields>` in its editor and `modelParams` on its `runLlmCall`.

Every step config that already exposes `temperature` / `maxTokens` also accepts an optional `reasoningEffort` (`'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null`). The runtime forwards it into `LlmOptions.reasoningEffort` when the executor calls `runLlmCall`. See [`llm-providers.md` § Reasoning-effort knob](./llm-providers.md) for the per-provider wire mapping.

| Step type      | What it controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `llm`          | The single LLM call this step issues                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `route_llm`    | The classification LLM call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `reflect`      | All critique / revision LLM calls in the loop                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `plan`         | The planning LLM call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `guard`        | Only when `mode: 'llm'` — the rule-check LLM call. `mode: 'regex'` and `mode: 'schema'` ignore the field (no LLM call).                                                                                                                                                                                                                                                                                                                                                                                      |
| `evaluate`     | The scoring LLM call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `judge_call`   | The judge agent's LLM call (forwarded via `agent.reasoningEffort` since the judge is a real `AiAgent`; the step doesn't override).                                                                                                                                                                                                                                                                                                                                                                           |
| `supervisor`   | Every LLM call the supervisor makes (judge, citation validator, rescoring). No per-call carve-out.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agent_call`   | **Overrides the called agent's own `reasoningEffort`** for THIS step only. Falls back to the agent column if unset.                                                                                                                                                                                                                                                                                                                                                                                          |
| `orchestrator` | The **planner LLM only**. Delegated agents continue to use their own `AiAgent.reasoningEffort`. By design — see `orchestratorConfigSchema`. The trace row's headline `model` / `provider` / `requestParams` reflects the planner too, not whichever delegation ran last: the orchestrator tags planner entries `source: 'planner'` and post-tags delegation entries `source: 'delegation'`, and `rollupTelemetry()` prefers the last planner entry when any are present. Token totals still sum across both. |

Honoured only by reasoning-capable models (OpenAI o-series / gpt-5, Anthropic Claude 4 thinking models). Dropped silently on others. Caller intent is recorded on the trace's `LlmRequestParamsSnapshot.reasoningEffort` either way, so a misconfigured step shows up in the execution detail view's request-envelope line.

The admin UI surfaces this via `<ReasoningEffortSelect />` (one shared component at `components/admin/orchestration/reasoning-effort-select.tsx`) so the Select copy and help text stay aligned across the eight step-config panels plus the agent form.

## `guard` modes

The `guard` step supports three validation modes; `config.mode` picks between them.

| Mode     | What runs                                                                                                                                     | Cost                   | Use for                                                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| `llm`    | An LLM judges `config.rules` against `ctx.inputData` and returns `PASS` / `FAIL`.                                                             | One LLM call per check | Fuzzy quality judgments — tone, on-topic, plausibility.                                |
| `regex`  | `new RegExp(config.rules, 'i').test(JSON.stringify(ctx.inputData))`.                                                                          | Zero                   | Simple substring / pattern matches against the workflow input.                         |
| `schema` | Looks up `config.schemaName` in the schema registry and runs `.safeParse(...)` on `ctx.stepOutputs[config.inputStepId]` (or `ctx.inputData`). | Zero, deterministic    | Closed-set / shape checks — enum membership, required fields, array-of-allowed-values. |

Schema mode is the deterministic alternative to LLM-mode for structural checks where LLM mode hallucinates (the provider-model-audit `validate_proposals` guard logged three such hallucinations on enum membership before this mode existed). The schema registry (`lib/orchestration/schemas/registry.ts`) maps stable string slugs to Zod schemas; feature modules register their schemas at module load via `registerSchema(name, schema)`. The audit workflow ships one such module at `lib/orchestration/schemas/audit-proposals.ts` that registers `audit-proposals` for its compound `validate_proposals` guard; downstream forks add their own feature-scoped modules and import them on app start (the schemas barrel at `lib/orchestration/schemas/index.ts` is the canonical place to wire new ones in).

On schema parse failure the guard's output carries:

- `passed: false`, `verdict: 'fail'`, and a `reason` naming every issue: `'Schema validation failed at <path>: <message>'` for one, or `'Schema validation failed with N issues:'` followed by one `- <path>: <message>` line per issue for several (50 at most, shared out across the issues' first path segment — the producing step, under `inputStepIds` — so one step's flood cannot hide another's; then `- …and K more`). The reason is what a retry back-edge hands the producer as `{{vars.__retryContext.failureReason}}`, and what a crash-resume rebuilds it from, so it carries the whole list; until t-1076 it named only the first issue.
- `issues`: the full Zod `ZodIssue[]` array — interpolate `{{guard.output.issues}}` into a downstream retry's prompt for precise field-level feedback

Typed `ExecutorError` codes:

- `missing_schema_name` — `mode: 'schema'` with no `schemaName` set
- `schema_not_found` — `schemaName` references an unregistered slug
- `input_step_not_found` — `inputStepId` references a step that has not completed before this guard runs

## Step output conventions

Step outputs are typed as `unknown` — the engine only requires that what a step emits is JSON-serialisable. Two opt-in conventions sit on top:

- **`output.sources` → provenance.** When an LLM/agent step's output carries a `sources: ProvenanceItem[]` array matching the contract in [`provenance.md`](./provenance.md), the engine lifts it onto the trace entry's typed `provenance` field. The structured approval UI and the trace viewer surface it as colour-coded pills. Authors enforce attribution via the `provenanceRequiredRule()` helper inlined into a `guard` step's rules. First adopter: the [provider-model-audit](../../prisma/seeds/data/templates/provider-model-audit.ts) template.

## Related

- [`engine.md`](./engine.md) — Runtime orchestration engine, executors, events
- [`provenance.md`](./provenance.md) — Step-level source attribution
- [`admin-api.md`](./admin-api.md) — Workflow CRUD + `/validate` + live executions
- [`overview.md`](./overview.md) — Orchestration module layout
- `lib/orchestration/workflows/validator.ts` — Implementation
- `types/orchestration.ts` — `WorkflowDefinition`, `WorkflowStep`, `ConditionalEdge`, `KNOWN_STEP_TYPES`, `ExecutionEvent`, `ExecutionTraceEntry`
- `lib/validations/orchestration.ts` — `createWorkflowSchema`, `updateWorkflowSchema`, `executeWorkflowBodySchema`
