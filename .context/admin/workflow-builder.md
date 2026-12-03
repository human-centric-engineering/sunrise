# Workflow builder

Visual editor for `AiWorkflow` definitions. Drag pattern blocks from a left-hand palette onto a React Flow canvas, connect handles to build a DAG, click a block to edit it in the right-hand panel. Landed in Phase 5 Session 5.1a; Session 5.1b added per-step config editors, live validation, and the save flow.

**Status:** Canvas + palette + custom nodes + per-step config editors + live validation with red-ring errors + save flow (create via details dialog, edit via direct PATCH) + **12 built-in templates** loadable from the toolbar + **live execution panel** backed by the orchestration engine (Session 5.2). The Execute button is enabled in edit mode and streams events into a sliding side panel. **Phase 5 additions:** step time estimates in palette, Copy JSON toolbar button, per-step error strategy overrides, execution cancellation, workflow definition version history.

**Core files:**

- `app/admin/orchestration/workflows/page.tsx` — list (server shell)
- `app/admin/orchestration/workflows/new/page.tsx` — create (server shell)
- `app/admin/orchestration/workflows/[id]/page.tsx` — edit (server shell, `notFound()` on 404) + `<WorkflowSchedulesTab>` below the builder
- `components/admin/orchestration/workflow-builder/` — all builder client islands
- `components/admin/orchestration/workflows-table.tsx` — list page client island (row actions: Edit, Duplicate, Delete)
- `components/admin/orchestration/executions-table.tsx` — executions list client island
- `lib/orchestration/engine/step-registry.ts` — single source of truth for pattern step metadata

**Dependency:** `@xyflow/react` (React Flow 13). First React Flow usage in the repo; the canvas / node-type / handle patterns established here will be reused by any future diagram UI.

**React Flow's credit link is hidden.** The canvas passes `proOptions={{ hideAttribution: true }}` (`workflow-canvas.tsx`), so the small "React Flow" link in the canvas corner does not show. React Flow asks anyone who hides it to subscribe to [React Flow Pro](https://reactflow.dev/pro). Sunrise keeps it hidden and leaves the licence to each app that deploys it: subscribe to React Flow Pro, or delete the prop so the link shows. In development, React Flow logs `It seems like you are hiding the attribution` to the console about a second after the canvas mounts. That warning is expected and does not affect the builder.

## Pages

| Route                                 | File                                              | Purpose                                              |
| ------------------------------------- | ------------------------------------------------- | ---------------------------------------------------- |
| `/admin/orchestration/workflows`      | `app/admin/orchestration/workflows/page.tsx`      | List, search, pagination, active toggle, delete, dup |
| `/admin/orchestration/workflows/new`  | `app/admin/orchestration/workflows/new/page.tsx`  | Empty builder — create mode                          |
| `/admin/orchestration/workflows/[id]` | `app/admin/orchestration/workflows/[id]/page.tsx` | Hydrated builder — edit mode                         |
| `/admin/orchestration/executions`     | `app/admin/orchestration/executions/page.tsx`     | Execution list, status filter, workflow filter       |

All three are async server components. The list page loads `API.ADMIN.ORCHESTRATION.WORKFLOWS + '?page=1&limit=25'` with `loadServerData` and never throws: a failed load shows the table's "Failed to load workflows" banner above the empty table, never a bare empty state (#518). The edit page loads `API.ADMIN.ORCHESTRATION.workflowById(id)` with `requireServerData(…, { notFound: true })`: a 404 renders `notFound()`, any other failure throws to the admin error boundary. On both builder pages the capabilities, agents and templates are secondary: a failed list shows a `<LoadFailedNotice>` above the builder, which still renders with that list empty.

## Layout

```
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│ BuilderToolbar — back · name · [pill] · template · Validate · Execute · Save draft · Discard · Publish…
├──────────┬────────────────────────────────────┬─────────────────────┤
│          │                                    │                     │
│ Pattern  │           Workflow Canvas          │   ConfigPanel       │
│ Palette  │         (React Flow 13)            │  (shown on select)  │
│ 240px    │              flex-1                │       320px         │
│          │                                    │                     │
│  Agents  │        [llm_call]→[route]          │  Step type badge    │
│  Decisions│            ↓     ↓                │  Name (editable)    │
│  Inputs  │          [chain]                   │  Step id (copy)     │
│  Outputs │                                    │  Config JSON (RO)   │
│          │     Background · Controls · MiniMap│  Delete             │
└──────────┴────────────────────────────────────┴─────────────────────┘
```

When nothing is selected the right column collapses. In **create** mode the Execute button is disabled with a `title="Save the workflow before executing"` tooltip — you can only run a persisted workflow. In **edit** mode Execute opens an input dialog and then slides in an `ExecutionPanel` on the right.

### Publish status pill (edit mode only)

Sits between the workflow-name input and the action buttons. Three states:

| State                       | When                                                 | Style   |
| --------------------------- | ---------------------------------------------------- | ------- |
| `Editing draft`             | `draftDefinition` is set (any unpublished work)      | Amber   |
| `Up to date — vN published` | No draft, latest version is published                | Emerald |
| `No version published`      | `publishedVersionId` is null (legacy workflows only) | Muted   |

The pill's `title` attribute spells out what each state means: in particular,
"Editing draft" carries the explicit note that scheduled and webhook-triggered
executions still pin to the published version, so admins know iteration is
safe.

### Save draft / Publish… / Discard draft

- **Save draft** — replaces the old "Save changes". PATCHes the canvas to
  `draftDefinition`. Doesn't validate beyond Zod parse — half-built drafts
  are intentionally allowed.
- **Publish…** — opens `<PublishDialog>` with an optional change-summary
  textarea (max 500 chars). On confirm, POSTs `/publish`, which validates
  Zod + structural + each step's settings against its executor's schema +
  semantic before writing the new version, so a setting the step would refuse
  at run time (an agent step's tool-call cap over 20) is refused here. Disabled when
  there is no draft, when validation errors are present, or while a publish
  is in flight.
- **Discard draft** — only renders when a draft exists. Confirms via a native
  `window.confirm`, POSTs `/discard-draft`, then reloads the canvas from the
  published snapshot.

Both actions update the status pill in place without a hard refresh.

**A workflow that moved on** (§122 t-900). The builder holds the
`definitionVersion` it loaded and sends it as `If-Match` on save, publish and
discard, adopting the one each returns (or reloads, after a discard or a
rollback). When another admin or an erasure has changed the draft or the
published version since, the write is refused with 412 and the builder shows
`<StaleSaveNotice>` above the canvas instead of a red error. The canvas is
untouched. The builder does not track which edits are unsaved, so the notice
says reloading discards them and offers **Copy my changes** (the canvas JSON,
as **Copy JSON** gives it) before **Reload**. See
[Data erasure → The workflow builder](../privacy/data-erasure.md#the-workflow-builder-version-t-900).

## Step registry

`lib/orchestration/engine/step-registry.ts` is the data-driven source of truth for pattern step types. The palette iterates over `STEP_REGISTRY` and renders one draggable block per entry; the `PatternNode` custom node looks entries up by `type` for its icon and colour, and calls `getStepOutputs(type, config)` for dynamic output handle counts and labels.

**Entry shape:**

```ts
interface StepRegistryEntry {
  type: WorkflowStepType;
  label: string;
  description: string;
  category: 'orchestration' | 'agent' | 'decision' | 'input' | 'output';
  icon: LucideIcon;
  inputs: number; // handle count on target side
  outputs: number; // handle count on source side (route: 2, parallel: 3, rest: 1)
  relatedPatterns: readonly number[]; // canonical patterns this step implements; [] is honest
  estimatedDuration: string; // human-readable hint, e.g. "~2-5s"
  defaultConfig: Record<string, unknown>;
}
```

Each entry carries an `estimatedDuration` hint displayed in the palette below the description (e.g. `"~2-5s"`, `"varies"`, `"manual"`).

`relatedPatterns` lists the canonical Agentic Design Pattern numbers (1–21) the step is most strongly associated with. The relationship is many-to-many — see `.context/orchestration/patterns-and-steps.md`. An empty array (`external_call`, `send_notification`, `report`) is the truthful answer when no canonical pattern fits, and the palette renders no "Learn more" link in that case.

**Seventeen entries:**

| Type                | Label             | Category      | Outputs | Related patterns |
| ------------------- | ----------------- | ------------- | ------- | ---------------- |
| `llm_call`          | LLM Call          | agent         | 1       | 1                |
| `chain`             | Chain Step        | agent         | 1       | 1                |
| `route`             | Route             | decision      | 2       | 2                |
| `parallel`          | Parallel          | decision      | 3       | 3                |
| `reflect`           | Reflect           | agent         | 1       | 4                |
| `tool_call`         | Tool Call         | input         | 1       | 5                |
| `plan`              | Plan              | agent         | 1       | 6                |
| `human_approval`    | Human Approval    | decision      | 1       | 13               |
| `rag_retrieve`      | RAG Retrieve      | input         | 1       | 14               |
| `guard`             | Guard             | decision      | 2       | 18               |
| `evaluate`          | Evaluate          | decision      | 1       | 19               |
| `external_call`     | External Call     | input         | 1       | —                |
| `agent_call`        | Agent Call        | agent         | 1       | 7, 15            |
| `send_notification` | Send Notification | output        | 1       | —                |
| `orchestrator`      | Orchestrator      | orchestration | 1       | 6, 7             |
| `supervisor`        | Supervisor        | decision      | 1       | 19               |
| `report`            | Report            | output        | 1       | —                |

### Supervisor step

A `supervisor` step runs an **independent post-hoc audit** of the execution. A judge model (configurable via `EVALUATION_JUDGE_MODEL`) reads the full step trace plus the workflow's input + output and emits a structured verdict with evidence-cited strengths and weaknesses.

Anti-optimism mechanics are structural:

- Forced JSON output (`verdict`, `score`, `strengths[]`, `weaknesses[]`, `anomalies[]`, `unverifiedAreas[]`, `confidence`).
- Post-hoc citation validator strips any citation whose `evidenceStepId` doesn't exist in the trace or whose `evidenceQuote` isn't a verbatim substring of the cited step's output. Stripped citations land in `supervisorReport.invalidCitations[]`.
- Verdict downgrades when `minWeaknesses` floor breaks (pass → concerns → fail).
- Independent judge model (judge ≥ subject is standard practice).
- Mandatory `unverifiedAreas[]` makes blind spots first-class.
- Temperature 0.2; one retry at temperature 0 on parse failure; double-failure produces `inconclusive` verdict (never throws).

**Persisted columns** on `AiWorkflowExecution`: `supervisorVerdict`, `supervisorScore`, `supervisorReport`, `supervisorReviewedAt`. Written via the generic `StepResult.contextPatch` mechanism (allowlisted in `lib/orchestration/engine/orchestration-engine.ts:drainContextPatch`) so the supervisor and any future post-hoc audit step share one write path. When the patch carries a `supervisorReport`, the engine reads the run's stored verdict under its row lock and archives it into `previousVerdicts[]`, by the same rule the retroactive review route uses (`lib/orchestration/supervisor/verdict-history.ts`), so a retried run's supervisor step keeps the history.

**Run-time toggle.** The "Execute workflow" dialog renders a **"Run neutral supervisor review"** checkbox when the workflow contains a `supervisor` step. Pre-checked from the step's `defaultEnabled` config. On submit, the dialog injects `inputData.__runSupervisor: <boolean>`. When explicitly false, the executor short-circuits with `expectedSkip: true` — no judge-model tokens billed.

**Retroactive review.** Any past terminal execution can be supervised on demand via the **"Review this execution"** button on `ExecutionDetailView` (POST `/api/v1/admin/orchestration/executions/:id/review`). Useful for workflows whose template doesn't include the step or runs where the operator skipped at trigger time.

**Adding a new step type:** append an entry to `STEP_REGISTRY`. The palette, the `PatternNode`, and any future registry-driven consumer will pick it up automatically — no new component, no new JSX.

**FE/BE split:** this registry remains FE-only — it pulls in `lucide-react` icons for the palette so it cannot be imported from server code. Session 5.2 added a parallel **executor registry** at `lib/orchestration/engine/executor-registry.ts` with one `StepExecutor` per step type. A unit test enforces that both registries cover the same set of `WorkflowStepType`s, so a new step can never land with only FE or only BE support. See [`../orchestration/engine.md`](../orchestration/engine.md) for the executor contract.

### Category → colour map

All five categories have a matching entry in `STEP_CATEGORY_COLOURS` driving the node and palette chip Tailwind classes:

| Category        | Tailwind palette                                                  | Intent                              |
| --------------- | ----------------------------------------------------------------- | ----------------------------------- |
| `orchestration` | purple (`bg-purple-50` / `border-purple-300` / `text-purple-900`) | Meta-level multi-agent coordination |
| `agent`         | blue (`bg-blue-50` / `border-blue-300` / `text-blue-900`)         | LLM-facing work                     |
| `decision`      | amber (`bg-amber-50` / `border-amber-300` / `text-amber-900`)     | Branching or human-gated decisions  |
| `input`         | slate (`bg-slate-50` / `border-slate-300` / `text-slate-900`)     | Inputs and retrieval                |
| `output`        | emerald (`bg-emerald-50` / `border-emerald-300` / `text-…`)       | Fan-out / join steps                |

## Custom node type

`components/admin/orchestration/workflow-builder/node-types/pattern-node.tsx` is **one** React Flow custom node used for every pattern step. It reads `data.type` and calls `getStepOutputs(data.type, data.config)` for dynamic output handle count and labels — icon and category colour come from the registry entry.

- `inputs === 1`: one target handle stacked at the vertical midpoint.
- Output handles are computed dynamically: `guard` always shows 2 (Pass/Fail), `route` shows one per `config.routes` entry, `parallel` shows one per `config.branches` entry. Handles are stacked vertically with labels rendered beside each handle.
- `selected === true`: node root gets `ring-2 ring-primary shadow-md`.

`nodeTypes` is exported as a frozen module-scope object from `node-types/index.ts` — this is the React Flow recommended pattern and prevents unnecessary re-renders of custom node components.

## Canvas interactions

| Action                     | Effect                                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drag palette block         | HTML5 DnD — `dataTransfer.setData('application/reactflow', type)`                                                                                                     |
| Drop on canvas             | `onDrop` reads the type, **validates** against the registry, then `addNode()`                                                                                         |
| Drag from output handle    | React Flow `onConnect` → auto-labels the edge from the output handle's label (via `getStepOutputs`), then `addEdge({ ...connection, type: 'default', label }, edges)` |
| Click a node               | `setSelectedNodeId(id)` → right panel opens                                                                                                                           |
| Click the pane             | `setSelectedNodeId(null)` → right panel closes                                                                                                                        |
| Delete button (right pane) | Removes the node and every edge that references it                                                                                                                    |
| Scroll / pinch / pan       | Native React Flow (Controls + MiniMap included)                                                                                                                       |

**Snap to grid:** `snapToGrid` is on with `snapGrid={[16, 16]}`. Keeps casually-placed nodes visually aligned.

**Drop payload validation:** `onDrop` rejects any `application/reactflow` value that isn't in `STEP_REGISTRY` — a defensive check so we never materialise a node from an unknown string (security-review note).

## Block configuration panel

`components/admin/orchestration/workflow-builder/block-config-panel.tsx` — the right-hand panel. Session 5.1b replaced the read-only `config-panel.tsx` shell with a type-switched editor surface.

Structure (top to bottom):

- Read-only type badge (category colour + icon + label) and a **Delete** button that removes the node + incident edges and clears the selection.
- Editable **Name** `<Input>` with `<FieldHelp title="Step name">`. Writes back via `onLabelChange(id, value)`.
- Editable **Description (optional)** `<Textarea>` (3 rows, 500-char `maxLength`, inline counter) with `<FieldHelp title="Step description">`. Writes back via `onDescriptionChange(id, value)`; round-trips through `PatternNodeData.description` ↔ `WorkflowStep.description` via `workflow-mappers.ts`. See § Step description below for authoring guidance.
- Read-only **Step ID** with a copy-to-clipboard button. IDs are generated via `makeStepId()` (`step_<random8>`) and never change.
- A type-specific **editor** section picked from `block-editors/` via a single `switch (node.data.type)`. Each editor receives `{ config, onChange, capabilities? }` per the `EditorProps<TConfig>` interface in `block-editors/index.ts`. `onChange(partial)` bubbles to `onConfigChange(nodeId, partial)` on the builder shell, which shallow-merges the partial into `data.config`.
- An **Error handling** section (below the type-specific editor) with:
  - **Strategy** Select: "Inherit from workflow" (default), "Retry", "Fallback", "Skip", "Fail". Writes `config.errorStrategy` (or `undefined` for inherit).
  - Conditional **Retry count** number input (0–10, default 2) when strategy is "Retry". Writes `config.retryCount`.
  - Conditional **Fallback step ID** text input when strategy is "Fallback". Writes `config.fallbackStepId`.

**One panel, one switch.** Matches the "one `PatternNode` for all step types" decision from 5.1a: adding a new step type means one new `case` and one new editor file — no new panel component, no new shell wiring.

### Block editors

All editors live under `components/admin/orchestration/workflow-builder/block-editors/`. Every non-trivial field carries a `<FieldHelp title="…">` ⓘ popover; copy voice mirrors `agent-form.tsx`.

| Type                | Editor                      | Fields (default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `llm_call`          | `llm-call-editor.tsx`       | `prompt` (Textarea), `modelOverride` (model picker, optional — writes `provider::model`), `temperature` (number, 0.7), `maxTokens` (number, optional), `responseFormat` (Select: text/json, default text)                                                                                                                                                                                                                                                                                         |
| `chain`             | `chain-editor.tsx`          | Placeholder card — sub-step tree editor lands in Session 5.1c                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `route`             | `route-editor.tsx`          | `classificationPrompt` (Textarea), dynamic `routes: { label }[]` list with add / remove                                                                                                                                                                                                                                                                                                                                                                                                           |
| `parallel`          | `parallel-editor.tsx`       | `timeoutMs` (number, 60000), `stragglerStrategy` (Select: `wait-all` only; `first-success` reserved for future use)                                                                                                                                                                                                                                                                                                                                                                               |
| `reflect`           | `reflect-editor.tsx`        | `critiquePrompt` (Textarea), `maxIterations` (number, 3), `modelOverride` (model picker, optional — writes `provider::model`), `temperature` (number, 0.3)                                                                                                                                                                                                                                                                                                                                        |
| `tool_call`         | `tool-call-editor.tsx`      | `capabilitySlug` (Select populated from pre-fetched capabilities list; shows description for current selection)                                                                                                                                                                                                                                                                                                                                                                                   |
| `plan`              | `plan-editor.tsx`           | `objective` (Textarea), `maxSubSteps` (number, 5), `modelOverride` (model picker, optional — writes `provider::model`), `temperature` (number, 0.3)                                                                                                                                                                                                                                                                                                                                               |
| `human_approval`    | `human-approval-editor.tsx` | `prompt` (Textarea), `timeoutMinutes` (number, 60), `notificationChannel` (Select: `in-app` / `email` / `slack`; last two stubbed)                                                                                                                                                                                                                                                                                                                                                                |
| `rag_retrieve`      | `rag-retrieve-editor.tsx`   | `query` (Textarea), `topK` (number, 5), `similarityThreshold` (number, step 0.05, 0.7), `filters` (Textarea, JSON metadata filters, optional)                                                                                                                                                                                                                                                                                                                                                     |
| `guard`             | `guard-editor.tsx`          | `rules` (Textarea, hidden in schema mode), `mode` (Select: `llm` / `regex` / `schema`), `failAction` (Select: `block` / `flag`), `maxRetries` (number 0–10, shown only when `failAction` is `block`), `modelOverride` (model picker, LLM mode only), `temperature` (number, LLM mode only), `schemaName` (Input, schema mode only — registry slug from `lib/orchestration/schemas/registry.ts`), `inputStepId` (Input, schema mode only — step whose output is validated; blank = workflow input) |
| `evaluate`          | `evaluate-editor.tsx`       | `rubric` (Textarea), `scaleMin` (number, 1), `scaleMax` (number, 5), `threshold` (number, 3), `modelOverride` (model picker, optional — writes `provider::model`), `temperature` (number, 0.7)                                                                                                                                                                                                                                                                                                    |
| `external_call`     | `external-call-editor.tsx`  | `url` (Input), `method` (Select), `headers` (key-value editor), `bodyTemplate` (Textarea), `responseTransform` (Select: none/jmespath/template + expression Textarea), `authType` (Select), `authSecret` (Input)                                                                                                                                                                                                                                                                                  |
| `orchestrator`      | `orchestrator-editor.tsx`   | `plannerPrompt` (Textarea), `availableAgentSlugs` (multi-checkbox from agents list), `selectionMode` (Select: auto/all), `maxRounds` (number, 3), `maxDelegationsPerRound` (number, 5), `timeoutMs` (number displayed as seconds, 120), `budgetLimitUsd` (number, optional), `modelOverride` (model picker, optional — writes `provider::model`), `temperature` (number, 0.3)                                                                                                                     |
| `agent_call`        | `agent-call-editor.tsx`     | `agentSlug` (Select populated from pre-fetched agents list), `message` (Textarea), `mode` (single-turn / multi-turn Select), `maxToolIterations` (number Input), `maxTurns` (number Input, shown in multi-turn mode)                                                                                                                                                                                                                                                                              |
| `send_notification` | `notification-editor.tsx`   | `channel` (Select: email/webhook), `bodyTemplate` (Textarea); conditional: `to` (Input, email channel), `subject` (Input, email), `webhookUrl` (Input, webhook channel)                                                                                                                                                                                                                                                                                                                           |

**Capabilities fetch.** The builder shell calls `apiClient.get(API.ADMIN.ORCHESTRATION.CAPABILITIES, { params: { limit: 100 } })` once on mount and passes the result down as `props.capabilities` to `BlockConfigPanel`. `tool-call-editor.tsx` validates the selected slug against this list before calling `onChange`, so an unknown slug can never reach the config.

**Route branch labels.** `route-editor.tsx` writes to `config.routes = [{ label }]`. Each label maps to an output handle on the node. When a user draws an edge from a specific output handle, `onConnect` auto-labels the edge with the corresponding output label (lowercased). `flowToWorkflowDefinition` also derives the `condition` from `sourceHandle` when no explicit label is set, ensuring edges reconnect to the correct handles on reload.

**Dynamic handle counts.** `getStepOutputs(type, config)` in `step-registry.ts` computes the output count and labels dynamically from step config: `guard` always returns 2 (Pass/Fail), `route` derives from `config.routes` length, `parallel` derives from `config.branches` length. `PatternNode` calls this function to render the correct number of source handles. Adding or removing branches in the editor immediately updates the node's handle count on the canvas.

### Default configuration

`lib/orchestration/engine/step-registry.ts` holds a `defaultConfig` per entry that matches the editor fields. Dropping a fresh block onto the canvas gives it sensible initial values so the first validation pass highlights only the empty _required_ fields.

### Step description

Optional field on every step. One or two sentences explaining what the step does and what it contributes downstream — operator-facing, not author-facing. Shown only inside the expanded accordion body of the execution trace viewer (a muted paragraph at the top of the expanded row, above the input / output panes). The collapsed row stays compact; the description is reveal-on-expand only.

Authoring guidance (used to backfill every step in the 12 seed templates):

- Write to the operator reading a trace, not to the workflow author.
- Explain _what happens to the result_, not the step type — names already carry the verb.
- Mention placeholder-replacement steps (e.g. "Replace with your real source after cloning the template") when relevant.
- Skip it when the step name is already self-explanatory — empty is better than a description that adds noise.

The textarea has `maxLength={500}` matching `workflowStepSchema.description.max(500)` (`lib/validations/orchestration.ts`). `.trim()` is applied at parse time so a paste-with-blank-lines doesn't persist. Round-trip wiring lives in `workflow-mappers.ts` (`PatternNodeData.description` ↔ `WorkflowStep.description`); the engine carries the description onto every `ExecutionTraceEntry` it yields (six `trace.push` sites in `orchestration-engine.ts`) and onto the `step_started` SSE event so the live execution panel surfaces it without waiting for the persisted trace.

## Validation

Live validation runs client-side on every change, **debounced at 300ms**:

```
nodes/edges change ─┐
                    ├─► setTimeout(300) ─► flowToWorkflowDefinition
                    ┘                      ├─► validateWorkflow()  (authoritative backend-aligned)
                                           └─► runExtraChecks()    (FE-only)
                                                ├─► setValidationErrors(combined)
                                                └─► setNodes(prev => mark data.hasError)
```

- **`validateWorkflow(def).errors`** — from `lib/orchestration/workflows/validator.ts`. Covers `MISSING_ENTRY`, `UNKNOWN_TARGET`, `UNREACHABLE_STEP`, `CYCLE_DETECTED`, `DUPLICATE_STEP_ID`, `MISSING_APPROVAL_PROMPT`, `MISSING_CAPABILITY_SLUG`, `MISSING_GUARD_RULES`, `MISSING_GUARD_SCHEMA_NAME`, `MISSING_EVALUATE_RUBRIC`, `MISSING_EXTERNAL_URL`, `MISSING_AGENT_SLUG`, `INSUFFICIENT_ROUTE_BRANCHES` (13 codes total). This is the authoritative validator — the backend runs the same code on POST / PATCH. Note: guard steps validate either `rules` (llm/regex modes) or `schemaName` (schema mode), so the validator emits exactly one of `MISSING_GUARD_RULES` / `MISSING_GUARD_SCHEMA_NAME` depending on `config.mode`.
- **`runExtraChecks(nodes, edges)`** — `components/admin/orchestration/workflow-builder/extra-checks.ts`. Pure TS. Five FE-only checks that run alongside the backend validator for instant canvas feedback:
  - `DISCONNECTED_NODE` — a non-entry node with zero incoming **and** zero outgoing edges.
  - `PARALLEL_WITHOUT_MERGE` — a `parallel` step whose branches never reconverge at a single downstream node.
  - `MISSING_REQUIRED_CONFIG` — type-specific emptiness: `llm_call.prompt`, `tool_call.capabilitySlug`, `human_approval.prompt`, `route.classificationPrompt`, `route.routes.length ≥ 2`, `rag_retrieve.query`, `plan.objective`, `reflect.critiquePrompt`, `guard.rules`, `evaluate.rubric`, `external_call.url`, `orchestrator.plannerPrompt`, `orchestrator.availableAgentSlugs`, `agent_call.agentSlug`, `agent_call.message`, `send_notification.bodyTemplate` (plus channel-specific checks). Some of these duplicate backend checks so the red ring appears instantly on the canvas without waiting for a save round-trip.
  - `CYCLE_DETECTED` — lightweight DFS cycle detection on the React Flow graph. Distinct from the backend's structural cycle check — the FE version runs on every debounced change for instant feedback.
  - `DANGLING_EDGE` — edges whose source or target node no longer exists. React Flow can leave these behind after node deletion; `flowToWorkflowDefinition` silently filters them, but the user should know.

`ExtraCheckError` has the same `{ code, message, stepId? }` shape as the core validator's `WorkflowValidationError`, so the summary panel merges both lists without any type gymnastics.

### Red ring on the canvas

`PatternNode` reads a transient `data.hasError: boolean` flag. The debounced effect in `workflow-builder.tsx` builds a `Set<string>` of stepIds from the combined error list and shallow-merges `hasError` into each node. The custom node renders `ring-2 ring-red-500 dark:ring-red-400` when set and falls back to `ring-primary` for the normal selected state. A visually-hidden `<span className="sr-only">Step has validation errors</span>` is emitted so screen readers announce the state.

`hasError` is **UI state, not config**. `flowToWorkflowDefinition` only serialises `node.data.config`, so the flag never reaches the stored `WorkflowDefinition`.

### Summary panel

`validation-summary-panel.tsx` renders above the canvas with `role="status" aria-live="polite"`, so the AT layer announces changes even when the user has not clicked Validate. Each error row is a button that calls `onFocusNode(stepId)`, which the builder shell wires to `useReactFlow().setCenter(node.position.x + 100, node.position.y + 40, { zoom: 1.2, duration: 400 })`. Errors without a `stepId` (e.g. `MISSING_ENTRY`) render as disabled buttons.

The **Validate** toolbar button does not fire any network request — validation is cheap and local. It simply calls `summaryPanelRef.current?.scrollIntoView({ behavior: 'smooth' })` so the panel pops into view and the aria-live update re-announces.

## Cost banner and per-node cost tinting

`workflow-resource-summary.tsx` renders a band above the canvas that combines the existing capabilities / agents resource list with a **live cost-vs-cap banner**. The banner shows the projected mid estimate against the workflow's effective per-execution cap (workflow override → org default → no cap configured), colour-banded so an operator sees runaway draft cost before they publish.

Driven by `use-workflow-cost-estimate.ts`, which:

- Posts the in-memory `WorkflowDefinition` to `POST /api/v1/admin/orchestration/workflows/:id/cost-estimate` on every (debounced 800 ms) canvas edit. See `.context/orchestration/cost-estimation.md` for the endpoint contract.
- Skips entirely in create mode (no workflowId yet) and on empty drafts.
- Keys the debounce on a `JSON.stringify(definition)` content hash rather than object identity — React Flow churns the array refs on every interaction (selection, hover, drag), and identity-based gating would clear-then-reschedule the timer on every micro-update, leaving the banner stuck on "Estimating cost…" forever.
- Returns `effectiveCapUsd` from the backend (resolution: `workflow.maxCostPerExecutionUsd` → `defaultMaxCostPerExecutionUsd` → null) so the UI doesn't repeat the lookup chain.

### Banner colour bands

| Band   | Condition                              | Style                      | Headline                                                 |
| ------ | -------------------------------------- | -------------------------- | -------------------------------------------------------- |
| `ok`   | Cap null/0, or projected < 50% of cap  | Neutral (muted-foreground) | `Projected $X per run · cap $Y` (or "no cap configured") |
| `warn` | Projected ≥ 50% and < 100% of cap      | Amber (`bg-amber-50` etc.) | `Projected $X — N% of the $Y cap`                        |
| `over` | Projected ≥ 100% of cap (cap non-null) | Red (`bg-red-50` etc.)     | `Projected $X — exceeds the $Y per-execution cap`        |

The right-hand cluster always shows the `basedOn` badge (`empirical` / `heuristic`) and the `$low–$high` range. USD formatting: `$0.00` for zero, `<$0.01` for sub-cent values, otherwise two-decimal dollars. Banner is best-effort guidance; the runtime cost-cap layer (`.context/orchestration/engine.md`) is what actually aborts a run.

### Per-node tinting (`costBand`)

The builder's draft-cost effect propagates a transient `costBand` field onto each `PatternNode` based on the same estimate's `perStep` breakdown:

- `share = step.costUsd / effectiveCapUsd`
- `share ≥ 1.0` → `costBand: 'over'` → red ring
- `share ≥ 0.25` → `costBand: 'warn'` → amber ring
- Otherwise the band is cleared

Thresholds are slightly more sensitive than the banner's (0.25 vs 0.5 for warn) so individual problem steps light up before the whole workflow does, giving the operator a fix target.

`PatternNode` paints the ring **subject to two precedence rules**:

1. **Validation errors override cost.** A step that's both invalid (red `ring-red-500`) AND expensive shows only the validation ring — the validation fix needs to happen before the cost conversation makes sense.
2. **Cost band suppresses the "selected" ring.** When a node is selected AND has a cost band, the amber/red ring wins over `ring-primary`.

Each band also renders an `sr-only` label ("Step projected to consume a large share of the cost cap" / "Step alone projected to exceed the per-execution cost cap") for screen-reader users.

The `costBand` field is never persisted — `flowToWorkflowDefinition` strips it on serialise the same way it strips `hasError`. The full lifecycle (estimate fetch → effect → node data → ring) is recomputed on every debounced edit, and the effect's "only write when changed" guard avoids React Flow churn.

## Saving

`components/admin/orchestration/workflow-builder/workflow-save.ts` is a pure helper that serialises React Flow state via `flowToWorkflowDefinition(nodes, edges, { errorStrategy })` and POSTs or PATCHes via `apiClient`. Keeping it outside the React component makes it trivial to unit-test.

Request body shape for both create and edit:

```ts
{
  name: string;
  slug: string;
  description: string;
  workflowDefinition: WorkflowDefinition; // { steps, entryStepId, errorStrategy }
  isTemplate: boolean;
  maxCostPerExecutionUsd: number | null; // runaway-loop guard, improvement #39
}
```

### Create flow (first save)

The POST schema requires `slug` and `description`, which the canvas does not capture. On the **first** create save the builder shell opens `WorkflowDetailsDialog` (shadcn `<Dialog>`) to collect:

- **Slug** — auto-derived from the workflow name via a local `slugify()` helper, but the dialog stops auto-deriving once the user types in the slug field (`slugTouched` state). Validated against `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` before the Confirm button enables.
- **Description** — free-text, required non-empty.
- **Error strategy** — Select over `fail` / `retry` / `skip` / `fallback`, defaults to `fail`. Threaded through `flowToWorkflowDefinition` opts. Individual steps can override this via the block config panel's error handling section.
- **Per-execution cost cap (USD)** — Optional number input bound to `AiWorkflow.maxCostPerExecutionUsd`. Min 0.01, max 10,000. Leave blank to inherit the org-wide default (Settings → Orchestration). When set, every execution of this workflow inherits the cap unless the caller passes an explicit `budgetLimitUsd` override. The runaway-loop guard from improvement #39 — see `.context/orchestration/engine.md` for the resolution chain and breach semantics.
- **Is template** — Checkbox, default false.

Confirming calls `performSave(resolved)` → `saveWorkflow()` → on success `router.push('/admin/orchestration/workflows/:id')`. On subsequent saves the shell holds the resolved `details` in state and skips the dialog.

### Edit flow

The edit page seeds `details` from the fetched `AiWorkflow` in `initialState()`, so the details dialog never opens — the Save button calls `performSave(details)` directly, which PATCHes `API.ADMIN.ORCHESTRATION.workflowById(id)` and calls `router.refresh()` to pick up the updated record.

### Error surfacing

Save errors render as an inline red alert above the canvas (`role="alert"` + `AlertCircle` icon). The same pattern as `agent-form.tsx` — no toast library in the repo. `APIClientError.message` is sanitised by the API client before it reaches the builder; we log the full error via `logger.error('Workflow save failed', …)` and show `err.message` (already server-sanitised) to the user.

### Toolbar wiring

`builder-toolbar.tsx` accepts `{ onValidate, onSave, onExecute, onCopyJson, onSaveAsTemplate, savingAsTemplate, savedAsTemplate, onTemplateSelect, templatesDisabled, saving, hasErrors, mode }`. **Copy JSON** (`ClipboardCopy` icon) copies the current canvas as a `WorkflowDefinition` JSON to the clipboard with `_layout` keys stripped via `stripLayout()`. The Save button renders a `Loader2` spinner while `saving === true` and applies `ring-2 ring-red-500/60` when `hasErrors === true` to draw attention to the summary panel. Execute is **disabled** in create mode with `title="Save the workflow before executing"` and **enabled** in edit mode, where clicking it fires `onExecute` — see [Execution panel](#execution-panel) below.

**Save as template** — visible only in edit mode (`BookmarkPlus` icon). Calls `POST /api/v1/admin/orchestration/workflows/:id/save-as-template`, which clones the current definition into a new `isTemplate: true` row with a generated slug. Shows a spinner while in flight and a checkmark for 2.5 s on success. Errors surface via the save-error alert.

## Templates

12 built-in composition recipes live in code (`BUILTIN_WORKFLOW_TEMPLATES`) and are served to every org, alongside that org's own templates, by `GET /api/v1/admin/orchestration/workflows/templates` (`lib/orchestration/workflows/template-catalogue.ts`). They are not database rows (§116 t-727). The builder pages prefetch the catalogue server-side, parse it with `templateCatalogueSchema` (`template-types.ts`), and pass it as `initialTemplates` props — the same pattern used for capabilities. Picking a template loads its definition onto the canvas; saving creates the org's own workflow.

**Definitions** (all under `prisma/seeds/data/templates/`; the directory name is historical, nothing is seeded from it):

Patterns column mirrors each template's `patterns[]` array — see `types/orchestration.ts` (`KNOWN_PATTERNS`) for the canonical 21 and `.context/orchestration/patterns-and-steps.md` for the layered model.

| File                              | Template                                         | Patterns                                                                                                         |
| --------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `types.ts`                        | `WorkflowTemplate` shape                         | —                                                                                                                |
| `customer-support.ts`             | Customer Support                                 | Routing (2), Tool Use (5), HITL (13), RAG (14), Guardrails (18)                                                  |
| `content-pipeline.ts`             | Content Pipeline                                 | Prompt Chaining (1), Parallelisation (3), Reflection (4), Planning (6)                                           |
| `saas-backend.ts`                 | SaaS Backend                                     | Prompt Chaining (1), Routing (2), Tool Use (5), Resource-Aware Optimisation (16)                                 |
| `research-agent.ts`               | Research Agent                                   | Parallelisation (3), Reflection (4), Planning (6), Multi-Agent (7), RAG (14)                                     |
| `conversational-learning.ts`      | Conversational Learning                          | Prompt Chaining (1), Tool Use (5), Memory (8), Learning & Adaptation (9), Evaluation & Monitoring (19)           |
| `code-review.ts`                  | Code Review Agent                                | Prompt Chaining (1), Parallelisation (3), Reflection (4), Guardrails (18), Evaluation & Monitoring (19)          |
| `data-pipeline.ts`                | Data Pipeline + Quality Gate                     | Parallelisation (3), Tool Use (5), Inter-Agent Communication (15), Guardrails (18), Evaluation & Monitoring (19) |
| `outreach-safety.ts`              | Multi-Channel Outreach                           | Routing (2), HITL (13), Inter-Agent Communication (15), Guardrails (18), Evaluation & Monitoring (19)            |
| `autonomous-research.ts`          | Autonomous Research                              | Multi-Agent Collaboration (7), RAG (14), Guardrails (18), Evaluation (19)                                        |
| `cited-knowledge-advisor.ts`      | Cited Knowledge Advisor                          | Tool Use (5), HITL (13), RAG (14), Guardrails (18)                                                               |
| `scheduled-source-monitor.ts`     | Scheduled Source Monitor                         | Routing (2), Goal Setting & Monitoring (11), Evaluation & Monitoring (19)                                        |
| `inbound-conversation-handler.ts` | Inbound Conversation Handler                     | Tool Use (5), Memory Management (8)                                                                              |
| `index.ts`                        | `BUILTIN_WORKFLOW_TEMPLATES` barrel + re-exports | —                                                                                                                |

**Template shape** (seed-side `WorkflowTemplate` in `types/orchestration.ts`):

```ts
interface WorkflowTemplate {
  slug: string;
  name: string;
  shortDescription: string;
  patterns: { number: number; name: string }[];
  flowSummary: string;
  useCases: { title: string; scenario: string }[];
  workflowDefinition: WorkflowDefinition;
}
```

**UI-side type** (`TemplateItem` in `components/.../template-types.ts`):

The `toTemplateItem()` mapper converts a catalogue entry (from `GET /workflows/templates`) into a `TemplateItem`, Zod-parsing `workflowDefinition` and `metadata`. `metadata` is `WorkflowTemplateMetadata` (`flowSummary`, `useCases`, `patterns`): built from the code definition for a built-in, and read from the row's `metadata` column for an org's own template.

Each recipe has 3–6 step types with realistic (non-stub) config. Every `tool_call` references one of the built-in capability slugs: `search_knowledge_base`, `get_pattern_detail`, `estimate_workflow_cost`, `escalate_to_human`. Every `llm_call` has a non-empty prompt. Every `route` has ≥2 branches and all parallel branches reconverge — each template passes both `validateWorkflow()` and `runExtraChecks()` out of the box.

### Dropdown → dialog → canvas

1. **Use template** button in `builder-toolbar.tsx` is a shadcn `DropdownMenu`. It renders one `DropdownMenuItem` per template (passed via `templates` prop from prefetched API data) showing `name` + `description`, and calls `onTemplateSelect(template)` on click.
2. The builder shell opens `TemplateDescriptionDialog` (`components/admin/orchestration/workflow-builder/template-description-dialog.tsx`) — a shadcn `Dialog` displaying name, description, pattern badges, use cases, and flow summary, with a confirm button whose copy flips based on canvas state:
   - Empty canvas → **Use this template** (no warning).
   - Canvas with nodes → **Replace canvas with template** plus an amber `role="alert"` warning that loading will replace every node and edge.
3. Confirming runs `handleTemplateConfirm()`: `workflowDefinitionToFlow(template.workflowDefinition)` produces the new nodes/edges, the shell calls `setNodes` / `setEdges` / `setWorkflowName`, clears selection + save error, and closes the dialog. The mapper is the exact same helper the edit page uses to hydrate an existing workflow, so layout metadata is preserved.

### Edit-mode scoping

Templates can only be loaded on a new workflow. In edit mode the shell passes `templatesDisabled={true}` and the toolbar renders every dropdown item with `disabled` plus a hint (`"Templates can only be loaded on a new workflow."`) — loading a template into an existing workflow would clobber the admin's definition and there is no undo.

### Retired rows

Until §116 t-727 a seed (`004-builtin-templates`) mirrored each built-in into an install-org `AiWorkflow` row with `isTemplate: true`. That seed is gone, and migration `20260930120000_retire_builtin_template_rows` soft-deletes the rows it wrote: each is switched off (`isActive: false`) and stops being a template (`isTemplate: false`), and the row, its versions and its executions are kept. On an upgraded install they appear in the workflows list as inactive ordinary workflows. One an install was running directly (a schedule, a trigger, a `run_workflow` binding) can be switched back on there, and it runs as before; or recreate it with **Use template** and move its schedule or trigger over. The catalogue ignores any row holding a built-in slug, so no row ever lists beside the code version. Backup export and import skip a built-in slug only while it is carried as a template; a row switched back on is an ordinary workflow and is backed up as one. A fork that added its own templates retires their old rows with a migration of its own; this one names the twelve core slugs.

## Layout persistence

The builder round-trips the stored `WorkflowDefinition` JSON through React Flow via `components/admin/orchestration/workflow-builder/workflow-mappers.ts`:

- **`workflowDefinitionToFlow(def)`** — turns each `WorkflowStep` into a `PatternNode`. Position: if `step.config._layout = { x, y }` exists, use it verbatim; otherwise run a simple BFS levelling from `entryStepId` (`x = level * 220`, `y = idxInLevel * 150` with a 40px stagger on odd levels). One edge per `ConditionalEdge`; `condition` string becomes the edge label. A guard whose fail edge carries `maxRetries` gets that count in `config.maxRetries`, so the guard editor shows the retry count the engine runs. Edges with `maxRetries > 0` get `type: 'retry'` and an appended label suffix `(retry ×N)`. If a `ConditionalEdge` carries `_layout: { controlPointX, controlPointY }`, that point is surfaced on `edge.data.controlPoint` so the custom retry edge component can render the bow exactly as the user last dragged it.
- **`flowToWorkflowDefinition(nodes, edges, opts)`** — inverse. Stashes each node's `x/y` back into `step.config._layout` on save. Strips any pre-existing `_layout` first so layouts don't nest on re-save. Derives `entryStepId` as the first node with no incoming edge (fallback: first node in the list). Strips the `(retry ×N)` label suffix before writing back to `ConditionalEdge.condition`. Reads `maxRetries` from edge data. For a guard, `config.maxRetries` goes on one fail edge only, its retry edge (the fail edge that already carries a retry count, else the one leading back to the guard, else the first), and wins over that edge's own count, so an edit in the guard editor takes effect; `0` removes the retry. Any other fail edge keeps no `maxRetries`, so it stays the engine's exhaustion handler. That rule lives in `resolveOutgoingEdges()`, which the canvas cycle check (`extra-checks.ts`) also uses; `syncGuardRetryEdges()` reapplies it to the canvas when the guard's retry count is edited or a new edge is drawn from the guard, so the edge's `(retry ×N)` label always shows what saving will write. A guard whose Fail output loops back with a count of `0` gets a cycle error naming the "Retry on failure" setting. Reads `data.controlPoint` from each edge and writes it back to `ConditionalEdge._layout` so a dragged retry-edge shape persists across save/reload.

**Custom edge types.** The canvas registers custom edge components via `edgeTypes` in `workflow-canvas.tsx`. Currently one custom type:

- **`retry`** (`edge-types/retry-edge.tsx`) — dashed amber line (`#f59e0b`, `strokeDasharray: 6 3`) drawn as a quadratic bezier through a control point. The label is a draggable amber pill (with a `Move` icon and the condition + retry count, e.g. "fail (retry ×2)") that doubles as the edge-shape control: mouse-down begins a drag; document-level mousemove computes a new control point such that the label tracks the cursor 1:1 (`cp = 2 * cursor - midpoint`). The control point persists on `edge.data.controlPoint` and round-trips through the workflow mappers. When no control point is set, the component computes a perpendicular default (~150px) so the edge has a sensible bow on first render. The pill renders with `zIndex: 1500` so it stays grabbable when the curve passes over a node. Used for bounded retry back-edges where `ConditionalEdge.maxRetries > 0`. All other edges use the React Flow `default` type.

**Guard retry config.** When a guard step's `failAction` is `block`, the guard editor shows a "Retry on failure" number input (0–10). Setting this to > 0 creates a bounded retry back-edge: the guard's Fail output, when wired to an upstream step, will retry that step up to `maxRetries` times. The failure context is forwarded as `ctx.variables.__retryContext` and the retry target's prompt can read it via `{{vars.__retryContext.failureReason}}` (and conditional blocks like `{{#if vars.__retryContext}}...{{/if}}` so the preamble only appears on retry attempts). See [engine.md → Bounded retry loops](../orchestration/engine.md#bounded-retry-loops).

**Why `_layout` in config?** `WorkflowStep.config` is `Record<string, unknown>` on the type side and a JSON column at the Prisma level — no schema change needed. The leading underscore signals "internal/UI metadata" to any future backend consumer (the validator already ignores unknown config keys).

The mapper module is **pure TypeScript** — no React / React Flow imports. It's unit-tested in isolation without DOM setup.

## Scope

Session 5.1a + 5.1b + 5.1c **ship:**

- Three pages reachable from the sidebar (list, new, edit).
- Full list table with search, pagination, active switch, delete.
- Drag from palette, drop, snap-to-grid, connect handles, click-to-select, rename, delete.
- Hydrated builder on `/[id]` from the stored `WorkflowDefinition`, including layout.
- Per-step config editors for all fifteen step types (5.1b).
- Live debounced validation combining the backend validator + three FE-only extra checks, with red-ring error rendering and an aria-live summary panel (5.1b).
- Save flow: create via `WorkflowDetailsDialog` → POST → redirect; edit via direct PATCH → refresh (5.1b).
- 12 built-in templates loadable from the toolbar dropdown (served from code via API), with a description dialog that warns before replacing a non-empty canvas and is disabled in edit mode (5.1c).

**Deferred:**

- **Chain sub-step editor** — placeholder card in 5.1b; tree editor is future work.
- **Inline edge condition editor** — click edge → condition textarea. Future work.
- **Per-capability argument schemas inside Tool Call** — 5.1b only picks the slug; a mini form driven by `capability.functionDefinition.parameters` is future work.
- **Undo/redo, copy/paste, keyboard shortcuts** — not planned for 5.1 at all.
- **Execution history page** — list UI at `/admin/orchestration/executions` with status filter, workflowId filter, pagination. Linked from the workflows table "Runs" column.
- **Mid-run resume for non-approval failures** — only `human_approval` resumes cleanly; a dead LLM call leaves the row at its last checkpoint without an automatic replay path.

## Execution panel

Clicking **Execute** in edit mode opens `ExecutionInputDialog` — a JSON textarea seeded with `{ "query": "" }` plus an optional budget input. The dialog also includes a **Dry run** button that calls `POST /api/v1/admin/orchestration/workflows/:id/dry-run` with the same payload. Dry-run validates the input and workflow structure without executing, returning `{ ok, errors, warnings, extractedVariables }`, where each error is `{ code, message, stepId? }` from the structural, step-settings and semantic checks, and each warning is a string. Results render inline: a green "Dry run passed" or red "Dry run failed" banner, then each error's `message` and each warning. On confirm the dialog calls `onExecutionConfirm({ inputData, budgetLimitUsd })` and the builder renders an `ExecutionPanel` in a new 420px column on the right of the canvas.

**Files:**

- `components/admin/orchestration/workflow-builder/execution-panel.tsx` — the sliding panel + SSE consumer
- `components/admin/orchestration/workflow-builder/execution-trace-entry.tsx` — one collapsible row per step
- `components/admin/orchestration/workflow-builder/execution-input-dialog.tsx` — `inputData` collector

`ExecutionPanel` calls `POST /api/v1/admin/orchestration/workflows/:id/execute` with the input body and reads the SSE stream directly via `fetch` + `reader.read()` + a manual `\n\n` split (the same pattern as `agent-test-chat.tsx`). It **cannot** use `EventSource` because that API can't POST a JSON body. Each parsed `ExecutionEvent` drives a reducer over a `LiveTraceEntry[]`:

| Event                | UI effect                                                                               |
| -------------------- | --------------------------------------------------------------------------------------- |
| `workflow_started`   | Captures `executionId`, flips status pill to "Running"                                  |
| `step_started`       | Appends a new trace row with status `running`                                           |
| `step_completed`     | Updates the row with `output`, `tokensUsed`, `costUsd`, `durationMs`; bumps totals      |
| `step_failed`        | Flags the row `failed` (or leaves it `running` when `willRetry: true`)                  |
| `approval_required`  | Flips status to `awaiting_approval` and surfaces the **Approve & continue** button      |
| `budget_warning`     | Renders an amber banner `Used $X of $Y budget (N%)`                                     |
| `workflow_completed` | Terminal — status pill → "Completed"                                                    |
| `workflow_failed`    | Terminal — status pill → "Failed", red banner with the sanitized `error` from the frame |

**Abort / Cancel** — while `status === 'running'` the panel renders an abort button. Clicking it first POSTs to `POST /executions/:id/cancel` (best-effort — the cancel persists `status: 'cancelled'` and `completedAt` in the database) then calls `abortController.abort()`. The engine polls execution status between steps and stops when it sees `cancelled`. Unmounting the panel while a stream is open has the same abort effect via the cleanup function on the `useEffect` that drives `streamRun`.

**Approve** — on `approval_required` the panel enables the Approve button. Clicking it POSTs `{ approvalPayload: { approved: true } }` to `/executions/:id/approve` via `apiClient.post`, then reconnects to the execute route with `?resumeFromExecutionId=<id>` so the engine drains the remaining events. The resume path is covered by the engine docs — see [`../orchestration/engine.md`](../orchestration/engine.md).

**Error sanitization** — the panel never prints the raw `fetch` error from a network failure; it renders a generic `"Connection to the execution stream was lost."` banner. Domain errors yielded by the engine as `workflow_failed` frames are displayed verbatim because those strings come from the engine's own sanitized payload (see [`../api/sse.md`](../api/sse.md#error-sanitization) for the framing guarantee).

## Testing

Unit tests live under `tests/unit/lib/orchestration/engine/` and `tests/unit/components/admin/orchestration/workflow-builder/`. Integration tests live under `tests/integration/app/admin/orchestration/workflows/`.

**Mocking React Flow:** canvas / builder / node tests mock `@xyflow/react` at the module level. The stub module exports trivial replacements for `ReactFlow`, `ReactFlowProvider`, `Handle`, `Background`, `Controls`, `MiniMap`, `useReactFlow`, `useNodesState`, `useEdgesState`, and `addEdge`. Verifies prop wiring without needing to hydrate the real library.

**Mocking the mappers' complement:** `workflow-mappers.ts` is pure TS so its tests need zero mocks — they exercise round-trips directly against fixture definitions.

## Definition version history

In **edit mode**, a collapsible `WorkflowDefinitionHistoryPanel` appears below the validation summary. It follows the same pattern as `InstructionsHistoryPanel` on the agent form.

**Schema:** `AiWorkflow.workflowDefinitionHistory` is a JSON column (`@default("[]")`) storing `[{ definition, changedAt, changedBy }]` entries. Every PATCH that changes `workflowDefinition` pushes the old value onto the array before writing the new one.

**Endpoints:**

- `GET /workflows/:id/definition-history` — returns `{ workflowId, slug, current, history }` with history newest-first, each entry annotated with `versionIndex` (the raw oldest→newest DB array index).
- `POST /workflows/:id/definition-revert` — body `{ versionIndex }`. Pushes the current definition onto history before overwriting with the target version, so the revert itself is auditable.

**UI:** lazy-fetch on first expand, newest-first rows with step count preview, "Diff" dialog (JSON pretty-print LCS diff), "Revert" with AlertDialog confirmation. After a successful revert, the builder re-fetches the workflow and re-initializes the canvas nodes/edges.

**Validation schemas:** `workflowDefinitionHistoryEntrySchema`, `workflowDefinitionHistorySchema`, `workflowDefinitionRevertSchema` in `lib/validations/orchestration.ts`.

## Schedules Tab

The workflow edit page (`/admin/orchestration/workflows/[id]`) includes a `<WorkflowSchedulesTab>` below the builder canvas (separated by an `<hr>`).

**Component:** `components/admin/orchestration/workflow-schedules-tab.tsx`

Features:

- List of schedules with name, cron expression badge, next run time, last run time (`never run yet` until the scheduler first fires it), enabled toggle, delete button
- Empty state with CalendarClock icon
- Create dialog: name, cron expression (with helper text), input template (JSON textarea), enabled toggle
- Toggle enabled/disabled via PATCH
- Delete with AlertDialog confirmation

**API:** Uses `GET/POST /workflows/:id/schedules` and `PATCH/DELETE /workflows/:id/schedules/:scheduleId`.

See [Scheduling & Webhooks](../orchestration/scheduling.md) for the cron format and scheduler service.

## Related

- [.context/orchestration/workflows.md](../orchestration/workflows.md) — the DAG validator, step types, error codes, and HTTP surface the builder reads/writes
- [.context/orchestration/engine.md](../orchestration/engine.md) — runtime execution engine consumed by the Execute button
- [.context/orchestration/admin-api.md](../orchestration/admin-api.md) — the admin API surface for workflows (list / get / create / patch / delete / validate / execute)
- [.context/api/sse.md](../api/sse.md) — the SSE framing contract used by the execute route
- [.context/admin/agent-form.md](./agent-form.md) — reference implementation of the `<FieldHelp>` directive; the builder config panel mirrors its voice
- [.context/ui/contextual-help.md](../ui/contextual-help.md) — contextual-help directive and help-text pattern
- `lib/orchestration/workflows/validator.ts` — the validator the 5.1b Validate button calls
- `lib/orchestration/engine/orchestration-engine.ts` — the engine the Execute button streams against
