# Audit Log

Immutable record of admin configuration changes across the orchestration surface (agents, workflows, capabilities, knowledge, settings, experiments, embed tokens, backups).

> Source of truth: `lib/orchestration/audit/admin-audit-logger.ts` + `app/admin/orchestration/audit-log/`. Update this doc when those files change.

## Quick reference

| Thing          | Path                                                                    |
| -------------- | ----------------------------------------------------------------------- |
| Admin page     | `app/admin/orchestration/audit-log/page.tsx`                            |
| View component | `components/admin/orchestration/audit-log/audit-log-view.tsx`           |
| List API       | `app/api/v1/admin/orchestration/audit-log/route.ts`                     |
| Logger library | `lib/orchestration/audit/admin-audit-logger.ts`                         |
| Query schema   | `listAuditLogQuerySchema` in `lib/validations/orchestration.ts`         |
| Prisma model   | `AiAdminAuditLog` (`ai_admin_audit_log` table)                          |
| URL constant   | `API.ADMIN.ORCHESTRATION.AUDIT_LOG` in `lib/api/endpoints.ts`           |
| Sidebar entry  | `components/admin/admin-sidebar.tsx` → `/admin/orchestration/audit-log` |

Page URL: **`/admin/orchestration/audit-log`**.

## Page layout

Single client component (`AuditLogView`) — no server shell, no suspense island. Auth is enforced at the `/admin` layout boundary plus the API's `withAdminAuth`.

```
┌────────────────────────────────────────────────────────────────┐
│ Heading + Refresh button                                       │
├────────────────────────────────────────────────────────────────┤
│ [ Search input ] [ Entity type ▼ ]  From [ date ] To [ date ]  │
├────────────────────────────────────────────────────────────────┤
│ Table: Timestamp │ Action │ Entity │ User │ IP                 │
│   (row click → expands changes + metadata JSON inline)         │
├────────────────────────────────────────────────────────────────┤
│ Total count       · Pager (prev / "page / totalPages" / next)  │
└────────────────────────────────────────────────────────────────┘
```

### Filters

| Control        | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search input   | **Server-side** — debounced (300 ms), sent as `?q=` and applied in Prisma as an `OR` across `action`, `entityName`, and `user.name` (case-insensitive `contains`). Typing resets the page to 1.                                                                                                                                                                                                                                                             |
| Entity type    | Server-side filter. Options include `agent`, `workflow`, `capability`, `provider`, `provider_model` (the model catalogue: admin edits and every change the provider model audit applies, §136), `mcp_api_key`, `knowledge_document`, `settings`, `experiment`, `embed_token`, `backup`, `hook` (event hooks), `webhook_subscription` (outbound subscriptions), `delivery` (manual retries), `mcp_settings`, `conversation`. Selecting one resets to page 1. |
| Date range     | Server-side — `dateFrom` / `dateTo` sent as query params, coerced to `Date` by Zod. Inclusive on both ends (`gte` / `lte`). Changing either value resets the page to 1.                                                                                                                                                                                                                                                                                     |
| Support        | Server-side. **All actions**, **Support sessions only** (`?support=only`) or **Not support sessions** (`?support=none`). See [Support rows](#support-rows). Changing it resets the page to 1.                                                                                                                                                                                                                                                               |
| Refresh button | Re-fetches the current page.                                                                                                                                                                                                                                                                                                                                                                                                                                |

All entity types with audit data have corresponding entries in the filter dropdown.

### Row detail

Clicking a row toggles an inline detail block (under the entity cell) showing `changes` and `metadata` as labelled JSON sections. If both are null (some create/delete events) nothing expands.

### Action badges

Variant is derived from the action suffix in `actionBadgeVariant()`:

| Suffix        | Badge variant | Example                           |
| ------------- | ------------- | --------------------------------- |
| `.create`     | `default`     | `agent.create`                    |
| `.update`     | `secondary`   | `workflow.update`                 |
| `.delete`     | `destructive` | `agent.delete`                    |
| anything else | `outline`     | `experiment.run`, `backup.export` |

### Workflow versioning actions

Emitted by `lib/orchestration/workflows/version-service.ts`:

| Action                   | Changes                              | Metadata                        | Notes                                               |
| ------------------------ | ------------------------------------ | ------------------------------- | --------------------------------------------------- |
| `workflow.draft.save`    | none                                 | `{ hasDraft: true }`            | PATCH wrote a new `draftDefinition`.                |
| `workflow.draft.discard` | none                                 | none                            | Draft was thrown away; published version unchanged. |
| `workflow.publish`       | `{ publishedVersion: { from, to } }` | `{ changeSummary }` if provided | Draft promoted to a new immutable version.          |
| `workflow.rollback`      | `{ publishedVersion: { from, to } }` | `{ rolledBackToVersion }`       | New version created copied from a prior version.    |

The legacy `workflow.definition_revert` action was removed alongside the
`/definition-revert` route. See [`workflow-versioning.md`](../orchestration/workflow-versioning.md).

### Execution lifecycle actions

Emitted from the admin executions API:

| Action                   | Changes | Metadata                                            | Notes                                                                                                                                                                                           |
| ------------------------ | ------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution.force_failed` | none    | `{ previousStatus, reason }` (reason may be `null`) | Admin terminated a stuck/in-flight execution via the live-engine surface. Badge variant: `outline`. See [`orchestration-executions-live-engine.md`](./orchestration-executions-live-engine.md). |

## Data source

### `GET /api/v1/admin/orchestration/audit-log`

Admin-guarded (`withAdminAuth`) and rate-limited via `adminLimiter`. Returns a paginated envelope (`paginatedResponse`) ordered by `createdAt desc` with the author joined in.

**Query params** (validated by `listAuditLogQuerySchema`):

| Param            | Type             | Default | Notes                                                                                |
| ---------------- | ---------------- | ------- | ------------------------------------------------------------------------------------ |
| `page`           | int ≥1           | `1`     | From shared `paginationQuerySchema`.                                                 |
| `limit`          | int 1–100        | `10`    | View component hard-codes `25`.                                                      |
| `action`         | string           | —       | Exact match on `action` (e.g. `agent.update`).                                       |
| `entityType`     | string           | —       | Exact match on `entityType`.                                                         |
| `entityId`       | string           | —       | Scope to a single entity (e.g. agent id).                                            |
| `userId`         | string           | —       | Scope to one admin.                                                                  |
| `dateFrom`       | date             | —       | `gte` on `createdAt`. Coerced via `z.coerce.date()`.                                 |
| `dateTo`         | date             | —       | `lte` on `createdAt`.                                                                |
| `q`              | string           | —       | Case-insensitive `OR` across `action`, `entityName`, and `user.name`. Max 100 chars. |
| `support`        | `only` \| `none` | —       | Rows with `supportOrgId` set, or rows without. Anything else is a 400.               |
| `supportGrantId` | cuid             | —       | One grant's rows.                                                                    |

Response data rows include `user: { id, name, email }`, `actingOrgId`, `supportOrgId`, and `supportGrant: { id, level, org: { id, name } } | null`. `changes` / `metadata` come through as `Json` (arbitrary-shape objects).

## Support rows

At `TENANCY_MODE=multi` a platform admin can work inside a customer org under
that org's support grant ([support access](../tenancy/support-access.md)).
Every row written during that session carries two columns that answer "what
did support change while they were in?":

| Column           | Holds                                  | When the org is erased                  |
| ---------------- | -------------------------------------- | --------------------------------------- |
| `supportGrantId` | The grant (FK, `onDelete: SetNull`)    | Nulled with the grant                   |
| `supportOrgId`   | The org the action was made in (no FK) | Kept, so the row still reads as support |

Both are null on every other row. `userId` is still the individual, never the
org's own user. Every row made in an org, support or not, also names it in
`actingOrgId` ([below](#the-org-a-row-was-made-in)).

- **Stamped by the logger, not the caller.** `logAdminAction()` reads the
  tenant context when it is called and stamps the row when the context's
  source is `'support'`. It reads it synchronously, before the fire-and-forget
  write starts, so how the write's promise settles does not matter. None of
  its callers passes anything, and `logConversationAccess()` goes through it.
- **The one explicit stamp.** `POST /api/v1/orgs/switch` does not enter the
  org it switches to, so it passes `support: { grantId, orgId }` on the
  `support.enter` row itself.
- **Direct writes are not stamped.** A row written straight to
  `prisma.aiAdminAuditLog` skips the logger. The platform's only direct
  writers are erasure (`eraseUser`, `eraseFromConfigRecipients`), which no
  support session reaches. A fork's own direct writes need the stamp passed
  by hand.
- **On this page.** A support row shows a **Support** badge beside the user.
  Expanding it names the org and the grant's level, with **Show this grant's
  actions**, which filters to that grant (`?supportGrantId=`) until the chip
  above the table is cleared.
- **The org's view.** The org reads its own rows on its Support access page,
  through `GET /api/v1/orgs/[id]/support-grants/activity`. That read requires
  the grant to be the org's, so naming another org's grant returns nothing.

## The org a row was made in

`actingOrgId` (t-1005, #1181) names the org whose history a row belongs to:
the org whose data the action changed. An org is shown its own history from
it. Nullable and indexed with `createdAt`, no FK.

- **The rule, in order** (`actingOrgFor` in the logger, read when the action
  is logged):
  1. **An explicit `actingOrgId`** on the entry. A route that changes an org
     it may be outside of passes it: `PATCH /api/v1/admin/orgs/[id]` (quotas),
     `PUT …/providers`, the support-grant create, replace and revoke, and
     backup export and import (the scope's org). So a platform admin changing
     org B from the install org, or with an admin API key, files the row under
     B. `null` means no org's history.
  2. **The support stamp's org.** A support session's, or the one the switch
     route's `support.enter` names, which is the org entered.
  3. **Otherwise the org the call stack runs in**, the org every tenant-owned
     write in it lands in. A system scope names none, and so do the direct
     writers (erasure). With no context at all, the install org: at `single`
     that is what the data layer reads, and at `multi` the only caller with
     none is an unbound admin API key, which acts as the install org.

  **A platform-tier route is not treated differently.** Most of them change
  the entered org's own rows (clearing its conversations, force-failing its
  run, its hooks), and those belong in its history. The ones that change
  shared settings are refused outside the install org (t-751), so they land in
  the vendor's own history. A route that changes something that is neither the
  entered org's nor shared, from inside a customer org, passes `actingOrgId`.

- **Not `orgId`, on purpose.** A scalar named `orgId` makes a model
  tenant-owned (`lib/tenancy/classification.ts`): row isolation, write
  injection, and the enable script's backfill. That would confine this page,
  the vendor's view of every org, to one org. The model stays a system model.
- **One reader per org.** `listOrgAuditLog(orgId, { page, limit, userId?,
entityTypes? })` (`lib/orchestration/audit/org-audit-log.ts`) is the only
  per-org read, and its `actingOrgId` filter is what bounds it, because row
  isolation does not. The filters only narrow. It serves
  `GET /api/v1/orgs/[id]/audit-log`
  ([org endpoints](../api/org-endpoints.md#the-orgs-admin-history)): the org's
  OWNER/ADMIN acting in it, or a platform admin, browser session only.
- **A fork's own view reads through it.** A fork showing an org part of its
  history, say who changed its designs, calls `listOrgAuditLog` from its own
  org-tier route after its own admission, with `entityTypes` for the area and
  `userId` for the person, and joins its own names onto `actor.id`. It does
  not query the table under `runAsSystem`. Its routes' rows are already the
  org's by rule 3.
- **What the org gets.** Action, entity, when, the actor's id and name, the
  `changes` diff (secrets redacted at write) and `metadata`, and `support`
  (`{ grantId }` on a support row). It does not get the IP address or the
  actor's email: those are the person's, and the vendor's log keeps them.
- **When the org is erased** the rows stay and keep naming it, as
  `supportOrgId` does: no FK, and `eraseOrg` writes nothing here. The org is
  not a data subject. A person on those rows is erased through `eraseUser()`,
  which nulls `userId`.
- **Rows written before this column.** Support rows were backfilled from
  `supportOrgId`, which was stamped from the same context. On an install with
  one org (every `single` install) every earlier row was backfilled to it.
  With more than one org, a member's earlier row cannot be placed (people
  span orgs), so it names no org and is in no org's history.
- **The `support` mark is this org's only.** A row is shown as support when
  its `supportOrgId` is the org being read, so a row filed here explicitly
  while its actor was in another org's session never shows that org's grant.

## Logger library

`lib/orchestration/audit/admin-audit-logger.ts` — fire-and-forget Prisma writer. Mirrors `lib/orchestration/mcp/audit-logger.ts`.

### Exports

| Name              | Signature                                                                          | Purpose                                               |
| ----------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `logAdminAction`  | `(entry: AdminAuditEntry) => void`                                                 | Queues an insert on `aiAdminAuditLog`. Never throws.  |
| `computeChanges`  | `(before, after: Record<string, unknown>) => Record<string, { from, to }> \| null` | Shallow JSON-stringify diff. Returns `null` if equal. |
| `AdminAuditEntry` | interface                                                                          | Input shape (see below).                              |

### `AdminAuditEntry` fields

```typescript
interface AdminAuditEntry {
  userId: string; // required — session.user.id
  action: string; // e.g. "agent.create", "settings.update"
  entityType: string; // "agent" | "workflow" | "capability" | ...
  entityId?: string | null;
  entityName?: string | null; // human-readable name at time of action
  changes?: Record<string, { from: unknown; to: unknown }> | null;
  metadata?: Record<string, unknown> | null;
  clientIp?: string | null;
  support?: { grantId: string; orgId: string }; // leave out: read from the tenant context
  actingOrgId?: string | null; // only for a route changing an org it may be outside of
}
```

### Secret redaction

Fields whose name matches `/password|secret|credential|(?:key|token)(?:(?:s|hash(?:es)?)?$)/i` have their `from`/`to` values replaced with `"[REDACTED]"` before the insert. The pattern matches `password`, `secret`, and `credential` anywhere in the field name, but `key` and `token` only when they end the field name (optionally `s` or `Hash`) — so `apiKey`, `refreshToken` and `keyHash` are redacted but `apiKeyCount` and `tokenizeInput` are not. Under the key/token ending only, a value that is a number or `null` is kept: that ending also names counts, prices and limits (`maxTokens`, `inputCostPerMillionTokens`, `rateLimitPerKey`), every one of them numeric, while every credential it names is a string. Until §136 t-1064 those were redacted too, so no price change was readable in the log. `password` / `secret` / `credential` redact whatever the value. A `Date` is stored as its ISO string (it was `{}` before t-1064). Applied to both `changes` (field-level redaction) and `metadata` (recursive key-matching via `sanitizeMetadata()`). Safe to include metadata in audit entries without leaking secrets.

### Destinations and URLs

An audit entry never holds a full outbound URL or a person's email address:
the log is readable by every admin and kept through erasure (its actor is
`SetNull`). A webhook subscription's entries (create, update, delete) name it
by its **URL origin**, or by its id for an email subscription; the update's
`changes` diff records each side's origin for `url` and `[address]` for each
side of `emailAddress` that held one (`auditableSubscriptionName` and
`auditableSubscriptionChanges` in `lib/orchestration/webhooks/destination.ts`,
t-785). A knowledge fetch-url entry records `metadata.sourceUrl` as
`loggableUrl()` form (t-777). Entries written before these changes keep what
they recorded; nothing rewrites them.

### Fire-and-forget semantics

`logAdminAction()` kicks off `prisma.aiAdminAuditLog.create(...)` with `void` — no `await`. Failures are swallowed and logged via `logger.error('Failed to write admin audit log', …)`. Callers must not depend on the insert having landed by the time they return a response. A dropped write is preferable to a failed admin action.

### Usage

```typescript
import { logAdminAction, computeChanges } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';

logAdminAction({
  userId: session.user.id,
  action: 'agent.update',
  entityType: 'agent',
  entityId: id,
  entityName: agent.name,
  changes: computeChanges(before as Record<string, unknown>, after as Record<string, unknown>),
  clientIp: getClientIP(request),
});
```

## What gets audited

Every `logAdminAction()` call site (as of grep at write time):

| Route                                                      | Action                                                              | entityType             |
| ---------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------- |
| `agents/route.ts`                                          | `agent.create`                                                      | `agent`                |
| `agents/[id]/route.ts`                                     | `agent.update`, `agent.delete`                                      | `agent`                |
| `agents/[id]/clone/route.ts`                               | `agent.clone`                                                       | `agent`                |
| `agents/[id]/instructions-revert/route.ts`                 | `agent.instructions_revert`                                         | `agent`                |
| `agents/[id]/versions/[versionId]/restore/route.ts`        | `agent.version_restore`                                             | `agent`                |
| `agents/[id]/capabilities/route.ts`                        | `agent.capability_attach`                                           | `agent`                |
| `agents/[id]/capabilities/[capId]/route.ts`                | `agent.capability_update`, `agent.capability_detach`                | `agent`                |
| `agents/[id]/invite-tokens/route.ts`                       | `agent.invite_token_create`                                         | `agent`                |
| `agents/[id]/invite-tokens/[tokenId]/route.ts`             | `agent.invite_token_revoke`                                         | `agent`                |
| `agents/[id]/embed-tokens/route.ts`                        | `embed_token.create`                                                | `embed_token`          |
| `agents/[id]/embed-tokens/[tokenId]/route.ts`              | `embed_token.update`, `embed_token.delete`                          | `embed_token`          |
| `agents/import/route.ts`                                   | `agent.import`                                                      | `agent`                |
| `agents/bulk/route.ts`                                     | `agent.bulk.activate`, `agent.bulk.deactivate`, `agent.bulk.delete` | `agent`                |
| `workflows/route.ts`                                       | `workflow.create`                                                   | `workflow`             |
| `workflows/[id]/route.ts`                                  | `workflow.update`, `workflow.delete`                                | `workflow`             |
| `capabilities/route.ts`                                    | `capability.create`                                                 | `capability`           |
| `capabilities/[id]/route.ts`                               | `capability.update`, `capability.delete`                            | `capability`           |
| `providers/route.ts`                                       | `provider.create`                                                   | `provider`             |
| `providers/[id]/route.ts`                                  | `provider.update`, `provider.delete`                                | `provider`             |
| `mcp/keys/route.ts`                                        | `mcp_api_key.create`                                                | `mcp_api_key`          |
| `mcp/keys/[id]/route.ts`                                   | `mcp_api_key.update`, `mcp_api_key.delete`                          | `mcp_api_key`          |
| `mcp/keys/[id]/rotate/route.ts`                            | `mcp_api_key.rotate`                                                | `mcp_api_key`          |
| `mcp/tools/route.ts`                                       | `mcp_exposed_tool.create`                                           | `mcp_exposed_tool`     |
| `mcp/tools/[id]/route.ts`                                  | `mcp_exposed_tool.update`, `mcp_exposed_tool.delete`                | `mcp_exposed_tool`     |
| `knowledge/documents/route.ts`                             | `knowledge_document.create` (×2 — file upload and text paste)       | `knowledge_document`   |
| `knowledge/documents/bulk/route.ts`                        | `knowledge_document.bulk_create` (only when `successCount > 0`)     | `knowledge_document`   |
| `knowledge/documents/fetch-url/route.ts`                   | `knowledge_document.create`                                         | `knowledge_document`   |
| `knowledge/documents/[id]/route.ts`                        | `knowledge_document.delete`                                         | `knowledge_document`   |
| `settings/route.ts`                                        | `settings.update`                                                   | `settings`             |
| `experiments/route.ts`                                     | `experiment.create`                                                 | `experiment`           |
| `experiments/[id]/route.ts`                                | `experiment.view`, `experiment.update`, `experiment.delete`         | `experiment`           |
| `experiments/[id]/run/route.ts`                            | `experiment.run`                                                    | `experiment`           |
| `experiments/[id]/claim/route.ts`                          | `experiment.claim`                                                  | `experiment`           |
| `experiments/[id]/compare/route.ts`                        | `experiment.compare_view`                                           | `experiment`           |
| `experiments/[id]/verdicts/route.ts`                       | `experiment.verdict_compute`                                        | `experiment`           |
| `evaluations/datasets/[id]/route.ts`                       | `dataset.view`, `dataset.update`, `dataset.delete`                  | `dataset`              |
| `evaluations/datasets/[id]/claim/route.ts`                 | `dataset.claim`                                                     | `dataset`              |
| `evaluations/datasets/[id]/cases/route.ts`                 | `dataset.cases_view`                                                | `dataset`              |
| `evaluations/datasets/[id]/cases/[position]/route.ts`      | `dataset.case_update`                                               | `dataset`              |
| `evaluations/datasets/[id]/capture/route.ts`               | `dataset.case_capture`                                              | `dataset`              |
| `evaluations/datasets/[id]/generate-cases/route.ts`        | `dataset.cases_generate`                                            | `dataset`              |
| `evaluations/datasets/[id]/generate-cases/commit/route.ts` | `dataset.cases_commit`                                              | `dataset`              |
| `backup/export/route.ts`                                   | `backup.export`                                                     | `backup`               |
| `backup/import/route.ts`                                   | `backup.import`                                                     | `backup`               |
| `hooks/route.ts`                                           | `hook.create`                                                       | `hook`                 |
| `hooks/[id]/route.ts`                                      | `hook.update`, `hook.delete`                                        | `hook`                 |
| `hooks/[id]/rotate-secret/route.ts`                        | `hook.secret.rotated`, `hook.secret.cleared`                        | `hook`                 |
| `webhooks/route.ts`                                        | `webhook_subscription.create`                                       | `webhook_subscription` |
| `webhooks/[id]/route.ts`                                   | `webhook_subscription.update`, `webhook_subscription.delete`        | `webhook_subscription` |
| `lib/privacy/erase-user.ts` (not a route)                  | `webhook_subscription.recipient_erased`                             | `webhook_subscription` |
| `lib/privacy/config-recipients.ts` (not a route)           | `settings.escalation_recipient_erased`                              | `settings`             |
| `lib/privacy/config-recipients.ts` (not a route)           | `workflow.recipient_erased`                                         | `workflow`             |
| `webhooks/deliveries/[id]/retry/route.ts`                  | `webhook_delivery.retry`                                            | `delivery`             |
| `hooks/deliveries/[id]/retry/route.ts`                     | `hook_delivery.retry`                                               | `delivery`             |
| `mcp/settings/route.ts`                                    | `mcp_settings.update`                                               | `mcp_settings`         |
| `conversations/clear/route.ts`                             | `conversation.bulk_clear`                                           | `conversation`         |

Note: bulk agent actions write a **single** audit entry per operation (not per-agent). The `metadata` field records affected agent IDs.

### Not yet audited

- **AiApiKey lifecycle** — no admin CRUD routes exist for this model; not audited via this logger.

## Retention

Controlled by `AiOrchestrationSettings.auditLogRetentionDays` (nullable integer, days). Pruned by `pruneAuditLogs()` in `lib/orchestration/retention.ts`, which runs as part of `enforceSystemRetentionPolicies()` — the `auditLogRetention` task of the maintenance tick — at most **once an hour**, since every retention window is measured in days (see [per-task minimum intervals](../orchestration/scheduling.md#unified-maintenance-tick-admin-auth-or-cron-secret-preferred)), driven by `POST /api/v1/admin/orchestration/maintenance/tick`. `AiAdminAuditLog` has no `orgId`, so that task runs **once under the system scope**, not once per org like the tenant sweep (§108).

- `auditLogRetentionDays = null` → **no pruning** (default — rows accumulate indefinitely, preserving the original "immutable audit trail" behaviour).
- `auditLogRetentionDays = N` → rows with `createdAt < now - N days` are deleted. The count of pruned rows surfaces in the tick's `SystemRetentionResult.auditLogsDeleted`, under the `auditLogRetention` key of the completion log line.

The schema comment still calls this an "immutable audit trail" — pruning is a deliberate operator choice, not automatic. Keep `null` if compliance requires the full history.

Indexed on `userId`, `action`, `(entityType, entityId)`, and `createdAt`, so both queries and retention sweeps scale.

## Related docs

- [Observability Dashboard](./orchestration-observability.md) — runtime traces (executions, conversations) — complements the configuration-change trail here.
- [Admin API reference](../orchestration/admin-api.md) — full admin HTTP surface.
- [Orchestration Endpoints](../api/orchestration-endpoints.md) — endpoint-level reference.
- [Settings page](./orchestration-costs.md) — retention settings live here (webhook, cost log, and audit log).

## Dataset actions are written only for non-owner access

Every `dataset.*` action above is emitted through `logDatasetAccess`
(`lib/orchestration/access/dataset-access.ts`), which **skips `'owner'`** — an
admin working on their own dataset writes no audit row, exactly as
`logConversationAccess` skips a caller reading their own conversation.

What reaches the log is access to a dataset **nobody owns**: one whose creator
was erased under Art. 17, leaving `userId` null. Those rows carry
`metadata.accessBasis = 'orphan'`. The basis name differs from the conversations'
`'system'` deliberately — a `'system'` conversation was never personal, an
`'orphan'` dataset was somebody's until the erasure detached it.

The dataset **list** is deliberately not logged. One entry per page view would
bury the rows that matter.

**A basis is never guessed.** Every dataset handler fetches under its visibility
clause and then narrows the helper's answer: `'owner'`, `'orphan'`, or — for a
row the clause should not have admitted — a **404 and no row at all**. Until
t-693 six handlers wrote `datasetAccessBasis(...) ?? 'orphan'` and four
conversation handlers wrote `access.basis ?? 'owner'` (which
`logConversationAccess` skips, so nothing was written). Both defaults are gone:
the dataset sites 404 on a null as `loadDataset` always has, and
`adminCanViewConversation`'s result is now a discriminated union whose permitted
arm has no `null` to default. Unreachable through today's routes — every clause
admits only the caller's rows and nobody's — so this changes what _would_ be
recorded once the ownership axis widens (`scope.ownership` carries `'team'`),
not what is recorded now. The coupling is written on `DatasetAccessBasis` and
`ExperimentAccessBasis`: widen a visibility clause and you widen the basis in
the same change, or the log over the newly-admitted rows is wrong in the one
place an operator would look to notice reads had widened.

## Experiment actions carry the basis too, and writes are wider

Since t-687 seven of the eight `experiment.*` actions above go through
`logExperimentAccess` (`lib/orchestration/access/experiment-access.ts`) and carry
the same `metadata.accessBasis`, `'owner'` or `'orphan'`, for the same reason:
`AiExperiment.createdBy` is `SetNull`, so a null owner means an Art. 17 erasure
detached one. **Operators will see rows in the audit log that were not there
before** — `experiment.view`, `experiment.compare_view` and
`experiment.verdict_compute` are all new, and the first two appear only for
orphans.

**Reads follow the dataset rule; writes do not.** The two reads —
`experiment.view` and `experiment.compare_view` — skip `'owner'`, exactly as
datasets do. The five writes — `update`, `delete`, `run`, `claim` and
`verdict_compute` — are recorded whoever makes them, owner included, because four
of them already wrote a config-change row for every caller before the basis
existed, and narrowing them to match datasets would delete rows an operator can
read today. (`verdict_compute` is the fifth and wrote nothing at all before
t-687.) The rule is a
**required field at each call site** (`ExperimentAuditRule`: `'always'` or
`'non-owner-only'`), so a new experiment route cannot inherit one by accident.

`experiment.create` stays on the plain `logAdminAction` path: the route stamps
`createdBy` to the caller, so its basis can only ever be `'owner'`.

The experiment **list** is not logged, for the same reason the dataset list is
not. Two models, two audit rules, one place each to read them.
