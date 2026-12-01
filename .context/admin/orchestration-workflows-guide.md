# How to Design Workflows

Workflows are DAGs (directed acyclic graphs) of steps executed by the `OrchestrationEngine`. This guide covers step types, error handling, templates, and how to extend the system.

## Quick Reference

| Concept                | Detail                                                                                                                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Step types             | 19: `llm_call`, `tool_call`, `chain`, `route`, `parallel`, `reflect`, `plan`, `human_approval`, `rag_retrieve`, `guard`, `evaluate`, `judge_call`, `external_call`, `agent_call`, `chat_turn`, `send_notification`, `orchestrator`, `supervisor`, `report` |
| Templates              | 11 built-in: Customer Support, Content Pipeline, SaaS Backend, Research Agent, Conversational Learning, Data Pipeline, Outreach Safety, Code Review, Autonomous Research, Cited Knowledge Advisor, Scheduled Source Monitor                                |
| Error strategies       | 4: `retry`, `fallback`, `skip`, `fail` (default: `fail`)                                                                                                                                                                                                   |
| Validator              | `validateWorkflow()` — pure function, no DB, no I/O                                                                                                                                                                                                        |
| Semantic validator     | `semanticValidateWorkflow()` — DB-backed checks for model overrides, capability slugs, agent slugs                                                                                                                                                         |
| Engine                 | `OrchestrationEngine.execute()` — returns `AsyncIterable<ExecutionEvent>`                                                                                                                                                                                  |
| Template interpolation | `{{input}}`, `{{input.key}}`, `{{previous.output}}`, `{{<stepId>.output}}`, `{{vars.<path>}}`, `{{trigger.<path>}}`                                                                                                                                        |

## Workflow Definition Structure

Defined in `types/orchestration.ts`:

```typescript
interface WorkflowDefinition {
  entryStepId: string; // Where execution starts
  errorStrategy: 'retry' | 'fallback' | 'skip' | 'fail'; // Workflow-level default
  steps: WorkflowStep[]; // The DAG nodes
}

interface WorkflowStep {
  id: string; // Unique within the workflow
  name: string; // Human-readable label
  type: WorkflowStepType; // One of the 19 step types
  config: Record<string, unknown>; // Type-specific configuration
  nextSteps: ConditionalEdge[]; // Outgoing edges
}

interface ConditionalEdge {
  targetStepId: string;
  condition?: string; // Optional routing condition
}
```

## Step Type Reference

### Agent Steps

| Type         | Label      | Purpose                                                                 | Key Config                                          | Default Config                                                  |
| ------------ | ---------- | ----------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------- |
| `llm_call`   | LLM Call   | Single model call — the basic unit                                      | `prompt`, `modelOverride`, `temperature`            | `{ prompt: '', modelOverride: '', temperature: 0.7 }`           |
| `chain`      | Chain Step | Sequential LLM call with a validation gate                              | `steps` (sub-steps array)                           | `{ steps: [] }`                                                 |
| `reflect`    | Reflect    | Draft, critique, revise loop                                            | `critiquePrompt`, `maxIterations`                   | `{ critiquePrompt: '', maxIterations: 3 }`                      |
| `plan`       | Plan       | Agent generates its own sub-plan                                        | `objective`, `maxSubSteps`                          | `{ objective: '', maxSubSteps: 5 }`                             |
| `agent_call` | Agent Call | Invoke a configured agent with its full system prompt, model, and tools | `agentSlug`, `message`, `maxToolIterations`, `mode` | `{ agentSlug: '', message: '{{input}}', maxToolIterations: 5 }` |

### Decision Steps

| Type             | Label          | Purpose                                      | Key Config                                                              | Default Config                                                                                 |
| ---------------- | -------------- | -------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `route`          | Route          | Classify input and branch to different paths | `classificationPrompt`, `routes`                                        | `{ classificationPrompt: '', routes: [] }`                                                     |
| `human_approval` | Human Approval | Pause workflow for human review              | `prompt` (required), `timeoutMinutes`, `notificationChannel`            | `{ prompt: '', timeoutMinutes: 60, notificationChannel: 'in-app' }`                            |
| `guard`          | Guard          | Safety gate — LLM or regex rule check        | `rules`, `mode` (`llm`/`regex`), `failAction` (`block`/`flag`)          | `{ rules: '', mode: 'llm', failAction: 'block', temperature: 0.1 }`                            |
| `evaluate`       | Evaluate       | Score output against a rubric                | `rubric`, `scaleMin`, `scaleMax`, `threshold`                           | `{ rubric: '', scaleMin: 1, scaleMax: 5, threshold: 3 }`                                       |
| `judge_call`     | Judge Call     | Score a prior step against a judge agent     | `judgeAgentSlug`, `question`, `answer`, `expectedOutput?`, `threshold?` | `{ judgeAgentSlug: '', question: '{{input}}', answer: '{{previous.output}}', threshold: 0.7 }` |

### Input Steps

| Type            | Label         | Purpose                           | Key Config                                                                                             | Default Config                                                    |
| --------------- | ------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `tool_call`     | Tool Call     | Execute a registered capability   | `capabilitySlug` (required)                                                                            | `{ capabilitySlug: '' }`                                          |
| `rag_retrieve`  | RAG Retrieve  | Search knowledge base for context | `query`, `topK`, `similarityThreshold`                                                                 | `{ query: '', topK: 5, similarityThreshold: 0.7 }`                |
| `external_call` | External Call | HTTP call to an external service  | `url`, `method`, `headers`, `bodyTemplate`, `timeoutMs`, `authType`, `authSecret`, `responseTransform` | `{ url: '', method: 'POST', timeoutMs: 30000, authType: 'none' }` |

> **Note:** `external_call` supports an optional `responseTransform` field for extracting data from the HTTP response before passing it to the next step. Accepts JMESPath expressions or Handlebars-style templates. The visual builder exposes this under "Response transform" in the external-call editor.

### Output Steps

| Type                | Label             | Purpose                                                      | Key Config                                   | Default Config                                                         |
| ------------------- | ----------------- | ------------------------------------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------- |
| `parallel`          | Parallel          | Fan out to concurrent branches, join results                 | `branches`, `timeoutMs`, `stragglerStrategy` | `{ branches: [], timeoutMs: 60000, stragglerStrategy: 'wait-all' }`    |
| `send_notification` | Send Notification | Send an email or webhook notification with templated content | `channel`, `to`, `subject`, `bodyTemplate`   | `{ channel: 'email', to: '', subject: '', bodyTemplate: '{{input}}' }` |

> **Note:** `send_notification` config is discriminated by `channel`: email mode requires `to` and `subject`; webhook mode requires `webhookUrl`. The UI editor switches fields dynamically based on the selected channel.
>
> **Webhook mode POSTs to `webhookUrl` itself** (since t-794; before that nothing was sent). The JSON body is `{ text, workflowId, workflowName, executionId, stepId }`, with the interpolated body in `text`, the field Slack and Teams incoming webhooks read. It goes through the same guarded fetch as `external_call`: the host must be in `ORCHESTRATION_ALLOWED_HOSTS`, redirects are refused, and the header `Idempotency-Key` is `${executionId}:${stepId}`. A 5xx is retriable. A refused host, a 4xx, a timeout or a dropped connection fails the step without retry: after a timeout the receiver may already have posted the message, and Slack and Teams ignore the `Idempotency-Key`. `output.sent` is `true` only after a 2xx, and `output.status` is the response status.

> **Templated recipient:** In email mode, `to` supports the same `{{…}}` interpolation as `subject` and `bodyTemplate` — e.g. `to: '{{input.userEmail}}'` for a per-user scheduled workflow (whose per-run `inputData` carries the recipient). A plain literal is validated as an email when the step config is parsed at execution start (unchanged — a mistyped literal fails with `INVALID_CONFIG`); a template is validated after it resolves, and a template that resolves to a non-email fails the step non-retriably (`INVALID_RECIPIENT`). This lets a fanned-out per-user workflow (e.g. a morning brief) deliver with the built-in step instead of a bespoke `sendEmail` capability.
>
> **Erased recipients:** a recipient whose data was erased while the run was executing is left out when the step sends, and the step's output counts them (`recipientsLeftOut`, never who). A step with no recipient left fails non-retriably (`RECIPIENT_ERASED`); its error strategy decides what follows. See [data erasure](../privacy/data-erasure.md).

### Orchestration Steps

| Type           | Label        | Purpose                                                                  | Key Config                                                           | Default Config                                                                                                                      |
| -------------- | ------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `orchestrator` | Orchestrator | AI planner dynamically delegates tasks to agents and synthesizes results | `plannerPrompt`, `availableAgentSlugs`, `selectionMode`, `maxRounds` | `{ plannerPrompt: '', availableAgentSlugs: [], selectionMode: 'auto', maxRounds: 3, maxDelegationsPerRound: 5, timeoutMs: 120000 }` |

### Validator-Required Config

The backend validator (`validateWorkflow`) enforces required config for these step types:

- `human_approval` must have `config.prompt` (error: `MISSING_APPROVAL_PROMPT`)
- `tool_call` must have `config.capabilitySlug` (error: `MISSING_CAPABILITY_SLUG`)
- `guard` in llm/regex mode must have `config.rules` (error: `MISSING_GUARD_RULES`)
- `guard` in schema mode must have `config.schemaName` (error: `MISSING_GUARD_SCHEMA_NAME`)
- `evaluate` must have `config.rubric` (error: `MISSING_EVALUATE_RUBRIC`)
- `external_call` must have `config.url` (error: `MISSING_EXTERNAL_URL`)
- `agent_call` must have `config.agentSlug` (error: `MISSING_AGENT_SLUG`)

The FE extra-checks (`runExtraChecks()`) extend this with five additional checks: required-config validations for `llm_call`, `rag_retrieve`, `plan`, `reflect`, `route`, `agent_call`, and `send_notification`; plus `DISCONNECTED_NODE` (orphaned nodes), `PARALLEL_WITHOUT_MERGE` (divergent branches), `CYCLE_DETECTED` (DFS cycle check), and `DANGLING_EDGE` (edges referencing deleted nodes). These show red-ring errors instantly on the canvas without waiting for a save round-trip.

> **FE/BE asymmetry:** The backend validator does **not** check for empty `llm_call.prompt`, `rag_retrieve.query`, `plan.objective`, or `reflect.critiquePrompt`. These are enforced only by the FE extra-checks. Workflows created via the API without the builder UI can pass structural validation with empty config fields and will fail at runtime. This is a known limitation — the backend validates graph structure and the six types listed above, while the FE validates operational completeness.

## Error Handling Strategies

Each step can specify an `errorStrategy` that overrides the workflow-level default:

| Strategy   | Behaviour                                                                      |
| ---------- | ------------------------------------------------------------------------------ |
| `retry`    | Re-invoke the executor up to `retryCount` (default 2) with exponential backoff |
| `fallback` | Execute `fallbackStepId` if present; otherwise behave as `skip`                |
| `skip`     | Emit `step_failed { willRetry: false }` and continue with `output: null`       |
| `fail`     | Emit `step_failed`, then `workflow_failed`, stop the entire workflow           |

### When to use each strategy

- **`retry`** — transient LLM failures, rate-limited API calls. Set `retryCount` based on tolerance.
- **`fallback`** — when an alternative path exists (e.g. a simpler model, a manual lookup step).
- **`skip`** — non-critical enrichment steps where missing data is acceptable.
- **`fail`** — critical steps where continuing without a result would produce garbage output.

### Budget enforcement

After every step, the engine checks cumulative cost against `budgetLimitUsd`:

- **80% threshold** — emits `budget_warning` event
- **100% exceeded** — emits `workflow_failed { error: 'Budget exceeded' }` and stops

If no `budgetLimitUsd` is supplied, the check is skipped entirely.

## Template Interpolation

Prompts in `llm_call`, `route`, `reflect`, `plan`, `agent_call`, and `send_notification` steps support template variables resolved by `llm-runner.ts`:

| Variable              | Resolves to                                                                                                                                                                                                                                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{{input}}`           | The workflow's `inputData` (stringified)                                                                                                                                                                                                                                                                             |
| `{{input.key}}`       | A specific key from `inputData` (single level — not a nested path)                                                                                                                                                                                                                                                   |
| `{{previous.output}}` | Output of the most recently completed step                                                                                                                                                                                                                                                                           |
| `{{<stepId>.output}}` | Output of a specific earlier step, by ID                                                                                                                                                                                                                                                                             |
| `{{vars.<path>}}`     | Drills `ctx.variables` along a dotted path (e.g. `vars.__retryContext.attempt`)                                                                                                                                                                                                                                      |
| `{{trigger.<path>}}`  | An inbound run's data — the verified adapter payload (`inputData.trigger`), falling back to the resolved envelope (`inputData.triggerMeta`: channel, conversationId, …). So `{{trigger.text}}` reads the payload and `{{trigger.conversationId}}` the envelope. Empty for non-inbound runs. Works in `{{#if …}}` too |

Variables read from a frozen snapshot of `ExecutionContext`, so any step that completed earlier in the DAG walk is addressable by its `id`.

## Built-in Templates

The built-in templates are code, in `prisma/seeds/data/templates/` (`BUILTIN_WORKFLOW_TEMPLATES`). Every org's workflow builder lists them in its "Use template" dropdown, beside the org's own templates; they are not database rows (§116 t-727).

### `tpl-customer-support` — Customer Support

**Patterns:** Routing (2), RAG (14), Tool Use (5), Human-in-the-Loop (13), Guardrails (18)

```
classify (route) → [self-serve] retrieve docs → search KB → draft response
                 → [human] escalate
                 → human approval → send
```

### `tpl-content-pipeline` — Content Pipeline

**Patterns:** Planning (6), Prompt Chaining (1), Reflection (4), Parallelisation (3)

```
plan → parallel(research, audience analysis) → outline → draft → reflect(critique loop)
```

### `tpl-saas-backend` — SaaS Backend

General-purpose backend automation template combining routing, tool calls, and approval gates.

### `tpl-research-agent` — Research Agent

**Patterns:** Planning (6), RAG (14), Parallelisation (3), Multi-Agent (7), Reflection (4)

```
plan → retrieve prior art → parallel(specialist 1, specialist 2, specialist 3) → synthesise → reflect
```

### `tpl-conversational-learning` — Conversational Learning

Interactive learning flow with knowledge retrieval and adaptive questioning.

### `tpl-data-pipeline` — Data Pipeline

Data ingestion, transformation, and validation workflow with parallel processing and quality gates.

### `tpl-outreach-safety` — Outreach Safety

Content generation with multi-layer safety checks — guard rails, human approval, and evaluation scoring.

### `tpl-code-review` — Code Review

Automated code review pipeline with parallel analysis, quality scoring, and structured feedback.

### `tpl-autonomous-research` — Autonomous Research

Orchestrator-driven research workflow where the AI planner dynamically delegates to specialist agents.

### `tpl-cited-knowledge-advisor` — Cited Knowledge Advisor

**Patterns:** Tool Use (5), RAG (14), Guardrails (18), Human-in-the-Loop (13)

```
search_knowledge_base → draft_with_citations → citation_guard → [pass] expert_review
                                                              → [fail] no_grounded_answer
```

Showcases the `search_knowledge_base` capability's citation pipeline as a workflow step. Targets advisor-style agents in legal, financial, medical, and regulatory domains where verifiable sourcing is non-negotiable.

### `tpl-scheduled-source-monitor` — Scheduled Source Monitor

**Patterns:** Routing (2), Goal Setting & Monitoring (11), Evaluation & Monitoring (19)

```
fetch_source → categorise_change → route(material/minor/none) → [material] notify
                                                              → [minor|none] record_quiet_tick
```

Showcases scheduled / asynchronous workflow execution. Targets "watch a thing, alert on change" patterns — lender criteria, regulatory updates, supply-chain advisories, council commitments. Operator wires the actual cron schedule and the real source URL on the cloned `AiWorkflow` row.

### Using templates

**In the workflow builder UI:** Click the "Use template" dropdown in the toolbar, select a template, and the canvas populates with the full DAG.

**Via the API:** `GET /api/v1/admin/orchestration/workflows/templates` returns the built-ins, then the org's own templates (`?source=builtin` or `?source=custom` for one kind). Each entry carries its `workflowDefinition`; create a workflow from it with `POST /api/v1/admin/orchestration/workflows`.

**Adding a new template:** Create a new file in `prisma/seeds/data/templates/`, export a `WorkflowTemplate` object, import it in `templates/index.ts`, and append it to `BUILTIN_WORKFLOW_TEMPLATES`. The next deploy serves it to every org; nothing is seeded. The unit test will flag invalid DAGs.

## Validation

`validateWorkflow(definition)` is a pure function that checks structural validity:

```typescript
import { validateWorkflow } from '@/lib/orchestration/workflows';

const result = validateWorkflow(workflow.workflowDefinition);
if (!result.ok) {
  // result.errors: Array<{ code, message, stepId?, path? }>
}
```

### Validation checks (in order)

1. **Duplicate IDs** — flags repeated step `id` values
2. **Missing entry** — `entryStepId` must resolve to a real step
3. **Unknown targets** — every `nextSteps.targetStepId` must resolve
4. **Per-type config** — `human_approval` needs `prompt`, `tool_call` needs `capabilitySlug`, `guard` needs `rules`, `evaluate` needs `rubric`, `external_call` needs `url`, `agent_call` needs `agentSlug`
5. **Reachability** — BFS from entry; orphan steps are flagged
6. **Cycle detection** — DFS with gray/black colouring; workflows must be acyclic

### Error codes

| Code                          | Has `stepId`? | Has `path`? | Meaning                                                         |
| ----------------------------- | ------------- | ----------- | --------------------------------------------------------------- |
| `MISSING_ENTRY`               | No            | No          | `entryStepId` doesn't resolve                                   |
| `DUPLICATE_STEP_ID`           | Yes           | No          | Two steps share the same `id`                                   |
| `UNKNOWN_TARGET`              | Yes           | No          | Edge points to non-existent step                                |
| `MISSING_APPROVAL_PROMPT`     | Yes           | No          | `human_approval` missing `config.prompt`                        |
| `MISSING_CAPABILITY_SLUG`     | Yes           | No          | `tool_call` missing `config.capabilitySlug`                     |
| `MISSING_GUARD_RULES`         | Yes           | No          | `guard` (llm/regex mode) missing `config.rules`                 |
| `MISSING_GUARD_SCHEMA_NAME`   | Yes           | No          | `guard` (schema mode) missing `config.schemaName`               |
| `MISSING_EVALUATE_RUBRIC`     | Yes           | No          | `evaluate` missing `config.rubric`                              |
| `MISSING_EXTERNAL_URL`        | Yes           | No          | `external_call` missing `config.url`                            |
| `MISSING_AGENT_SLUG`          | Yes           | No          | `agent_call` missing `config.agentSlug`                         |
| `INSUFFICIENT_ROUTE_BRANCHES` | Yes           | No          | `route` step needs at least two branches                        |
| `INVALID_STEP_CONFIG`         | Yes           | No          | A setting the step refuses at run (`stepConfigErrors()`, #1133) |
| `UNREACHABLE_STEP`            | Yes           | No          | Step not reachable from entry                                   |
| `CYCLE_DETECTED`              | No            | Yes         | DAG contains a cycle                                            |

The builder UI also runs `runExtraChecks()` which adds five FE-only codes for instant canvas feedback: `DISCONNECTED_NODE`, `PARALLEL_WITHOUT_MERGE`, `MISSING_REQUIRED_CONFIG`, `CYCLE_DETECTED` (lightweight DFS, distinct from the backend's structural check), and `DANGLING_EDGE` (edges referencing deleted nodes).

### Semantic validator

`semanticValidateWorkflow()` in `lib/orchestration/workflows/semantic-validator.ts` performs DB-backed validation:

- **Model overrides** — checks that `modelOverride` values on `llm_call`, `route`, `reflect`, `guard`, `evaluate`, `plan`, and `orchestrator` steps reference real provider models
- **Capability slugs** — checks that `tool_call` steps reference active capabilities
- **Agent slugs** — checks that `agent_call` and `orchestrator` steps reference active agents

This runs on save alongside `validateWorkflow()` and returns the same error shape.

## Adding a New Step Type

Seven files need updating:

1. **`types/orchestration.ts`** — add the literal to `KNOWN_STEP_TYPES`
2. **`lib/orchestration/workflows/validator.ts`** — add per-type config checks if the new type has required config
3. **`lib/orchestration/engine/executors/<new-type>.ts`** — create the executor, call `registerStepType('<new-type>', executor)` at module scope
4. **`lib/orchestration/engine/executors/index.ts`** — add the import so the barrel picks it up
5. **`lib/orchestration/engine/step-registry.ts`** — add a `StepRegistryEntry` with icon, category, and `defaultConfig` (FE palette)
6. **`components/admin/orchestration/workflow-builder/block-editors/<new-type>-editor.tsx`** — create the config panel editor and wire it into `block-config-panel.tsx`
7. **`components/admin/orchestration/workflow-builder/extra-checks.ts`** — add required-config checks for instant canvas feedback

**Unit test** — write tests under `tests/unit/lib/orchestration/engine/executors/`.

The parity guarantee ("every FE step type has a BE executor and vice versa") is enforced by CI — a missing registration fails the engine unit tests.

### Executor signature

```typescript
type StepExecutor = (step: WorkflowStep, ctx: Readonly<ExecutionContext>) => Promise<StepResult>;

interface StepResult {
  output: unknown;
  tokensUsed: number;
  costUsd: number;
  nextStepIds?: string[]; // Override DAG edges (used by route)
}
```

Executors receive a frozen snapshot of `ExecutionContext` — they cannot mutate totals or sibling outputs. The engine merges the returned `StepResult` back into the live context.

## Example: Minimal Workflow JSON

```json
{
  "entryStepId": "step-1",
  "errorStrategy": "fail",
  "steps": [
    {
      "id": "step-1",
      "name": "Classify Intent",
      "type": "route",
      "config": {
        "classificationPrompt": "Classify the user's intent as 'question' or 'action'.",
        "routes": [
          { "label": "question", "description": "User is asking a question" },
          { "label": "action", "description": "User wants to perform an action" }
        ]
      },
      "nextSteps": [
        { "targetStepId": "step-2", "condition": "question" },
        { "targetStepId": "step-3", "condition": "action" }
      ]
    },
    {
      "id": "step-2",
      "name": "Answer Question",
      "type": "llm_call",
      "config": {
        "prompt": "Answer this question using the context: {{input}}"
      },
      "nextSteps": []
    },
    {
      "id": "step-3",
      "name": "Confirm Action",
      "type": "human_approval",
      "config": {
        "prompt": "The user wants to perform: {{input}}. Approve?"
      },
      "nextSteps": []
    }
  ]
}
```

## Related Documentation

- [Orchestration engine](../orchestration/engine.md) — runtime executor, events, checkpoint lifecycle
- [Workflow validator (service)](../orchestration/workflows.md) — validation algorithm, error codes
- [Workflow builder (UI)](./workflow-builder.md) — React Flow canvas, palette, save flow
- [Orchestration overview](./orchestration.md) — system entry point
- [Capabilities guide](./orchestration-capabilities-guide.md) — creating tools for `tool_call` steps
