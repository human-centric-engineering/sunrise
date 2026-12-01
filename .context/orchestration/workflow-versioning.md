# Workflow versioning

Each workflow is a chain of immutable `AiWorkflowVersion` rows plus an
optional in-progress `draftDefinition`. Executions resolve their definition
via `publishedVersionId` and stamp the resolved version onto the execution
row, so a mid-edit draft never alters in-flight runs.

## Why this exists

Before this model the PATCH endpoint overwrote `workflowDefinition` directly
and pushed the prior value onto a 50-entry JSON history column. Mid-edit
saves immediately altered the definition that scheduled and webhook-triggered
executions read. Rollback was a destructive overwrite of the current
definition with a historical entry. There was no way to compare two arbitrary
versions, no audit-trail of who promoted what, and no concept of a draft.

The publish/draft/rollback model addresses three concrete needs:

- **Iteration safety.** Save mid-edit work without affecting executions.
- **Per-execution provenance.** Every `AiWorkflowExecution` row records the
  version it ran against — `executionTrace` debugging stays honest across
  edits.
- **Monotonic audit.** History rows are immutable; rollback creates a new
  version copied from the target rather than rewinding the pointer.
- **One exception: erasure.** When a person is erased, `eraseUser()` removes
  their address from `send_notification` steps and their id from
  `human_approval` steps in the draft **and every version's `snapshot`**
  (t-791; owner ruling 2026-10-14), audited as `workflow.recipient_erased`.
  Left alone, the live version would keep emailing them, a rollback would
  restore the address, and old snapshots would keep their personal data. Only
  those values change; no version is added or renumbered. See
  [Data erasure, step 8](../privacy/data-erasure.md#what-eraseuser-does-beyond-the-cascade).
- **And no writer puts them back** (t-805, §122 t-900). A builder tab opened
  before the erasure holds the old copy, so its save, publish and discard
  carry the `definitionVersion` it loaded as `If-Match`, and are refused with
  412 once erasure (or another admin) has moved the draft or the published
  version. A rollback reads its target again under erasure's locks. An
  address typed into a freshly loaded builder saves, erased or not; an erased
  approver id is always stripped. See
  [The workflow builder](../privacy/data-erasure.md#the-workflow-builder-version-t-900).

## Data model

### `AiWorkflowVersion` (immutable)

| Column          | Notes                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| `id`            | CUID (or UUID for backfilled rows from the migration).                   |
| `workflowId`    | FK to `AiWorkflow`. Cascade delete.                                      |
| `version`       | Monotonic integer per workflow, starts at 1, unique within a workflow.   |
| `snapshot`      | Full `WorkflowDefinition` JSON at publish time. Mutated only by erasure. |
| `changeSummary` | Optional admin-supplied label (≤ 500 chars). `null` for backfilled rows. |
| `createdBy`     | FK to `User`.                                                            |
| `createdAt`     | Insert timestamp.                                                        |

Mirrors `AiAgentVersion`. Version rows are insert-only; rollback creates a
new row whose `snapshot` is a copy of the target.

### `AiWorkflow` (changes)

- Adds `publishedVersionId` (FK, nullable) — the snapshot executions pin to.
  Null only for workflows that have never published, which today is impossible
  via any code path: POST `/workflows` and the migration backfill both seed v1.
- Adds `draftDefinition` (nullable JSON) — in-progress work. PATCH writes
  here; published versions are only updated via POST `/publish`.
- **Drops** `workflowDefinition` and `workflowDefinitionHistory` — replaced
  by the version chain. The grep guard in `/pre-pr` catches accidental
  re-introduction.

### `AiWorkflowExecution.versionId` (pinned)

Optional FK to `AiWorkflowVersion`. New executions always set it. Pre-migration
rows have it null and fall back to `workflow.publishedVersion.snapshot` if a
recovery path needs to resume them.

## Service layer

`lib/orchestration/workflows/version-service.ts` is the only module that
writes version rows or flips `publishedVersionId`. Routes and seeds call into
it; nothing else touches the underlying tables directly.

| Function               | Purpose                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saveDraft`            | Writes `draftDefinition`. **No** structural / semantic validation — drafts can be partial.                                                                                                                                                                                                                                                        |
| `discardDraft`         | Clears `draftDefinition`.                                                                                                                                                                                                                                                                                                                         |
| `publishDraft`         | Promotes the draft. Runs Zod + `validateWorkflow` + each step's settings against its executor's schema (`stepConfigErrors`, #1133) + `semanticValidateWorkflow` first.                                                                                                                                                                            |
| `rollback`             | Creates a NEW version copied from `targetVersionId` and pins it. Validates the snapshot as `publishDraft` does.                                                                                                                                                                                                                                   |
| `publishVersion`       | Publishes a definition code holds (a seed's template, #1248): a NEW version, pinned, draft cleared, a `workflow.publish` row written in its transaction through the `client` it is given. Writes nothing when the definition equals the published one. Zod + `validateWorkflow` + step settings, not the semantic check. No `If-Match`.           |
| `createInitialVersion` | Helper used by POST `/workflows` and `save-as-template` inside their transactions.                                                                                                                                                                                                                                                                |
| `lockRepinSubjects`    | The model move's first step in an org's transaction (§136 t-1066): erasure's locks for everyone the workflows name, before any row lock, and the definition version each was read at.                                                                                                                                                             |
| `repinWorkflow`        | The model move's (§136 t-1066): refuses a workflow changed since `lockRepinSubjects` (412), then rewrites the draft and publishes a NEW version differing only in a model pin, inside the caller's transaction. Zod + `validateWorkflow`, not the semantic check; one failing them is not written (`refused`). No audit row (the move writes it). |
| `listVersions`         | Paginated read, descending by `version` int.                                                                                                                                                                                                                                                                                                      |
| `getVersion`           | Single-version read by `version` int.                                                                                                                                                                                                                                                                                                             |

Mutating functions:

- Validate snapshots **before** writing (publish/rollback only — `saveDraft`
  intentionally accepts partial work).
- Run inside a Prisma `$transaction` whenever multiple rows change.
- Emit a `logAdminAction` audit entry — see "Audit events" below.

## Execution model

`prepareWorkflowExecution(rawId)` (in
`app/api/v1/admin/orchestration/workflows/[id]/_shared/execute-helpers.ts`):

1. Parse the rawId as a CUID.
2. Look up the workflow with `include: { publishedVersion: true }`.
3. Reject if `publishedVersionId` is null (no version published yet).
4. Parse `version.snapshot` with `workflowDefinitionSchema`.
5. Run structural + semantic validation.
6. Return `{ workflow: { id }, definition, version: { id, version } }`. The
   caller stamps `versionId` onto the new `AiWorkflowExecution` row.

The engine (`OrchestrationEngine.execute`) accepts a `versionId` on its
`ExecuteWorkflowArg` and passes it straight through to the execution row
insert. Every entry point sets it:

- Manual run via POST `/workflows/:id/execute` and the SSE variant.
- Scheduled via `processDueSchedules` in the scheduler.
- Webhook trigger at `POST /api/v1/webhooks/trigger/:slug`.
- Programmatic `run_workflow` capability call from another agent.

For resume / recovery, `resumeApprovedExecution` and `processPendingExecutions`
prefer the pinned version on the execution row, falling back to the workflow's
current published version if the row pre-dates pinning.

The admin-triggered resume path (`POST /workflows/:id/execute?resumeFromExecutionId=…`)
follows the same rule: `prepareWorkflowExecution` accepts a
`pinnedVersionId` override so the resume runs against the snapshot the
execution was originally created with — even if a new version has been
published mid-pause. Without this, an admin pausing at v3 then publishing
v4 mid-pause would silently resume on v4's definition, defeating the whole
publish/draft model. The `resume version pinning` regression test in
`tests/unit/app/api/v1/admin/orchestration/workflows/[id]/execute/route.test.ts`
locks this in.

## API surface

All routes live under `app/api/v1/admin/orchestration/workflows/[id]/`.

| Method  | Path                          | Notes                                                                                                   |
| ------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `PATCH` | `/`                           | Definition edits write to `draftDefinition`, with `If-Match` (below). Other field updates unchanged.    |
| `POST`  | `/publish`                    | Body `{ changeSummary?: string }`, `If-Match` (below). Returns the new version and `definitionVersion`. |
| `POST`  | `/discard-draft`              | No body, `If-Match` (below). Clears `draftDefinition`. Published version unaffected.                    |
| `POST`  | `/rollback`                   | Body `{ targetVersionId, changeSummary? }`. Creates a NEW version. No `If-Match`.                       |
| `GET`   | `/versions`                   | Paginated. Returns `{ versions, publishedVersionId, nextCursor }`.                                      |
| `GET`   | `/versions/:version`          | Single-version read by integer label.                                                                   |
| `POST`  | `/dry-run`                    | Optional `target: 'published' \| 'draft' \| 'version'`. Default published.                              |
| `POST`  | `/execute`, `/execute-stream` | Stamp `versionId` on the new execution row.                                                             |

**`If-Match`** (§122 t-900). `GET /workflows/:id` returns `definitionVersion`,
the version of what the builder edits: the draft, or the published snapshot
when there is none, and which version is published. A `PATCH` that sends
`draftDefinition` (including `null`), `/publish` and `/discard-draft` send it
back as `If-Match`: 428 `PRECONDITION_REQUIRED` without one, 412
`STALE_RECORD` once it has moved on, nothing written. A `PATCH` and a publish
return the version they leave. A rollback copies a stored snapshot rather than
a browser copy, and takes none. See
[Data erasure → The workflow builder](../privacy/data-erasure.md#the-workflow-builder-version-t-900).

A create copied from a stored workflow (a custom template, Duplicate,
save-as-template) sends `copiedFrom: { workflowId, definitionVersion }`, and
is refused with 412 when that source has moved on since, an erasure included.

POST `/workflows` (create) seeds v1 atomically inside a transaction. The
created workflow is immediately runnable — admins do not need to publish
before the first execute.

The legacy `/definition-history` and `/definition-revert` routes have been
removed.

### Version IDs accept either format

Routes that take a version id in the body or query string (`/rollback`'s
`targetVersionId`, `/dry-run`'s `versionId`, `/versions`'s `cursor`)
validate against `workflowVersionIdSchema` from
`lib/validations/orchestration.ts`. It accepts **CUID** (`c` + 24 chars,
inserted by `version-service`) **or** UUID (36 chars, inserted by the
migration backfill). A naive `cuidSchema` would reject every backfilled
v1..N — the regression test in `workflows.versioning.test.ts` locks this in.

## Audit events

Emitted by `version-service` via the existing `logAdminAction` helper.

| Action                   | Changes                              | Metadata                        |
| ------------------------ | ------------------------------------ | ------------------------------- |
| `workflow.draft.save`    | none                                 | `{ hasDraft: true }`            |
| `workflow.draft.discard` | none                                 | none                            |
| `workflow.publish`       | `{ publishedVersion: { from, to } }` | `{ changeSummary }` if provided |
| `workflow.rollback`      | `{ publishedVersion: { from, to } }` | `{ rolledBackToVersion }`       |

The legacy `workflow.definition_revert` action is removed.

## Backup & restore

`lib/orchestration/backup/` flattens the published snapshot back to the wire
shape the importer reads (`workflowDefinition` field on each workflow entry).
Importing seeds a new v1 via `createInitialVersion` for create paths, or
appends a vN+1 with `changeSummary: "Imported from backup"` when the slug
already exists. The backup payload is not point-in-time history — only the
currently published snapshot survives a round-trip.

## Anti-patterns

- **Don't** read `workflow.workflowDefinition` directly. The column is gone.
  Read `workflow.publishedVersion?.snapshot` for the executable definition or
  `workflow.draftDefinition` for the in-progress work.
- **Don't** mutate version rows. They are insert-only by contract; rollback
  creates a new version.
- **Don't** call `prisma.aiWorkflowVersion.create` outside `version-service`
  and the migration. Routes should always go through `publishDraft` /
  `rollback` / `createInitialVersion` so audit + validation stays consistent,
  and a seed that owns a workflow publishes it with `publishVersion`, passing
  the client it is handed (#1248).
- **Don't** assume `publishedVersionId` is non-null without an explicit guard.
  POST `/workflows` always seeds v1, but legacy code paths or future schema
  changes might invalidate that — every read site that expects a published
  snapshot must handle the null case.

## Out of scope

- **Multiple concurrent drafts / branches.** Single-draft model is sufficient
  at this profile; multi-draft would need a junction table and is an additive
  future change.
- **Per-environment promotion** (dev → staging → prod). Each Sunrise project
  deploys itself; cross-environment promotion is a venture-studio process
  problem, not a runtime feature.

## Critical files

- `prisma/schema/` — `AiWorkflow`, `AiWorkflowVersion`, `AiWorkflowExecution`.
- `prisma/migrations/00000000000000_baseline/migration.sql` (originally 2026-05-06 `add_workflow_versioning`, absorbed by the 2026-05-29 squash)
- `lib/orchestration/workflows/version-service.ts`
- `lib/orchestration/workflows/index.ts`
- `lib/validations/orchestration.ts` — `publishWorkflowSchema`, `rollbackWorkflowSchema`, `updateWorkflowSchema`.
- `app/api/v1/admin/orchestration/workflows/route.ts` — POST creates v1.
- `app/api/v1/admin/orchestration/workflows/[id]/route.ts` — PATCH writes to draft.
- `app/api/v1/admin/orchestration/workflows/[id]/_shared/execute-helpers.ts` — published-version resolution.
- `app/api/v1/admin/orchestration/workflows/[id]/{publish,discard-draft,rollback,versions}/`
- `lib/orchestration/engine/orchestration-engine.ts` — `versionId` threading.
- `lib/orchestration/scheduling/scheduler.ts` — pinned-version recovery.
- `lib/orchestration/capabilities/built-in/run-workflow.ts` — pinned-version dispatch.
- `lib/orchestration/backup/{exporter,importer}.ts`
- `components/admin/orchestration/workflow-builder/{workflow-builder,builder-toolbar,publish-dialog}.tsx`
- `components/admin/orchestration/workflow-definition-history-panel.tsx` — re-sourced from `/versions`.
