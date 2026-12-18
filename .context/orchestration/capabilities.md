# Capability Dispatcher

Platform-agnostic runtime that lets an agent call tools — search the knowledge base, look up a pattern, estimate a workflow's cost, and any future registered capability. Implemented in `lib/orchestration/capabilities/`.

The dispatcher is the layer between the LLM's `tool_use` message and the concrete service call. Without it, agents can only produce text. With it, admins can toggle activation, rate limits, and approval gates on `AiCapability` rows without a redeploy.

## Quick Start

```typescript
import {
  capabilityDispatcher,
  registerBuiltInCapabilities,
} from '@/lib/orchestration/capabilities';

// Wire the built-in handlers into the dispatcher. Idempotent.
registerBuiltInCapabilities();

// Dispatch a tool call.
const result = await capabilityDispatcher.dispatch(
  'estimate_workflow_cost',
  { description: 'Summarise 10 docs', estimated_steps: 10, model_tier: 'mid' },
  { userId: 'user-1', agentId: 'agent-1' }
);

if (result.success) {
  logger.info('capability result', { data: result.data });
} else {
  logger.error('capability error', {
    code: result.error?.code,
    message: result.error?.message,
  });
}
```

Every outcome is a `CapabilityResult` — the dispatcher never throws at its boundary.

## Public Surface

Everything is exported from `@/lib/orchestration/capabilities`:

| Export                         | Kind      | Purpose                                                                                                                                                |
| ------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `capabilityDispatcher`         | singleton | `register`, `dispatch`, `loadFromDatabase`, `getRegistryEntry`, `getHandler`, `has`, `clearCache`                                                      |
| `workflowAgentId`              | function  | Mint the synthetic `agentId` a workflow's `tool_call` steps dispatch under. Use this rather than re-inlining the template (#528)                       |
| `isWorkflowAgentId`            | function  | True when an `agentId` is a workflow label rather than a real `AiAgent.id`                                                                             |
| `WORKFLOW_AGENT_ID_PREFIX`     | const     | The `workflow:` prefix itself, for a fork that needs to match on it directly                                                                           |
| `registerBuiltInCapabilities`  | function  | Idempotent wiring of the built-in handlers; also runs the app auto-init + flush                                                                        |
| `registerAppCapability`        | function  | Add one app/fork capability (extends `BaseCapability`); optional `{ slug?, guard? }`; idempotent by key                                                |
| `registerAppCapabilities`      | function  | Flush app-registered capabilities into the dispatcher (called by `registerBuiltInCapabilities`)                                                        |
| `getCapabilityDefinitions`     | function  | Returns the function definitions an LLM should see for a given agent (strict allow-list); advertises each tool under its **slug** (#509)               |
| `BaseCapability`               | class     | Abstract parent with `validate`, `success`, `error` helpers                                                                                            |
| `CapabilityValidationError`    | class     | Thrown by `validate` on bad args; dispatcher maps to `invalid_args`                                                                                    |
| `CapabilityResult`             | type      | `{ success, data?, error?, skipFollowup? }`                                                                                                            |
| `CapabilityContext`            | type      | `{ userId, agentId, conversationId?, workflowExecutionId?, stepId?, stepAttempt?, stepAttemptId?, entityContext?, scope?, customConfig?, isEnabled? }` |
| `CapabilityFunctionDefinition` | type      | OpenAI-compatible function schema stored in `AiCapability.functionDefinition`                                                                          |
| `CapabilityRegistryEntry`      | type      | Merged view of the `AiCapability` row loaded by the dispatcher                                                                                         |
| `AgentCapabilityBinding`       | type      | Per-agent override, merged `AiAgentCapability` + `AiCapability`                                                                                        |
| `CapabilityRegisterOptions`    | type      | Optional 2nd arg to `register` / `registerAppCapability`: `{ slug?, guard? }` (fork seam)                                                              |
| `CapabilityGuard`              | type      | `(context) => { allow, reason? } \| Promise<…>` — pre-execute dispatch gate                                                                            |
| `CapabilityGuardDecision`      | type      | `{ allow: boolean; reason?: string }` returned by a `CapabilityGuard`                                                                                  |

Built-in capability classes (`SearchKnowledgeCapability`, `GetPatternDetailCapability`, `EstimateCostCapability`, `ReadUserMemoryCapability`, `WriteUserMemoryCapability`, `EscalateToHumanCapability`, `ApplyAuditChangesCapability`, `AddProviderModelsCapability`, `DeactivateProviderModelsCapability`, `CallExternalApiCapability`, `RunWorkflowCapability`, `UploadToStorageCapability`) are **not** re-exported — callers go through the dispatcher.

### App-contributed capabilities (forks)

Apps/forks add their own tools without editing `registerBuiltInCapabilities()`. Put `registerAppCapability(new YourTool())` calls in the auto-wired **`lib/app/capabilities.ts`** → `initAppCapabilities()`:

```typescript
// lib/app/capabilities.ts — called once by registerBuiltInCapabilities() before the first dispatch
import { registerAppCapability } from '@/lib/orchestration/capabilities';
import { LookupOrderCapability } from '@/lib/app/capabilities/lookup-order'; // your BaseCapability subclass

export function initAppCapabilities(): void {
  registerAppCapability(new LookupOrderCapability());
}
```

`registerBuiltInCapabilities()` (already on the lazy path every dispatch caller hits) runs `initAppCapabilities()` once in the **server route-handler runtime**, then flushes — so your capability is in the dispatcher before any agent resolves its tools. Registration is idempotent by slug.

**One bad capability does not take the others with it.** The flush calls `capabilityDispatcher.register()` per entry inside a `try`. That call throws on an authoring mistake — `processesPii = true` with no `redactProvenance()` override — and it throws mid-loop, so before #633 one misdeclared capability at position 12 of 28 left 11 registered, 16 never reached, and every dispatch path throwing. Now the failing one is named in the log (`an app capability failed to register — skipping it`, with its slug) and skipped, and the rest register normally.

**One case is not a clean skip, and this is the page to read before relying on it.** `register(cap, { slug })` mounts a capability over an _existing_ slug — that is the seam for replacing a built-in, optionally with a `guard` to gate it. If **that** registration is the one that fails, the handler it was replacing stays live, **without your guard**, and the log says so rather than saying "skipping it". It is not undone, because the only lever would be dropping the existing handler, which removes the capability from every agent in the deployment. So: if you override a built-in slug in order to restrict it, do not also misdeclare `processesPii` on that same class — the two together are what produce an un-gated built-in. See [Fork Init Seams](../architecture/fork-init-seams.md).

**A throwing `initAppCapabilities()` itself is different, and deliberately louder.** It is latched before it runs (so it is not re-tried on every dispatch), the pending registrations are rolled back, and then it is **re-raised on every call** rather than degrading the way the other fork seams do. Rollback means an init throw costs you your entire capability set, not one entry — and an agent missing its whole toolset does not go quiet, it answers from its own weights with nothing marking the gap. Core cannot isolate inside your init, because it is a bare sequence of statements and `new YourTool()` throwing aborts the whole function before core sees anything: if your init can fail, guard it. Full contract in [Fork Init Seams](../architecture/fork-init-seams.md). `lib/app/capabilities.ts` is one of the `lib/app/` auto-wired bootstrap files; see [Building on Sunrise → §4](../../CUSTOMIZATION.md#4-configuration--environment--the-libapp-surface) for the full set and the per-runtime rationale.

> **Every path that dispatches must call it first.** The registry is a `globalThis`-backed singleton (#462), so a registration made in one module realm is visible from all of them — but the _trigger_ is lazy, guarded by module-scoped booleans, so the shared map is only populated once something calls the initialiser. All four callers below do — but `executors/tool-call.ts` did not until #537. It dispatched straight in, and on a process that had served no HTTP request — precisely an overnight-quiet server running a 03:15 scheduled workflow — the map was empty and the step failed `unknown_capability` naming a slug that was registered fine. Under load the bug hides, and no unit suite sees it because tests register explicitly in setup. If you add a dispatch path, call `registerBuiltInCapabilities()` at the top of it.

| Dispatch path                    | Reached by                                                  |
| -------------------------------- | ----------------------------------------------------------- |
| `chat/streaming-handler.ts`      | HTTP request                                                |
| `mcp/tool-registry.ts`           | HTTP request                                                |
| `engine/executors/agent-call.ts` | HTTP request **or a scheduler tick** (an `agent_call` step) |
| `engine/executors/tool-call.ts`  | HTTP request **or a scheduler tick** (a `tool_call` step)   |

Both engine executors can run cold — anything the scheduler starts reaches them without an HTTP request first. `agent-call.ts` happened to already register; `tool-call.ts` did not, and that asymmetry is the whole of #537.

Like every built-in, an app capability still needs an active `AiCapability` row (and a per-agent `AiAgentCapability` binding) before an LLM will _see_ it — `getCapabilityDefinitions` cross-checks the DB against the in-memory dispatcher.

#### Registration options: `slug` override + `guard` (fork seam)

`register(capability, options?)` and `registerAppCapability(capability, options?)` accept an optional `{ slug?, guard? }`. Both fields are opt-in; the no-options call is byte-for-byte the previous behaviour. Together they let a fork mount and gate a capability **without wrapping it** — a wrapper would have defeated the PII-redaction own-property check in `register()` (see [PII redaction obligation](#pii-redaction-obligation)), so both are needed together to keep that guard inspecting the real subclass.

```typescript
export function initAppCapabilities(): void {
  registerAppCapability(new LookupOrderCapability(), {
    slug: 'billing:lookup_order', // handler key + guard key
    // Refuse to run unless the caller scoped the dispatch to this module.
    guard: (ctx) =>
      ctx.scope?.module === 'billing'
        ? { allow: true }
        : { allow: false, reason: 'not in billing scope' },
  });
}
```

- **`slug`** overrides the in-memory handler key (defaults to `capability.slug`).
  **⚠️ Second hard contract (#509): a namespaced slug is not advertisable to an LLM.** The slug _is_ the tool name a model sees — `getCapabilityDefinitions` sets `name` from it, because dispatch resolves the emitted name back as a slug. Provider tool names must match `^[a-zA-Z0-9_-]{1,64}$`, so `billing:lookup_order` cannot be one, and a capability whose slug fails that charset is **dropped from the agent's toolset with a warning** rather than sent to the provider — a malformed tool name fails the entire request, not just the call. Such a capability was never reachable from chat regardless (no valid tool name can resolve to a namespaced slug); **MCP is its supported surface**, since `mcp/tool-registry.ts` advertises `customName` and resolves it back to the slug before dispatch. Use an underscore-or-hyphen slug for anything an agent should call directly.
  **⚠️ Hard contract:** the override slug must correspond to an **active `AiCapability` row**. Every downstream gate — registry lookup (step 3), quarantine, per-agent binding, rate limit — looks the DB up by this same slug. An override with no active row dies at `capability_inactive` **before the handler or guard ever runs**. Forks whose module system creates the namespaced rows satisfy this automatically; a bare override with no matching row will silently never dispatch.
- **`scopedBy`** declares which scope keys bind this capability's parameters; see [The scope binding](#the-scope-binding-scopedby-dispatch-steps-4b--7a).
- **`guard`** is an async-capable predicate run as dispatch step 4a (after the per-agent binding, before the rate limiter). It reads the generic [`CapabilityContext.scope`](#dispatch-scope-carrier-capabilitycontextscope) carrier — core names no keys. `{ allow: false }` → `capability_guard_denied`; a guard that throws **fails closed** (denied + logged). Keyed by the same registration key as the handler, so a `slug` override guards the override key.

Re-registering the same key **replaces the handler, its guard and its `scopedBy` binding together** — a re-registration without one drops any the prior registration left on that key. That matters for the binding in particular: a capability must not stay silently scoped after its author removed the declaration, and `dispatcher.test.ts` pins it.

### Dispatch scope carrier (`CapabilityContext.scope`)

`CapabilityContext.scope?: Record<string, string>` is a free-form, optional string map the dispatcher's caller can populate. It is **generic by design** — core names no keys and no built-in capability reads it; the dispatcher passes it verbatim into `execute()`. A fork uses it to let a capability refuse to run outside its intended scope (e.g. a `module` slug). In vanilla Sunrise the chat handler threads it from `ChatRequest.scope` into the dispatch context, so it stays `undefined` and inert unless a caller sets it.

**Four callers build a dispatch context that carries it**, and each answers the authority question by spreading one of two helpers from `lib/orchestration/scope.ts`: `platformScope()` for a carrier the platform wrote — `mcp/tool-registry.ts` (an `McpApiKey.scope`) and the two workflow executors, `engine/executors/tool-call.ts` and `agent-call.ts` (a persisted `AiWorkflow*.scope`) — and `hintScope()` for `chat/streaming-handler.ts`, whose `scope` arrives from an untrusted consumer request body.

**The pair must travel together, and once did not.** The flag was set on the workflow engine's own `ExecutionContext` while the `CapabilityContext` was built two files away in the executors, which forwarded the values and nothing else — so the binding armed for MCP and for nothing else, while this page, the CHANGELOG and a roster test all said three carriers were wired. The helpers exist so a caller cannot supply the carrier without answering the question; `tests/unit/lib/orchestration/scope-authority.test.ts` derives the roster from `lib/` and fails on a site it cannot classify.

#### The scope binding (`scopedBy`, dispatch steps 4b + 7a)

Delivering the carrier to `execute()` is only half of what a persisted scope is for. The other half is making it **bind** the arguments, so a scoped caller can omit the scoped parameter and cannot act outside its scope by naming a different one. Before this, every scoped capability consumed the carrier by hand — or a fork patched the dispatch path (#586).

A capability **declares** the binding at registration:

```ts
registerAppCapability(new GetProjectCapability(), { scopedBy: 'projectId' });
```

That says: the scope key `projectId` binds to the parameter `projectId`. Then, on every dispatch where **both** conditions hold — the capability declared a binding, **and** the caller's scope is one the platform wrote (`CapabilityContext.scopeIsAuthoritative`) — the dispatcher:

- **fills** the argument at step 4b when the caller omitted it (missing, `null` or `''`);
- **refuses** with `{ code: 'scope_conflict' }` when the caller named a different value;
- **re-asserts** at step 7a on the **validated** args, requiring each pinned key to be _present and equal_, and refusing with `{ code: 'scope_unenforceable' }` when it is gone or the args cannot be read.

Both conditions default to off, so a mistake in either direction loses the binding rather than gaining one.

##### Why it is declared and not inferred

The first design read the binding out of the capability's published `functionDefinition.parameters` and armed itself whenever a scope map was present. Three review rounds found four separate ways that was wrong, and they are worth keeping because each is a general trap:

|                                   | what went wrong                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wrong point in the pipeline**   | The fold ran before `handler.validate()`, and validation is a Zod _pipeline_, not a filter. Three built-ins wrap their schema in `z.preprocess(unwrapApprovalPayload, …)`, which merges an `approvalPayload` object **over** the top level — so a caller hiding `{projectId:'B'}` there took the fill-if-absent path (no conflict; the top-level key was absent) and the preprocess then replaced the pin. |
| **Verified an unreadable object** | The fail-closed gate was `typeof === 'object'`, which is true of a `Map`, a `URLSearchParams` and every class instance — all of which answer `hasOwnProperty` with `false`. It looked, saw nothing, and reported the invariant held while `execute` read the caller's value out of a getter.                                                                                                               |
| **A pin could be silently eaten** | `z.object()` strips unknown keys, and `functionDefinition` is admin-editable JSON that need not agree with the Zod schema. A row declaring `projectId` against a schema that does not accept it dispatched with the discriminator **absent**, under a boundary reporting success.                                                                                                                          |
| **Armed on an untrusted carrier** | `POST /api/v1/chat/stream` accepts `scope` from the request body. Arming on presence alone meant an end user posting `scope: {"priority":"high"}` set the urgency of every `escalate_to_human` call, and `{"reason":"x"}` disabled the capability outright.                                                                                                                                                |

Declaring the binding removes the guess. `parameters` is not consulted at all, so the admin-editable JSON can no longer disagree with the code; and "this tool is scoped" stops being answered by "a scope map exists".

It also makes the gaps visible. Measured against the fork that asked for this: the inferred design covered 19 of its 29 capabilities and **none** of its nine `featureId`-keyed writes, with nothing to say which were which. Under `scopedBy` those nine are a decision someone has to make out loud.

##### What the binding does not cover

Only **top-level own properties** are inspected. A capability that resolves its scope from a child id (`{ featureId }` → the feature's project) is not enforced here and **must not** declare `scopedBy` for it — that check belongs in `execute()`, or in a [`guard`](#app-contributed-capabilities-forks), which sees the context but not the args.

Two more properties, each a bug the tests now pin:

- **Comparison is strict and never coerces.** A `projectId` of `5` is not the scope's `"5"`, and `{ toString: () => 'p1' }` is not `'p1'` — coercing would let any caller satisfy a tenant check.
- **A conflict on any key refuses the whole call.** Filling some keys while refusing others would dispatch a partially-scoped call.

A declared key the caller's scope does **not** pin is left alone and logged: an unscoped service key is a deliberate configuration (`McpApiKey.scope = NULL` means system-wide), so it is not refused — but the difference between "enforced" and "not" is never silent.

The rules live in [`lib/orchestration/scope.ts`](../../lib/orchestration/scope.ts) (`foldScopeIntoArgs` and `assertScopeHeld`, both pure) — the same module that owns the validate-on-read guard for the persisted columns.

### Workflow attribution (`CapabilityContext.workflowExecutionId`)

`CapabilityContext.workflowExecutionId?: string` is set by the `tool_call` **and** `agent_call` executors from `ctx.executionId`, and is how a capability dispatched by a workflow gets attributed on its cost row.

It exists because **`agentId` cannot do that job for a workflow.** The label the executor dispatches under is not an `AiAgent.id`, and `AiCostLog.agentId` is a foreign key to one — so writing it there was rejected with P2003 (`ai_cost_log_agentId_fkey`). `logCost` swallows that rejection into an error log and returns `null`, so the symptom was not a crash but an error line per step and a **missing** cost row: the Costs page's per-tool breakdown reported zero for every capability a workflow ran.

Dispatch step 9 therefore writes `agentId` only when it is a real agent, and `workflowExecutionId` otherwise. That FK is satisfied — the `AiWorkflowExecution` row exists before any step runs.

**Where the row then shows up.** It persists, is queryable by execution, is counted by the per-capability stats route (which filters on `operation: 'tool_call'` and `metadata.slug`), **and** appears against its step in the execution detail and live cost panels — because `CapabilityContext.costLogMetadata` carries a `stepId`, which is what both readers filter on (`if (!stepId) continue;`). Before #600 the dispatcher wrote `{ slug, success }` only, so every row was dropped by both panels.

`agent_call` dispatches carry `workflowExecutionId` too. Until #600 only `tool_call` did, and the asymmetry sat inside one file: the `agent_call` executor's own LLM `logCost` set it while the capability dispatch beside it did not, so a tool an agent invoked mid-workflow recorded an `agentId` and a null execution link and never appeared against the run.

### Step and attempt (`CapabilityContext.stepId`, `stepAttempt`, `stepAttemptId`)

Beside `workflowExecutionId`, the `tool_call` and `agent_call` executors set `stepId` (the `WorkflowStep.id` the dispatch came from), `stepAttempt` (0 for the first attempt, 1 for the first retry under `errorStrategy: 'retry'`, and so on) and `stepAttemptId`. Without them every attempt of a step dispatched with the same identity, so a capability that keeps per-attempt state — a read budget, a scratchpad — could not tell a retry from the first try (#1143; HCE Hub's Triage agent read budget was the case).

**Key per-attempt state on `stepAttemptId`.** The engine mints a new id every time it runs a step's executor: each retry, each visit a loop or bounded-retry edge brings the walk back for, an operator's retry-step, each branch of a `parallel` step, and each `orchestrator` delegation. No two attempts share one, by construction — the number restarts at 0 on each of those, which is why an earlier design that keyed on counters kept finding new paths where they repeated. Treat the id as opaque: compare it, don't parse it. `stepAttempt` stays for a capability that wants to know which retry it is on.

**A crash-resume continues the attempt it stopped in**, because it replays that attempt's saved turns: it keeps the attempt's number, its id and its retry count (the stored `AiWorkflowRunningStep.attempt` / `attemptId`), so a resumed step gets no fresh set of retries. That reuse is the one deliberate exception to "a new id per run", and it is decided in one place: only for a step the saved walk position says was running alone and had not finished. A row that outlived a finished step is a finished visit, and the step's next visit is a new attempt. The next attempt's number and id are recorded before the retry backoff, so a crash during the wait resumes into it. Parallel branches are re-run from scratch on resume, as new attempts. All three fields are absent outside a workflow.

**`orchestrator` delegations** dispatch through `agent_call` under a synthetic step id, `<step>_delegate_<agentSlug>`, with the orchestrator's attempt number, and each delegation gets its own `stepAttemptId` — delegations to one agent repeat across planner rounds and run concurrently within one. The id is derived from the orchestrator's attempt id, the round and the delegation's place in it, so when a crash-resume continues the orchestrator's attempt, each delegation it re-runs comes back under the same id.

### The metadata carrier (`CapabilityContext.costLogMetadata`)

`CapabilityContext.costLogMetadata?: Record<string, unknown>` is merged into the dispatcher's cost-row metadata **under** its own keys:

```ts
metadata: { ...(context.costLogMetadata ?? {}), slug, success: result.success }
```

Spread order is the guarantee, not a style choice. The per-capability stats route groups on `metadata.slug`, so a caller able to set it could attribute its spend to another capability, and one able to set `success` could hide its failures from the same breakdown. The executors apply the same rule one level up — `{ ...ctx.costLogMetadata, stepId: step.id }` — so a run cannot misattribute its own rows to a different step.

Two things ride on the carrier:

- **`stepId`**, so the row is visible per-step in the execution UI.
- **Evaluation tags.** An evaluation run stamps `{ evaluationRunId, role }` onto `ExecuteOptions.costLogMetadata`; without a carrier those tags stopped at the capability boundary and evaluation spend that ran through a tool was untagged.

**Every boundary where cost context enters a new cost-logging scope must forward the carrier.** Not just capability dispatch — the first version of this rule said "dispatch sites" and review found two more boundaries it therefore could not see. The roster, derived rather than remembered:

| Boundary                                                           | Forwards                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `engine/executors/tool-call.ts` → dispatch                         | `{ ...ctx.costLogMetadata, stepId: step.id }`                                        |
| `engine/executors/agent-call.ts` → dispatch                        | `{ ...ctx.costLogMetadata, stepId: step.id }`                                        |
| `engine/executors/judge-call.ts` → `driveJudgeAgent`               | `ctx.costLogMetadata` — the judge logs through the **chat handler**, not an executor |
| `engine/llm-runner.ts` → `logCost`                                 | `{ ...ctx.costLogMetadata, stepId }`                                                 |
| `chat/streaming-handler.ts` → dispatch                             | `request.costLogMetadata` — no `stepId`; a chat turn is not a workflow step          |
| `capabilities/built-in/run-workflow.ts` → child `ExecuteOptions`   | `context.costLogMetadata`, so a nested run inherits the tags                         |
| `capabilities/built-in/send-message-to-channel.ts` → own `logCost` | `context.costLogMetadata`, plus the workflow-label guard                             |
| `mcp/tool-registry.ts` → dispatch                                  | nothing, correctly: an MCP call has no execution or evaluation context               |
| `chat/streaming-handler.ts` → `summarizeMessages`                  | `agent.id` + `conversation.id` — the only caller holding real ids (#654)             |
| `capabilities/built-in/search-knowledge.ts` → `embedText`          | `context.costLogMetadata`, plus the workflow-label guard (#654)                      |
| `engine/executors/rag-retrieve.ts` → `searchKnowledge`             | `{ ...ctx.costLogMetadata, stepId: step.id }` + `ctx.executionId` (#654)             |

Every one of these except the MCP row was missing the carrier when #600 started. Do not reason from how many there are — reason from the question, which is _"does anything in scope here carry `costLogMetadata`?"_ If you add a boundary, the answer is usually yes.

**What this roster is NOT.** It covers boundaries where a carrier is _in
scope_ and must be passed on. It is not a list of everywhere cost is logged, and
reading it as one is a mistake an earlier draft invited by calling itself
"derived rather than remembered".

**The two sinks this table used to list as open are closed (#654).** The
rolling summariser was worse than unattributed: it wrote `agentId: 'system'` and
`conversationId: 'summary'` — literal strings into columns that are real foreign
keys — so every insert violated both, `logCost` swallowed the P2003, and the row
was **never written at all**. It now takes `agent.id` and `conversation.id` from
the chat handler, the one caller that holds them. The knowledge-search query
embedding was genuinely unattributed — the row persisted, belonging to nothing —
and `embedText`/`embedBatch` now take an `EmbeddingAttribution` that the
capability and the `rag_retrieve` executor fill in.

**What is still deliberately unattributed**, and why:

| Sink                                                   | What it logs                        | Why nothing tags it                                                                                                                                                                                                                                   |
| ------------------------------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `knowledge/embedder.ts` via ingestion/seeding/chunking | the per-document embedding batch    | those callers pass metadata only. No agent or conversation exists behind an upload, and the user who does (`AiKnowledgeDocument.uploadedBy`) is acting on the org's behalf, not their own — see the note below. Tagged `metadata.kind` + `documentId` |
| `knowledge/keyword-enricher.ts`                        | post-upload BM25 keyword generation | same: runs against a document, from the admin UI, with no turn or execution in scope                                                                                                                                                                  |
| `knowledge/seeder.ts`, `knowledge/semantic-chunker.ts` | backfill and chunking embeddings    | operator-triggered maintenance, not work done on anyone's behalf. Tagged `metadata.kind`                                                                                                                                                              |
| `chat/message-embedder.ts` backfill path only          | re-embedding older messages         | the live chat path DOES attribute (agent + conversation + user); the backfill has none in scope                                                                                                                                                       |
| any embed-widget turn, for `userId` only               | the visitor's chat spend            | an embed visitor is a synthetic `embed_<hash>`, not a `User` row. Agent + conversation still tag it                                                                                                                                                   |

Most of these are a limit of the domain, not a missing line: there is no row to
point a foreign key at. `metadata.kind` is what makes them separable in
reporting.

**Ingestion is the exception, and it is a judgement rather than a limit** — a
`User` _is_ available there (`AiKnowledgeDocument.uploadedBy`), so leaving
`userId` unset is a choice that has to be defended. It is defended on the same
line the subject-export manifest draws between `export` and `attribution`: a
knowledge document is **org config**, and an admin uploading a corpus is doing
the organisation's work, not incurring personal usage. Attributing it would put
org-wide corpus spend inside one person's Art. 15 export and make whoever loaded
the biggest document look like the platform's heaviest user — both of which
misdescribe what happened. The rule that follows: **attribute spend to a person
when they are the one who asked for the work, not merely when a `User` id is in
scope.** A chat turn, a knowledge search and an MCP resource read are somebody
asking; an upload, a seed and a re-chunk are the org maintaining itself.

**The rule these three bugs share, and the guard for it.**
`AiCostLog.agentId`, `.conversationId`, `.workflowExecutionId` and `.userId` are
all foreign keys, so at every call site the only two safe values are **a real row
id** or **nothing**. A placeholder is rejected with P2003, and because `logCost`
catches it and every caller `void`s the promise, the failure is a row that
quietly never existed. `tests/unit/lib/orchestration/llm/cost-log-fk-attribution.test.ts`
derives every `logCost` call site in the tree and compares what each writes into
those columns against a written allowlist — so a further instance cannot be added
without someone stating why its value is a row id.

`userId` was added last and immediately proved the point. Wiring the chat
handler's `request.userId` into it looked obviously correct, but that one handler
serves the admin, consumer **and** embed routes, and the embed route passes the
synthetic `embed_<hash>` visitor id from `resolveEmbedToken` — no `User` row
behind it, so the row would be rejected and discarded on write. It was caught by
adding the column to the guard, not by review, which is the argument for
extending that roster the moment a foreign key appears rather than after the
first incident on it.

**It became load-bearing with [#705](https://github.com/human-centric-engineering/sunrise/issues/705)
(t-765).** Until then no embed turn reached `logCost`: the conversation-create
wrote the visitor id into `AiConversation.userId`, a foreign key to `user` too,
and the first message failed there. A visitor's conversation is now owned
through `embedVisitorId` with no `userId`, so every embed turn logs cost, and
this guard is what keeps those rows. `isEmbedUserId` (`lib/embed/auth.ts`) is the predicate,
and it sits next to the mint so the prefix has one definition; `userIdForUserRef`
beside it reduces a visitor to `null`, and the chat handler uses it for every
cost row.

That guard reads `logCost` call sites, and **a value can also reach a foreign key
one hop away**, through a function that accepts an attribution and forwards it.
Measured, not assumed: deleting the workflow-label guard in
`search-knowledge.ts` — reintroducing #600 exactly — leaves the roster entirely
green. Each forwarding hop carries its own behavioural test instead; the guard's
docblock names them.

**Known exception: the judge path.** `judge_call` forwards the carrier, so an
evaluation run's tags reach the judge's row — but that row is written by the
streaming chat handler, which sets neither `workflowExecutionId` nor `stepId`.
The judge's spend therefore does not appear against its step in the execution
panels, and `loadPastRuns` cannot attribute it. The step total stays correct
because `StepResult.costUsd` carries it. Fixing this means the chat handler
accepting an execution link.

**Known exception: `send_message_to_channel` renders as `$0.0000`.** Its row now
reaches the per-step cost table for the first time, and it will show zero. The
model string it logs (`twilio-sms`, `postmark-email`) is not in the model
registry, so `calculateCost` returns 0, and `logCost` has no cost-override
parameter — the real figure lives only in `metadata.usdPerMessage`. A workflow
that sends 200 SMS therefore shows 200 rows at `$0.0000` under a heading that
says cost. Pre-existing in the cost reports; #600 is what puts it in front of an
operator. Fixing it means `logCost` accepting an explicit cost, which is a change
to a function 18 call sites share and wants its own review.

**Known exception: orchestrator delegations.** `engine/executors/orchestrator.ts` builds a synthetic step (`${step.id}_delegate_${agentSlug}`) and hands it to `executeAgentCall`, so rows from a delegated turn are stamped with a step id that is **not in the workflow definition**. They pass the readers' `if (!stepId) continue;` and are then keyed under a step no trace row looks up, so the execution panels drop them. This predates #600 for the delegation's LLM rows; #600 extends the same keying to its tool rows rather than fixing it. Attributing them correctly means deciding whether a delegation is its own step or part of the orchestrator's — a question the trace viewer also has a stake in, so it is deliberately not settled here.

**A capability that writes its own cost row must apply both rules itself** — the guard and the merge. `send_message_to_channel` is the worked example: it logs an `OUTBOUND_MESSAGE` row directly, and until #600 it wrote `agentId: context.agentId` unconditionally, so every outbound message sent from a workflow hit the same P2003 and recorded nothing. The dispatcher's guard does not cover a capability's own `logCost` call.

**If you add a dispatch path that is not an agent**, carry the id of whatever real row owns the call and add a column for it, rather than encoding it into `agentId`. `workflowAgentId()` carries the same warning for the same reason.

### Resolved-binding carrier (`CapabilityContext.customConfig` / `isEnabled`)

Unlike `scope` (populated by the dispatcher's **caller**), `customConfig` and `isEnabled` are populated by the **dispatcher itself** from the per-agent binding it resolves at step 4. They let a capability read its own per-binding config inside `execute()` **without re-querying `AiAgentCapability`** — the dispatcher already did that lookup a moment earlier.

- `customConfig?: Record<string, unknown> | null` — the resolved binding's `AiAgentCapability.customConfig`, normalised to a plain object or `null` (a non-object JSON value or a missing/default binding becomes `null`). It stays an **opaque carrier**: core sets it but reads no keys, so a consumer must validate it (e.g. Zod) before use — the same `customConfigSchema.safeParse` + fail-closed pattern the built-ins (`call_external_api`, `send_message_to_channel`, `upload_to_storage`) already apply.
- `isEnabled?: boolean` — the resolved binding's flag, carried for parity. On the normal dispatch path it is always `true` at execute time (a disabled binding is rejected at step 4 before execution).

Both are populated **only by the dispatcher**, on a shallow copy of the caller's context (the caller's object is left untouched), and are `undefined` when a context is constructed directly outside `dispatch()`.

## Outbound HTTP: `call_external_api`

The `call_external_api` capability gives an agent the ability to make outbound HTTP requests to allowlisted hosts. It is the foundation Sunrise uses for vendor integrations (transactional email, payments, chat notifications, calendar events, document rendering) — see [`recipes/`](./recipes/index.md) for worked examples per pattern.

**Why one generic capability rather than per-vendor classes.** Bundling vendor SDKs (Stripe, Postmark, Slack, etc.) costs a lot in dependency footprint and version-pin burden, and ships a product opinion. Sunrise instead curates a single sharpened HTTP primitive plus pattern-named recipes that show developers how to wire any specific vendor.

**Security posture:**

- Hosts are gated by `ORCHESTRATION_ALLOWED_HOSTS` (the `lib/orchestration/http/allowlist.ts` module).
- Auth credentials are env-var names referenced from the per-agent `AiAgentCapability.customConfig` row — never in args, never visible to the LLM, never logged.
- Optional `allowedUrlPrefixes` in `customConfig` constrains the LLM to specific paths within an allowed host (recommended for payment-shaped APIs).
- Optional `autoIdempotency: true` in `customConfig` attaches an `Idempotency-Key` header on every call (essential for safe retries on payment APIs).

**Args (LLM-supplied):**

| Field             | Type                                              | Required       | Description                                                                                                                |
| ----------------- | ------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `url`             | `string` (URL)                                    | Yes (see note) | Fully qualified HTTPS URL. Optional when the binding pins a `forcedUrl` — in that case the LLM-supplied value is discarded |
| `method`          | `'GET' \| 'POST' \| 'PUT' \| 'PATCH' \| 'DELETE'` | Yes            | HTTP method                                                                                                                |
| `headers`         | `Record<string, string>`                          | No             | Optional request headers; per-binding `forcedHeaders` override matching keys (case-insensitively)                          |
| `body`            | `string \| object`                                | No             | Object → JSON-stringified; string → verbatim. Ignored for GET/DELETE                                                       |
| `responseExtract` | `string` (JMESPath)                               | No             | Optional inline transform; falls back to binding `defaultResponseTransform`                                                |

**Per-agent `customConfig` (admin-supplied via `AiAgentCapability.customConfig`):**

| Field                      | Type                                                                                                    | Description                                                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowedUrlPrefixes`       | `string[]`                                                                                              | URL allowlist within the host. LLM URL must `startsWith` one. Ignored when `forcedUrl` is set                                                                                                                               |
| `forcedUrl`                | `string` (URL)                                                                                          | Replaces the LLM-supplied `url` entirely. Use for endpoints where the URL itself is a credential (chat-platform incoming webhooks). When set, the LLM does not need to supply `url` at all and `allowedUrlPrefixes` is moot |
| `auth`                     | `{ type, secret?, queryParam?, apiKeyHeaderName?, hmacHeaderName?, hmacAlgorithm?, hmacBodyTemplate? }` | Auth config; `secret` is an env var name. `apiKeyHeaderName` overrides the default `X-API-Key` header for vendors that use a custom name (e.g. Postmark's `X-Postmark-Server-Token`)                                        |
| `forcedHeaders`            | `Record<string, string>`                                                                                | Headers always applied; override LLM-supplied keys (case-insensitively — `Authorization` from forced wins over `authorization` from args)                                                                                   |
| `autoIdempotency`          | `boolean`                                                                                               | When true, attach a fresh UUID `Idempotency-Key` per call                                                                                                                                                                   |
| `idempotencyHeader`        | `string`                                                                                                | Override the default `Idempotency-Key` header name                                                                                                                                                                          |
| `defaultResponseTransform` | `{ type: 'jmespath' \| 'template', expression: string }`                                                | Applied unless `responseExtract` is supplied                                                                                                                                                                                |
| `timeoutMs`                | `number`                                                                                                | Per-binding timeout override                                                                                                                                                                                                |
| `maxResponseBytes`         | `number`                                                                                                | Per-binding response cap override                                                                                                                                                                                           |

**Error codes returned in `CapabilityResult.error.code`:** `invalid_args`, `invalid_binding` (returned fail-closed when the per-agent `customConfig` JSON fails its Zod schema, when `forcedUrl` resolves to a non-URL, or when a `${env:VAR}` reference points at an unset env var; admin must repair the row before the agent can call this capability again), `url_not_allowed`, `host_not_allowed`, `auth_failed`, `rate_limited`, `http_error`, `timeout`, `response_too_large`, `request_aborted`, `request_failed`.

**Env-var templating.** `forcedUrl` and `forcedHeaders` values may contain `${env:VAR_NAME}` references — resolved on every call against `process.env`. Use this when the value itself is a credential (a Slack incoming-webhook URL pinned via `forcedUrl`, a literal `Authorization` line on `forcedHeaders`) and you want it to live in env vars only. The literal template stays in `customConfig`; the secret only exists in process memory at request time. Missing env var → `invalid_binding`, no outbound request, no silent downgrade. Save-time hint: the binding API returns `meta.warnings.missingEnvVars` listing referenced vars not currently set in the running process. See [external-calls.md → Env-var templating](./external-calls.md#env-var-templating-in-stringy-fields) for the full spec.

**Multipart/form-data.** The capability accepts an optional `multipart` arg — `{ files: [{ name, filename?, contentType, data: base64 }], fields?: Record<string,string> }` — mutually exclusive with `body`. Used for endpoints that require named file parts (Gotenberg HTML→PDF being canonical). Per-file cap is 8 MB base64; total request body cap is 25 MB. HMAC auth is rejected with multipart bodies (multipart can't be HMAC-signed deterministically). See [external-calls.md → Multipart bodies](./external-calls.md#multipartform-data-bodies) for the spec.

**Implementation:** `lib/orchestration/capabilities/built-in/call-external-api.ts`. Delegates to `lib/orchestration/http/` for the actual HTTP call.

**Don't bypass the recipes.** If you find yourself binding `call_external_api` for a pattern that isn't covered by a recipe and isn't a one-off, add a recipe — it's a markdown file, takes an hour, and saves the next person the same investigation.

## The `BaseCapability` Contract

```typescript
export abstract class BaseCapability<TArgs = unknown, TData = unknown> {
  abstract readonly slug: string;
  abstract readonly functionDefinition: CapabilityFunctionDefinition;
  protected abstract readonly schema?: CapabilitySchema<TArgs>;

  /** PII declaration — set true if args or results carry personal data. */
  readonly processesPii: boolean; // default: false

  /** Shared-settings declaration — set true if it writes a GLOBAL_CONFIG_MODELS row. */
  readonly writesSharedSettings: boolean; // default: false

  abstract execute(args: TArgs, context: CapabilityContext): Promise<CapabilityResult<TData>>;

  validate(rawArgs: unknown): TArgs; // throws CapabilityValidationError
  /**
   * Write-time PII redaction for the audit trail. Default = passthrough.
   * Required when processesPii === true; registry refuses to load otherwise.
   */
  redactProvenance(
    args: TArgs,
    result: CapabilityResult<TData>
  ): { args: unknown; resultPreview: string };
  /**
   * The copy of a result the chat conversation and evaluation log keep.
   * Default = the result unchanged. The model still gets the full result.
   */
  storedResult(args: TArgs, result: CapabilityResult<TData>): unknown;

  protected success<T extends TData>(
    data: T,
    opts?: { skipFollowup?: boolean }
  ): CapabilityResult<T>;
  protected error(message: string, code?: string): CapabilityResult<never>;
}
```

`validate()` _throws_ rather than returning a discriminated result — that way `execute()` can treat its args as already typed. The dispatcher catches `CapabilityValidationError` and emits `{ code: 'invalid_args' }`.

Subclasses return results via `this.success(...)` / `this.error(...)` — never by hand-building a `CapabilityResult`.

### PII redaction obligation

If your capability handles emails, phone numbers, customer records, free-text user input, or auth tokens in its args or results, it **must** opt in to the explicit redaction contract:

1. Set `readonly processesPii = true` on the class.
2. Override `redactProvenance(args, result)`. The default implementation persists args verbatim and a 480-char JSON-truncated result preview — safe for non-PII capabilities, a PII leak for everything else.

`redactProvenance()` shapes only the audit row. To keep personal data out of the saved conversation and the evaluation log too, override `storedResult(args, result)`: the chat handler stores what it returns on the tool message and the evaluation log, while the model still gets the full result within the turn. Default: the result unchanged.

The registry refuses to register a capability that declares `processesPii = true` without an override — startup fails fast. Six built-ins ship with overrides today: `call_external_api`, `escalate_to_human`, `run_workflow`, `read_user_memory`, `write_user_memory`, `upload_to_storage`. See [`.context/security/pii-redaction.md`](../security/pii-redaction.md) for the full contract, a worked example, and the masking primitives in `lib/security/redact.ts`.

### Shared-settings obligation

If your capability creates, changes or deletes a shared setting — a row of one of the `GLOBAL_CONFIG_MODELS`, or of a model a fork registered as shared settings (`lib/app/tenancy-classification.ts`) (providers, provider models, capabilities, agent profiles, knowledge tags, feature flags, MCP config, orchestration settings) — set `readonly writesSharedSettings = true`. At `TENANCY_MODE=multi` the dispatcher then refuses it outside the install org with `{ code: 'shared_settings_install_org_only' }`, before approval or execution: any org's workflow can reach a capability through a `tool_call` step, and one org's change would land in every org (§107 t-751). Three built-ins declare it: `add_provider_models`, `deactivate_provider_models`, `apply_audit_changes`. `tests/unit/scripts/ci/shared-settings-writes.test.ts` fails naming a capability class that writes one of those models without the flag. See [Row Isolation](../tenancy/isolation.md#the-policy).

## Dispatch Pipeline

`capabilityDispatcher.dispatch(slug, rawArgs, context)` runs this pipeline, returning as soon as any step fails:

1. **Load registry** — `loadFromDatabase()` fetches active `AiCapability` rows into the in-memory map. Deduped via an inflight promise; cached for 5 minutes.
2. **Handler lookup** — `handlers.get(slug)`. Missing → `{ code: 'unknown_capability' }`.
3. **Registry lookup** — the in-memory `CapabilityRegistryEntry`. Missing → `{ code: 'capability_inactive' }`.
   3a. **Quarantine gate** — `resolveQuarantineState(entry)` resolves the effective state (a past `quarantineUntil` is treated as `active`). Soft → `{ code: 'capability_quarantined', skipFollowup: false, metadata: { mode, reason } }` with a "temporarily unavailable" message the agent can route around. Hard → same code with `skipFollowup: true` and a firm message that stops the model's tool loop. See the [Quarantine](#quarantine-incident-disable) section below.
4. **Per-agent binding** — `prisma.aiAgentCapability.findMany({ agentId })`, cached per agent for 5 minutes. An explicit row with `isEnabled: false` → `{ code: 'capability_disabled_for_agent' }`. Missing row = default-allow with base-capability defaults.
   4a. **Capability guard** — if a `guard` was attached at registration (a fork seam; core attaches none), it's `await`ed here with the full `context`. `{ allow: false }` → `{ code: 'capability_guard_denied' }` (the guard's optional `reason` is folded into the client-surfaced message; no internal ids). A guard that **throws** fails **closed** — same denial, logged via `logger.error`. Placed after enablement and before the rate limiter, so a denied call consumes no rate token. See [App-contributed capabilities](#app-contributed-capabilities-forks).
   4b. **Scope binding** — when the capability declared `scopedBy` **and** the caller's scope is authoritative, each bound key is filled if the caller omitted it and refused with `{ code: 'scope_conflict' }` if the caller named a different value. Placed beside the guard, and for the guard's reason: a cross-scope call is an authorization failure, not a malformed request, so it must not spend the legitimate tenant's rate token. Inert for a capability that declared nothing. See [The scope binding](#the-scope-binding-scopedby-dispatch-steps-4b--7a).
   4c. **Shared settings** — a handler declaring `writesSharedSettings`, at `multi`, outside the install org or a system scope → `{ code: 'shared_settings_install_org_only' }`, with a message that names the rule rather than telling an end user to switch org. After the binding, so an unbound agent keeps its own refusal; before the rate limit and approval. No `skipFollowup`, because an `agent_call` step reads that flag as its final answer (§107 t-751).
5. **Rate limit** — effective limit = `binding.effectiveRateLimit ?? entry.rateLimit`. If non-null, a sliding-window `RateLimiter` keyed by slug (token = `agentId`) checks the request. Exceeded → `{ code: 'rate_limited' }`.
6. **Approval gate** — `entry.requiresApproval: true` → `{ code: 'requires_approval', skipFollowup: true }`. The handler never runs. (The admin queue that resolves approvals is a later slice.)
7. **Validate args** — `handler.validate(dispatchArgs)`. `CapabilityValidationError` → `{ code: 'invalid_args', message }`.
   7a. **Re-assert the binding** — the invariant is checked again on the **validated** args, the ones `execute` is about to receive. Each pinned key must be present and equal: a different value → `{ code: 'scope_conflict' }`; a stripped key, or args that cannot be read → `{ code: 'scope_unenforceable' }`. See [Why it is declared and not inferred](#why-it-is-declared-and-not-inferred) for why step 4b alone is not sufficient.
8. **Execute** — `await handler.execute(validated, context)`. Any thrown error → `{ code: 'execution_error' }` and `logger.error`.
9. **Log cost** — fire-and-forget `logCost({ operation: 'tool_call', model: 'n/a', provider: 'capability', inputTokens: 0, outputTokens: 0, metadata: { ...context.costLogMetadata, slug, success } })`. The caller's metadata is spread **first** so the dispatcher's own keys win; see the carrier section above. Not awaited: the LLM call that triggered the tool already logged its own tokens, and `logCost` returns `null` on DB failure. Capabilities that invoke their OWN LLMs internally (the `search_knowledge_base` embedding call, the rolling summariser, `run_workflow`'s child execution) issue their own `logCost` calls for that LLM spend. The chat handler's per-turn cap (improvement #39) only counts the chat-LLM rounds it sees — tool-internal LLM cost is logged to `AiCostLog` for audit but NOT counted against the per-turn cap. Documented in `.context/orchestration/chat.md`.
10. **Return** the handler's result verbatim. One `logger.info('Capability dispatched', ...)` line with `latencyMs` rounds out each call.

### Cache semantics

- `loadFromDatabase()` — 5 min TTL for the `AiCapability` registry; concurrent callers share one in-flight fetch.
- `getAgentBinding()` — 5 min TTL per `agentId`; concurrent callers share one per-agent in-flight fetch.
- `clearCache()` — drops the registry, rate limiters, and all agent bindings. **Does not** drop the in-memory handler map — re-registration is controlled by `registerBuiltInCapabilities`'s module flag.

Call `clearCache()` from admin mutation endpoints that update `AiCapability` / `AiAgentCapability` rows.

### Default-allow vs default-deny

The dispatcher and `getCapabilityDefinitions` use deliberately asymmetric defaults for missing pivot rows:

- **`dispatch()` is default-allow.** No `AiAgentCapability` row = use the base capability's settings. Backend, CLI, and test callers can dispatch without any admin wiring.
- **`getCapabilityDefinitions()` is default-deny.** Only capabilities with an explicit `AiAgentCapability` row where `isEnabled: true` AND the underlying capability is both `isActive` and present in the in-memory handler map are returned. The LLM only _sees_ tools an admin has explicitly enabled.

**What reconciles the two: every caller that dispatches a MODEL-EMITTED name checks it against the advertised set first.** Default-allow is safe for a backend caller naming a slug in code; it is not safe for a name a model produced, because injected content — a knowledge document, a tool result, an upstream step's output — can name any globally-registered slug and a missing pivot row would then allow it. So `chat/streaming-handler.ts` and `engine/executors/agent-call.ts` both build `advertisedToolNames` from `getCapabilityDefinitions` and refuse anything outside it, feeding the refusal back as a tool result (an assistant `toolCall` with no matching tool message makes the next provider call fail). The other two callers never take a name from a model: `executors/tool-call.ts` reads `capabilitySlug` from admin-authored step config, and `mcp/tool-registry.ts` resolves an incoming name against the exposed-tool set before dispatching that row's `tool.slug`.

**MCP is a model-driven surface too — the host on the other end of an MCP key is an LLM — so it is worth being exact about what protects it, and what does not.** What it checks is membership of the **globally exposed** set: an admin publishing an `McpExposedTool` row is the grant. What it does **not** check is the calling key's scoped agent, and `getAgentBinding` default-allows when that agent has no pivot row — so a key scoped to a restricted agent can call any exposed tool that agent was never explicitly granted. That is [documented, deliberate opt-out scoping](./mcp.md), not an oversight, and `tools/list` ↔ `tools/call` stay consistent about it; whether scoped should mean allow-list-only is an open question recorded there. The difference from the `agent_call` gap #559 closed is that publishing a tool over MCP is an explicit per-capability decision, whereas `agent_call` checked nothing at all.

`agent_call` had no such check until #559 — #476 added it to chat only, and the dispatcher's own note claimed the path was closed generally. **A new caller that dispatches a model-emitted name must add the check**; `CAPABILITY_BINDING_MODE=strict` is the blunt alternative and revokes every implicit binding at once.

### `strict` mode and workflows

A workflow execution isn't bound to an agent, so `executors/tool-call.ts` dispatches under a synthetic `agentId` of `workflow:${workflowId}` — a label, not an `AiAgent.id`. **Workflow `tool_call` steps are therefore exempt from `strict`** (#528).

The exemption exists because the remedy strict mode implies is unavailable here, not because workflows are trusted in general. `AiAgentCapability.agentId` is a foreign key to `AiAgent.id`, and the FK rejects `workflow:<cuid>` — so an operator told to "create the binding rows before enabling strict" **cannot create this one**. Before the exemption, enabling strict failed every `tool_call` step in every workflow with `capability_disabled_for_agent` and no configuration that fixed it. Because the error is per-step, it read as a capability misconfiguration; an operator would audit `AiAgentCapability`, find nothing wrong, and be left with silently dead scheduled workflows.

That differs from the `mcp-system` caveat in the same env var's description, which **is** actionable: `mcp-system` is a real `AiAgent` row — a [platform agent](./platform-agents.md), one instance per org — so the FK accepts binding rows for it, and an operator adds them in each org that needs them. Those rows are the org's: `mcp-system` is the one platform agent whose bindings a reconcile never creates, removes or re-enables (`capabilityBindings: 'org'` in `lib/orchestration/agents/platform-agent-definitions/mcp-system.ts`), because its tools are the MCP Tools page's, not its own.

What makes it safe rather than merely convenient: strict mode is about an **agent** reaching a capability it was never granted, and all three agent-facing dispatch paths take the tool name from a model. A `tool_call` step's `capabilitySlug` is Zod-parsed config on a workflow definition, and every workflow write route is `withAdminAuth` — so the step **is** the explicit grant, authored by an admin. Nothing constructs a `tool_call` step at runtime either: an `orchestrator` step builds a synthetic `agent_call` step and delegates to `executeAgentCall`, which dispatches under the real agent id and is checked against that agent's advertised set.

The prefix is a shared constant (`WORKFLOW_AGENT_ID_PREFIX`, with `workflowAgentId()` / `isWorkflowAgentId()` beside it) rather than an inline template, because the executor that mints it and the dispatcher that recognises it are different modules — and #528 is what it looks like when they disagree.

#### What `strict` does NOT cover — read this before relying on it as a revocation

**`strict` is agent-scoped, and its scope does not follow into a workflow.** The exemption above is deliberate, but it has a consequence that is easy to miss when you are using strict as a hardening measure:

An agent bound to `run_workflow` names the workflow it wants as a **tool argument**. The binding's `customConfig.allowedWorkflowSlugs` constrains which ones, but every capability inside an allow-listed workflow then dispatches under that workflow's label — so it runs regardless of whether the calling agent has a binding for it. Revoking capability X from agent A does not stop A reaching X through a workflow it is allowed to run.

So "the step is the grant" is exact, and worth reading precisely: the grant is **workflow-scoped**, authored by the admin who wrote the step. It is not the calling agent's grant, and the calling agent's revocations do not apply to it.

Two things that do **not** close this, both worth stating because both look like they should:

- `isEnabled: false` on the agent's `AiAgentCapability` row — the workflow path never consults a binding row at all.
- Deleting the row — that is the [default-allow hazard](#default-allow-vs-default-deny) and widens rather than revokes.

What does close it, because each denies **before** any binding is read (steps 3 and 3a of `dispatch()`, ahead of `getAgentBinding` at step 4):

- `isActive: false` on the `AiCapability` row — the capability is off everywhere, workflows included.
- [Quarantine](#quarantine-incident-disable) — same, and reversible, which is what you want mid-incident.
- Or narrow the `allowedWorkflowSlugs` on the `run_workflow` binding, which is the agent-scoped control for this path.

## Quarantine (incident disable)

Quarantine is the **incident-response** half of capability disable. `isActive` (and the `DELETE` route's soft-delete) is the _routine_ on/off switch — deprecating a tool, beta-gating one, removing it permanently. Quarantine is what an admin reaches for when a vendor API is misbehaving _right now_ and every agent needs to stop calling the tool inside the next five minutes. The audit log uses a distinct action string (`capability.quarantine` / `capability.unquarantine`) so post-incident review can find the response window without sifting through routine edits.

### Two modes

| Mode               | Dispatcher behaviour                                                                                                                                                                                                            | When to use                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `quarantined-soft` | Returns `capability_quarantined` with `skipFollowup: false` and a message like `Capability X is temporarily unavailable: <reason>`. The agent sees a structured tool error and can route around it via `plan` / `orchestrator`. | Vendor outage, rate-limit storm — the tool is _missing_ but not _wrong_. |
| `quarantined-hard` | Same error code but with `skipFollowup: true` and a firm message (`Capability X is unavailable (disabled by admin)`) that does not include the reason. Stops the model's tool loop.                                             | Tool is sending _wrong_ data — don't let the agent retry.                |

The full dispatcher payload is:

```ts
{
  success: false,
  error: { code: 'capability_quarantined', message: string },
  skipFollowup: boolean,  // true for hard, false for soft
  metadata: { mode: 'quarantined-soft' | 'quarantined-hard', reason: string | null },
}
```

### Auto-expiry is read-time

The optional `quarantineUntil` timestamp is checked on every dispatch via the exported `resolveQuarantineState()` helper (`lib/orchestration/capabilities/dispatcher.ts`). When the timestamp is in the past, the dispatcher treats the capability as `active` without mutating the row — the stored fields are kept for audit, and the capabilities-list page renders the row as active. The same helper backs the agent-detail banner and the dashboard panel, so all three surfaces stay in sync from a single rule.

An explicit `POST .../unquarantine` clears all three fields and emits the `capability.unquarantined` hook event. It is idempotent: calling on an already-active capability is a no-op with no audit row and no hook event.

### System capabilities are quarantinable

Unlike the `isActive=false` path on `PATCH` (which is blocked on `isSystem: true` to prevent accidental deletion), quarantine has no `isSystem` guard. Incident response must be able to disable any tool quickly, including platform-shipped ones.

### Routes

| Method · Path                             | Body                                                                                               | Effect                                                                                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST .../capabilities/[id]/quarantine`   | `{ mode: 'quarantined-soft' \| 'quarantined-hard', reason: string, expiresAt?: ISO 8601 \| null }` | Sets the three fields, drops the dispatcher cache, writes `capability.quarantine` audit row, emits `capability.quarantined` hook                    |
| `POST .../capabilities/[id]/unquarantine` | (empty)                                                                                            | Clears the three fields (idempotent), drops the dispatcher cache, writes `capability.unquarantine` audit row, emits `capability.unquarantined` hook |

Past expiry timestamps are rejected at the route layer with 400. Empty reasons are rejected by Zod (`quarantineCapabilitySchema`). Both routes require `withAdminAuth`.

### Hook event payloads

```ts
// 'capability.quarantined'
{
  capabilityId, capabilitySlug, capabilityName,
  mode: 'quarantined-soft' | 'quarantined-hard',
  reason: string,
  expiresAt: string | null,
  actorUserId: string,
  at: string  // ISO 8601
}

// 'capability.unquarantined'
{
  capabilityId, capabilitySlug, capabilityName,
  previousMode: 'quarantined-soft' | 'quarantined-hard',
  actorUserId: string,
  at: string
}
```

Auto-expiry does **not** emit a `capability.unquarantined` event — the stored state is unchanged and the dispatcher just renders it as active at read time. If a fork needs an event for that, a maintenance tick can flip rows whose `quarantineUntil` has passed and emit the event then; not built today.

### Admin surfaces

- **Capability detail page** — `<CapabilityQuarantineCard>` above the main form. Active state shows mode + reason + optional auto-lift; quarantined state shows current mode + reason + Lift button. Confirmation dialog names the affected agents before quarantine is applied.
- **Agent detail page** — `<QuarantinedCapabilitiesBanner>` above the evaluation chart. Hidden when none of the agent's bound capabilities are quarantined.
- **Capabilities list** — amber/destructive badge inline with the capability name; header chip showing the count, click to filter the table to quarantined rows.
- **Orchestration dashboard** — `<ActiveQuarantinesPanel>` above the summary stats. Hidden when there are none. Each row links to the capability detail page where the quarantine can be lifted.

## Built-in Capabilities

### `search_knowledge_base`

Semantic search over the knowledge base. Delegates to `searchKnowledge` in `lib/orchestration/knowledge/search.ts` (vector-only or hybrid mode, controlled by `searchConfig.hybridEnabled`).

```json
{
  "name": "search_knowledge_base",
  "description": "Semantic search over the knowledge base. Each result carries a `marker` field — cite via [N] in your response.",
  "parameters": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "minLength": 1, "maxLength": 500 },
      "pattern_number": { "type": "integer", "minimum": 1, "maximum": 999 },
      "document_id": { "type": "string", "format": "uuid" }
    },
    "required": ["query"]
  }
}
```

Returns `{ results: [{ chunkId, documentId, documentName, content, patternNumber, patternName, section, similarity, vectorScore?, keywordScore?, finalScore? }] }`. Zero matches is a valid success — not an error.

**Citation contract.** This capability is registered as a citation producer in `lib/orchestration/chat/citations.ts`. The chat handler post-processes every result it returns: each item gets a monotonic `marker` injected before the result is yielded, persisted, and fed back to the LLM. The tool description instructs the model to cite via `[N]` so the marker appears inline in the assistant's text. The accumulated `Citation[]` envelope is surfaced to the client as a `citations` SSE event and persisted on the assistant message metadata. See [Streaming Chat — Citations](./chat.md#citations) for the full lifecycle.

The hybrid score fields (`vectorScore`, `keywordScore`, `finalScore`) are present only when the search ran in hybrid mode — they let admin trace viewers explain _why_ a particular chunk ranked high.

### `get_pattern_detail`

Returns every chunk for a single pattern, ordered by section. Delegates to `getPatternDetail`.

```json
{
  "name": "get_pattern_detail",
  "parameters": {
    "type": "object",
    "properties": {
      "pattern_number": { "type": "integer", "minimum": 1, "maximum": 999 }
    },
    "required": ["pattern_number"]
  }
}
```

Empty chunks array → `{ code: 'not_found' }`.

### `estimate_workflow_cost`

Planning-grade USD cost estimate for a multi-step workflow. Picks the first model in the requested tier via `modelRegistry.getModelsByTier()` and multiplies by per-step heuristics (**1500 input / 500 output tokens per step**, documented in the source file header as rough estimates, not measured traces).

```json
{
  "name": "estimate_workflow_cost",
  "parameters": {
    "type": "object",
    "properties": {
      "description": { "type": "string", "minLength": 1, "maxLength": 2000 },
      "estimated_steps": { "type": "integer", "minimum": 1, "maximum": 1000 },
      "model_tier": { "type": "string", "enum": ["budget", "mid", "frontier"] }
    },
    "required": ["description", "estimated_steps", "model_tier"]
  }
}
```

Returns `{ model, tier, totalSteps, assumptions, cost }` with `skipFollowup: true` — the cost _is_ the final answer, so the chat handler should not feed it back for another LLM turn.

### `read_user_memory`

Retrieves stored memories for the current user+agent pair. Delegates to `prisma.aiUserMemory.findMany`. Scoped to `(userId, agentId)` from the capability context.

```json
{
  "name": "read_user_memory",
  "parameters": {
    "type": "object",
    "properties": {
      "key": { "type": "string", "minLength": 1, "maxLength": 255 }
    },
    "required": []
  }
}
```

Returns `{ memories: [{ key, value, updatedAt }] }`. When `key` is omitted, returns all memories (up to 50) for the user+agent pair. Empty array is a valid success.

### `write_user_memory`

Stores or updates a memory for the current user+agent pair. Uses `prisma.aiUserMemory.upsert` with compound unique `(userId, agentId, key)`.

Both memory capabilities refuse a run with no user (`no_user_context`) and an anonymous embed widget visitor (`anonymous_visitor`, #705 t-765): `AiUserMemory.userId` is a foreign key to `User`, and a visitor is not one.

```json
{
  "name": "write_user_memory",
  "parameters": {
    "type": "object",
    "properties": {
      "key": { "type": "string", "minLength": 1, "maxLength": 255 },
      "value": { "type": "string", "minLength": 1, "maxLength": 5000 }
    },
    "required": ["key", "value"]
  }
}
```

Returns `{ key, action }` where `action` is `'created'` or `'updated'`.

### `escalate_to_human`

Signals that the current conversation needs human attention. Dispatches a `conversation_escalated` webhook event so external systems (helpdesks, ticketing, Slack) can pick up the escalation, and calls `notifyEscalation` (`lib/orchestration/capabilities/built-in/escalation-notifier.ts`) which reads `OrchestrationSettings.escalationConfig` and sends email notifications (plus an optional secondary webhook POST to a config-driven URL). Both side effects are fire-and-forget. The agent remains in the conversation — it should inform the user that a human will follow up.

```json
{
  "name": "escalate_to_human",
  "parameters": {
    "type": "object",
    "properties": {
      "reason": { "type": "string", "minLength": 1, "maxLength": 1000 },
      "priority": { "type": "string", "enum": ["low", "medium", "high"] },
      "metadata": { "type": "object" }
    },
    "required": ["reason"]
  }
}
```

Returns `{ escalated: true, reason, priority, metadata? }`. The `metadata` parameter is optional and passed through to the webhook payload, which also includes `agentId`, `userId`, `conversationId`, `reason`, and `priority`.

### `run_workflow`

Lets an agent trigger a named workflow on the user's behalf during a chat turn. Returns when the workflow either completes synchronously (the LLM gets the output as a normal tool result) or pauses on a `human_approval` step (the chat handler emits an `approval_required` SSE event, the user sees an Approve / Reject card inline, and `skipFollowup: true` prevents an LLM narration turn racing the click).

```json
{
  "name": "run_workflow",
  "parameters": {
    "type": "object",
    "properties": {
      "workflowSlug": { "type": "string", "maxLength": 120 },
      "input": { "type": "object", "additionalProperties": true }
    },
    "required": ["workflowSlug"]
  }
}
```

Per-agent binding `customConfig`:

- `allowedWorkflowSlugs: string[]` — required, min 1. The LLM may only invoke workflows on this list. Fail-closed if the binding is missing or malformed.
- `defaultBudgetUsd?: number` — optional. Caller-side override on the child execution's per-execution cap, equivalent to passing `budgetLimitUsd` to the engine directly.

**Who the child execution belongs to.** The calling user, as `AiWorkflowExecution.userId`. An anonymous embed widget visitor is not a `User`, so for a visitor the child runs **unowned** (`userId` null), as a scheduled or inbound run does (#705, t-765). Steps that need a user, such as `judge_call`, refuse an unowned run by their own rule.

**Per-execution cap resolution.** When the agent invokes a workflow, the engine receives a `budgetLimitUsd` resolved by `resolveMaxCostPerExecution` (in `lib/orchestration/llm/cost-caps.ts`) using this fall-back chain:

1. `customConfig.defaultBudgetUsd` (caller override on this binding)
2. `AiWorkflow.maxCostPerExecutionUsd` (workflow-level default)
3. `AiOrchestrationSettings.defaultMaxCostPerExecutionUsd` (org-wide default)
4. _no cap_ — the child execution runs without per-execution enforcement (the org-wide monthly budget still applies)

This applies even when `defaultBudgetUsd` is unset, so workflow- and org-level caps continue to protect chat-triggered runs. The chat per-turn cap is **not** propagated into the child — it's a different scope — but the child's cost still rolls into the parent turn's running total via `logCost`, so a per-turn cap can still trip mid-child.

Result `data` is a discriminated union on `status`:

- `'completed'` — `{ executionId, output, totalCostUsd, totalTokensUsed }`. LLM gets the output as a normal tool result.
- `'pending_approval'` — `{ executionId, stepId, prompt, expiresAt, approveToken, rejectToken }`. Tokens are raw HMAC strings; the chat surface (admin or embed) constructs the channel-specific URL at POST time.

Workflow failure surfaces as a capability error (`code: 'workflow_failed'`) so the LLM treats it as a tool failure rather than a sad-path success. See [Streaming Chat — In-chat approvals](./chat.md#in-chat-approvals) for the full event sequence.

### `send_message_to_channel`

Replies to a person on the channel they contacted you on (SMS, WhatsApp), through the outbound adapter for the conversation's recorded provider. Takes `conversationId` and `message` (plus an optional WhatsApp `template`); the binding's `customConfig` carries the provider credentials by env-var name. Setup, guards (STOP opt-out, WhatsApp 24-hour window, length cap, throttle, idempotency) and the worked example are in the [SMS / WhatsApp inbound-reply recipe](./recipes/sms-whatsapp-inbound-reply.md); adding a provider is in [outbound-adapters.md](./outbound-adapters.md).

**It sends only within the conversation being handled** (t-770). The `conversationId` argument is chosen by whoever drives the call, so an unrestricted one would let a steered model, or a run's starter, message anyone who ever wrote to the operator's number:

- a workflow step, fixed (`tool_call`) or AI-driven (`agent_call`, the orchestrator), only to the run's `AiWorkflowExecution.replyConversationId`. The inbound route sets it to the conversation the inbound message resolved to and the rerun route copies it (`ExecuteOptions.replyConversationId`) only when the admin sets `resendReply` on a finished original; nothing else does. A fixed step is not trusted on its own: its args can come from a prior step's model output, or from the run's input, which a model calling `run_workflow` chooses;
- an interactive chat only to its own conversation, which is never a channel thread;
- an MCP client or an anonymous embed widget visitor, never.

Anything else is refused with `conversation_not_permitted` (an embed visitor with `anonymous_visitor`) and logged, before the conversation is read. Sending to another thread on purpose (outreach, reminders) is not supported yet.

### `upload_to_storage`

Persists a binary artefact (PDF from a renderer, image from a generator, CSV from a report builder) to the configured Sunrise storage backend (S3, Vercel Blob, or local) and returns a URL the user can open. Closes the loop with `call_external_api` for endpoints that return bytes inline as `{ encoding: 'base64', contentType, data }` — the agent can chain render → upload without the LLM having to interpret base64.

```json
{
  "name": "upload_to_storage",
  "parameters": {
    "type": "object",
    "properties": {
      "data": { "type": "string", "description": "Base64-encoded file bytes" },
      "contentType": { "type": "string", "maxLength": 127 },
      "filename": { "type": "string", "maxLength": 200 },
      "description": { "type": "string", "maxLength": 500 }
    },
    "required": ["data", "contentType"]
  }
}
```

Per-agent binding `customConfig`:

- `keyPrefix?: string` — optional path prefix, must end with `/`. Defaults to `agent-uploads/<agentId>/`. Forced through `validateStorageKey` at upload time so a malformed prefix can't escape the bucket. At `TENANCY_MODE=multi` it is wrapped in the org's prefix, `orgs/<orgId>/<keyPrefix>`, and written through the org-bound client ([Storage and Tenancy](../storage/tenancy.md)).
- `allowedContentTypes?: string[]` — optional MIME allowlist (e.g. `['application/pdf']`). When set, an upload with a non-matching `contentType` fails closed with `content_type_not_allowed`. Recommended for narrow bindings.
- `maxFileSizeBytes?: number` — optional per-binding cap. Defaults to the deployment's `MAX_FILE_SIZE_MB` (5 MB if unset).
- `signedUrlTtlSeconds?: number` — when set, the result returns a time-limited signed URL instead of a public one. S3 and local sign URLs, and so does Vercel Blob with a private store (`BLOB_PRIVATE_READ_WRITE_TOKEN`); on Vercel Blob without one the call fails with `signed_url_not_supported`. Implies `public: false` at upload time.
- `public?: boolean` — defaults `true` at `single`. Ignored when `signedUrlTtlSeconds` is set (signed implies private).
- **At `TENANCY_MODE=multi`, a binding that sets neither** uploads privately and returns a signed URL valid for 24 hours; set `public: true` for a public link. On Vercel Blob without a private store such a binding fails with `signed_url_not_supported` until it does. A call with no org in its tenant context fails with `no_org_context`.

Result `data`:

- `key` — canonical storage key (use this for any future delete capability; never derive from `url`)
- `url` — public URL, or a signed URL when the upload is private and signed (`signedUrlTtlSeconds`, or the default at `multi`)
- `size` — uploaded bytes
- `contentType` — echoed for the LLM's narration
- `signed` — boolean
- `expiresAt?` — RFC3339 timestamp when `signed: true`

**Security posture.** The LLM cannot influence the storage path. The prefix is admin-set, `filename` is parsed for an extension only (and rejected if it doesn't match `^\.[a-z0-9]{1,10}$`), and the path segment is a random UUID. Path traversal (`..`), absolute paths, and backslashes in the resolved key are rejected by `validateStorageKey` before the storage provider is called.

See `recipes/document-render.md` (Pattern B) for the canonical chain: `call_external_api` → `upload_to_storage`.

## Consumer Contract (Chat Handler)

The chat handler will eventually:

1. Call `getCapabilityDefinitions(agentId)` to build the LLM's `tools` array.
2. For each `tool_use` block in the LLM's response:
   - Extract `name` and `input`.
   - Call `capabilityDispatcher.dispatch(name, input, { userId, agentId, conversationId })`.
   - Map the `CapabilityResult` to a `ChatEvent` of type `capability_result` (see `types/orchestration.ts`).
   - If `result.skipFollowup === true`, render the result directly and stop. Otherwise, feed the result back to the LLM as a tool-result message and continue the turn.
3. If `dispatch` returns `{ code: 'requires_approval' }`, enqueue an approval request (later slice) and surface the gated state to the UI.

## Rate Limiting & Approval

- **Rate limit key:** `(slug, agentId)`. One `RateLimiter` instance per slug, `agentId` used as the token. Base values come from `AiCapability.rateLimit` (calls/min, `null` = unlimited); per-agent overrides come from `AiAgentCapability.customRateLimit`.
- **Window:** 60 s sliding (from `createRateLimiter({ interval: 60_000 })`).
- **Approval:** Phase 2b ships only the contract — the dispatcher short-circuits with `requires_approval` and never calls the handler. Phase 2c will add the admin queue that resolves gated calls.

## Anti-Patterns

**Don't** construct built-in capabilities directly — go through the dispatcher:

```typescript
// Bad — bypasses rate limit, approval, registry, and cost log
const cap = new SearchKnowledgeCapability();
const result = await cap.execute({ query: 'react' }, ctx);
```

**Don't** call the underlying service from code that should be going through the dispatcher:

```typescript
// Bad inside an agent-facing code path
import { searchKnowledge } from '@/lib/orchestration/knowledge/search';
const results = await searchKnowledge('react');
```

Services like `searchKnowledge` and `calculateCost` are fine to call directly from non-agent code (admin endpoints, seed scripts, tests) — the anti-pattern is skipping the dispatcher for _agent_ tool calls.

**Don't** await the dispatcher's `logCost` — it's fire-and-forget by design, so accounting latency never blocks the user-facing response.

**Don't** import `next/*` anywhere under `lib/orchestration/capabilities/`:

```typescript
// Will break the platform-agnostic contract
import { cache } from 'react';
import { headers } from 'next/headers';
```

**Don't** add new methods to `CapabilityDispatcher` without a matching consumer — keep the surface small.

## Testing

Unit tests live in `tests/unit/lib/orchestration/capabilities/`. Mocking style matches the rest of the orchestration domain:

```typescript
vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiCapability: { findMany: vi.fn() },
    aiAgentCapability: { findMany: vi.fn() },
  },
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/orchestration/llm/cost-tracker', () => ({
  logCost: vi.fn().mockResolvedValue(null),
}));

const { capabilityDispatcher } = await import('@/lib/orchestration/capabilities/dispatcher');
```

Notes:

- `@/lib/security/rate-limit` is **not** mocked in dispatcher tests — the real `createRateLimiter` exercises actual sliding-window behaviour.
- Because `capabilityDispatcher` is a singleton, call `capabilityDispatcher.clearCache()` in `beforeEach` AND re-`register()` any handlers the test needs (clearCache does not drop the handler map).
- For the dispatcher's fire-and-forget `logCost`, flush microtasks (`await Promise.resolve(); await Promise.resolve();`) before asserting on the mock.

Run the suite:

```bash
npx vitest run tests/unit/lib/orchestration/capabilities
```

## Related Documentation

- [Orchestration Overview](./overview.md) — domain entry point
- [LLM Providers](./llm-providers.md) — the Phase 2a provider abstraction that cost logging piggy-backs on
- `.claude/docs/agent-orchestration.md` — architectural brief
- `types/orchestration.ts` — `CostOperation`, `ChatEvent`, `AgentWithCapabilities`
- `prisma/schema/` — `AiCapability`, `AiAgentCapability`
