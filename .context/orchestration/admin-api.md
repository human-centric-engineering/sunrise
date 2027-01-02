# Agent Orchestration — Admin API

Admin-only HTTP surface for managing agents, capabilities, and their relationships. Every capability here is the entry point the admin dashboard will wrap — build against these endpoints with `curl` first.

**Auth:** Every route goes through `withAdminAuth` (`lib/auth/guards.ts`). A platform admin (the `ADMIN` role) reaches all of them. At `multi`, an org OWNER/ADMIN also reaches the routes behind the customer's sections, which are the ones listed in `ORG_TIER_ADMIN_ROUTES` (`lib/auth/admin-tier.ts`), and only in their own org; see [Authorization → Admin tiers](../auth/authorization.md#admin-tiers). Anyone else gets 403, and unauthenticated callers get 401.

**Rate limiting:** Every mutating handler (POST / PATCH / DELETE) is gated by `adminLimiter` (30 req/min, `lib/security/rate-limit.ts`), keyed by `getClientIP(request)`. Most GET routes are unlimited; some sub-resource GETs (capabilities list, capabilities usage, embed-tokens list, invite-tokens list, compare) are also rate-limited.

**Response envelope:** Standard `{ success, data }` / `{ success, error }` shape from `lib/api/responses.ts`. Mutating endpoints throw typed errors (`NotFoundError`, `ConflictError`, `ValidationError`) which `withAdminAuth` funnels through `handleAPIError`.

## Quick Reference

| Endpoint                                                             | Methods            | Purpose                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/admin/orchestration/agents`                                 | GET, POST          | List / create agents                                                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/agents/:id`                             | GET, PATCH, DELETE | Read / update / soft-delete an agent                                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/agents/:id/capabilities`                | GET, POST          | List attached pivots / attach a capability                                                                                                                                                                                                                                                         |
| `/api/v1/admin/orchestration/agents/:id/capabilities/:capId`         | PATCH, DELETE      | Toggle / reconfigure / detach the pivot row                                                                                                                                                                                                                                                        |
| `/api/v1/admin/orchestration/agents/:id/capabilities/usage`          | GET                | Rate limit usage counts per capability (last 60s)                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/agents/:id/instructions-history`        | GET                | Read the full `systemInstructions` audit trail                                                                                                                                                                                                                                                     |
| `/api/v1/admin/orchestration/agents/:id/instructions-revert`         | POST               | Revert to a previous `systemInstructions` version                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/agents/:id/clone`                       | POST               | Deep-clone agent with capability bindings                                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/agents/:id/versions`                    | GET                | List agent version snapshots                                                                                                                                                                                                                                                                       |
| `/api/v1/admin/orchestration/agents/:id/versions/:versionId/restore` | POST               | Restore agent from a version snapshot                                                                                                                                                                                                                                                              |
| `/api/v1/admin/orchestration/agents/bulk`                            | POST               | Bulk activate/deactivate/delete agents                                                                                                                                                                                                                                                             |
| `/api/v1/admin/orchestration/agents/compare`                         | GET                | Compare two agents side-by-side                                                                                                                                                                                                                                                                    |
| `/api/v1/admin/orchestration/agents/export`                          | POST               | Export selected agents as a versioned bundle                                                                                                                                                                                                                                                       |
| `/api/v1/admin/orchestration/agents/import`                          | POST               | Import an agent bundle (skip / overwrite)                                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/agents/:id/invite-tokens`               | GET, POST          | List / create invite tokens for invite_only agents                                                                                                                                                                                                                                                 |
| `/api/v1/admin/orchestration/agents/:id/invite-tokens/:tokenId`      | DELETE             | Revoke an invite token                                                                                                                                                                                                                                                                             |
| `/api/v1/admin/orchestration/agents/:id/embed-tokens`                | GET, POST          | List / create embed tokens for widget auth                                                                                                                                                                                                                                                         |
| `/api/v1/admin/orchestration/agents/:id/embed-tokens/:tokenId`       | PATCH, DELETE      | Update / delete an embed token                                                                                                                                                                                                                                                                     |
| `/api/v1/admin/orchestration/agents/:id/widget-config`               | GET, PATCH         | Read / update per-agent embed-widget appearance + copy (see `embed.md`)                                                                                                                                                                                                                            |
| `/api/v1/admin/orchestration/capabilities`                           | GET, POST          | List / create capabilities                                                                                                                                                                                                                                                                         |
| `/api/v1/admin/orchestration/capabilities/:id`                       | GET, PATCH, DELETE | Read / update / soft-delete a capability                                                                                                                                                                                                                                                           |
| `/api/v1/admin/orchestration/capabilities/:id/agents`                | GET                | Reverse-lookup — agents attaching this capability                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/capabilities/:id/stats`                 | GET                | Capability execution metrics + daily breakdown                                                                                                                                                                                                                                                     |
| `/api/v1/admin/orchestration/providers`                              | GET, POST          | List / create LLM provider configs                                                                                                                                                                                                                                                                 |
| `/api/v1/admin/orchestration/providers/:id`                          | GET, PATCH, DELETE | Read / update / soft-delete a provider config                                                                                                                                                                                                                                                      |
| `/api/v1/admin/orchestration/providers/:id/test`                     | POST               | Run a live connection test against a provider                                                                                                                                                                                                                                                      |
| `/api/v1/admin/orchestration/providers/:id/test-model`               | POST               | Send a trivial prompt to a specific model, report latency                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/providers/:id/models`                   | GET                | Ask the provider directly what models it exposes                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/providers/:id/health`                   | GET, POST          | Read / reset circuit breaker state for a provider                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/models`                                 | GET                | Aggregated model registry (all providers)                                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/workflows`                              | GET, POST          | List / create workflows                                                                                                                                                                                                                                                                            |
| `/api/v1/admin/orchestration/workflows/:id`                          | GET, PATCH, DELETE | Read / update / soft-delete a workflow                                                                                                                                                                                                                                                             |
| `/api/v1/admin/orchestration/workflows/:id/validate`                 | POST               | Structural + semantic validation                                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/workflows/:id/dry-run`                  | POST               | Validate + check inputData against template vars                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/workflows/:id/execute`                  | POST               | Run a workflow — SSE `text/event-stream`                                                                                                                                                                                                                                                           |
| `/api/v1/admin/orchestration/executions/:id`                         | GET                | Read an execution row + parsed trace                                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/executions/:id/status`                  | GET                | Lightweight status read (no trace, polling-friendly)                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/executions/:id/approve`                 | POST               | Approve a `paused_for_approval` execution                                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/executions/:id/cancel`                  | POST               | Cancel a running/paused execution                                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/workflows/:id/definition-history`       | GET                | Workflow definition version history (newest-first)                                                                                                                                                                                                                                                 |
| `/api/v1/admin/orchestration/workflows/:id/definition-revert`        | POST               | Revert to a previous workflow definition version                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/chat/stream`                            | POST               | Streaming chat turn (SSE `text/event-stream`)                                                                                                                                                                                                                                                      |
| `/api/v1/admin/orchestration/knowledge/search`                       | POST               | Hybrid vector + keyword search over chunks                                                                                                                                                                                                                                                         |
| `/api/v1/admin/orchestration/knowledge/patterns/:number`             | GET                | Fetch all chunks for a single design pattern                                                                                                                                                                                                                                                       |
| `/api/v1/admin/orchestration/knowledge/documents`                    | GET, POST          | List documents / upload a new one (multipart)                                                                                                                                                                                                                                                      |
| `/api/v1/admin/orchestration/knowledge/documents/:id`                | GET, DELETE        | Read / delete a document (chunks cascade)                                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/knowledge/documents/:id/rechunk`        | POST               | Re-run chunking + embedding on an existing doc                                                                                                                                                                                                                                                     |
| `/api/v1/admin/orchestration/knowledge/documents/:id/retry`          | POST               | Retry failed document ingestion                                                                                                                                                                                                                                                                    |
| `/api/v1/admin/orchestration/knowledge/graph`                        | GET                | Knowledge graph data (nodes + links)                                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/knowledge/embeddings`                   | GET                | Server-side UMAP projection of every embedded chunk → 2D coordinates                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/knowledge/seed`                         | POST               | Seed the canonical "Agentic Design Patterns" doc                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/conversations`                          | GET                | List conversations (supports `tag` filter)                                                                                                                                                                                                                                                         |
| `/api/v1/admin/orchestration/conversations/:id`                      | GET, PATCH, DELETE | Get, update (title/tags/isActive), or delete conversation                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/conversations/:id/messages`             | GET                | Read messages for one of the caller's conversations                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/conversations/clear`                    | POST               | Bulk-delete the caller's conversations by filter                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/maintenance/tick`                       | POST, GET          | Returns 202 once schedules are claimed; the other tasks run under `after()`, each on its own minimum interval. Returns 200 `{skipped: true, reason}` when the idle gate is armed or a tick is still running; `?force=1` sweeps regardless. GET: `CRON_SECRET` or an admin API key, never a session |
| `/api/v1/admin/orchestration/analytics/topics`                       | GET                | Popular topics by frequency                                                                                                                                                                                                                                                                        |
| `/api/v1/admin/orchestration/analytics/unanswered`                   | GET                | Unanswered questions (hedging detection)                                                                                                                                                                                                                                                           |
| `/api/v1/admin/orchestration/analytics/engagement`                   | GET                | Engagement metrics (conversations, users, depth, trend)                                                                                                                                                                                                                                            |
| `/api/v1/admin/orchestration/analytics/content-gaps`                 | GET                | Content gap analysis (high unanswered ratio topics)                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/analytics/feedback`                     | GET                | Feedback summary (thumbs up/down by agent)                                                                                                                                                                                                                                                         |
| `/api/v1/admin/orchestration/costs`                                  | GET                | Cost breakdown by day / agent / model                                                                                                                                                                                                                                                              |
| `/api/v1/admin/orchestration/costs/summary`                          | GET                | Today / week / month totals, per-agent, per-model                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/costs/alerts`                           | GET                | Agents at or above 80% of their monthly budget                                                                                                                                                                                                                                                     |
| `/api/v1/admin/orchestration/settings`                               | GET, PATCH         | Singleton: model defaults, global cap, search config                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/agents/:id/budget`                      | GET                | Read-only budget status (use PATCH agent to mutate)                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/agents/:id/evaluation-trend`            | GET                | Per-agent F/G/R quality trend across the caller's completed sessions                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/evaluations`                            | GET, POST          | List the caller's evaluation sessions / create one                                                                                                                                                                                                                                                 |
| `/api/v1/admin/orchestration/evaluations/:id`                        | GET, PATCH         | Read / update an evaluation session                                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/evaluations/:id/logs`                   | GET                | Read log events for one of the caller's sessions                                                                                                                                                                                                                                                   |
| `/api/v1/admin/orchestration/evaluations/:id/complete`               | POST               | Run the AI analysis pass + named-metric scoring and flip to `completed`                                                                                                                                                                                                                            |
| `/api/v1/admin/orchestration/evaluations/:id/rescore`                | POST               | Re-run named-metric scoring on a completed session (overwrites scores in place)                                                                                                                                                                                                                    |
| `/api/v1/admin/orchestration/quiz-scores`                            | GET, POST          | List / save quiz scores                                                                                                                                                                                                                                                                            |
| `/api/v1/admin/orchestration/agents/:id/versions`                    | GET                | List agent config version history                                                                                                                                                                                                                                                                  |
| `/api/v1/admin/orchestration/agents/:id/versions/:versionId`         | GET, POST          | Get version / restore to this version                                                                                                                                                                                                                                                              |
| `/api/v1/admin/orchestration/webhooks`                               | GET, POST          | List / create webhook subscriptions                                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/webhooks/:id`                           | GET, PATCH, DELETE | Get / update / delete a webhook subscription                                                                                                                                                                                                                                                       |
| `/api/v1/admin/orchestration/webhooks/:id/deliveries`                | GET                | Delivery log for a webhook subscription                                                                                                                                                                                                                                                            |
| `/api/v1/admin/orchestration/webhooks/deliveries/:id/retry`          | POST               | Retry a failed webhook delivery                                                                                                                                                                                                                                                                    |
| `/api/v1/admin/orchestration/workflows/:id/execute-stream`           | GET                | SSE stream for workflow execution (EventSource-friendly)                                                                                                                                                                                                                                           |
| `/api/v1/admin/orchestration/workflows/:id/save-as-template`         | POST               | Save workflow as a reusable template                                                                                                                                                                                                                                                               |
| `/api/v1/admin/orchestration/workflows/templates`                    | GET                | Built-in templates (from code) + the org's own; `?source=builtin\|custom`                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/conversations/export`                   | GET                | Export conversations as JSON or CSV                                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/conversations/search`                   | POST               | Semantic search across conversation messages                                                                                                                                                                                                                                                       |
| `/api/v1/admin/orchestration/hooks`                                  | GET, POST          | List / create event hooks                                                                                                                                                                                                                                                                          |
| `/api/v1/admin/orchestration/hooks/:id`                              | GET, PATCH, DELETE | Get / update / delete an event hook                                                                                                                                                                                                                                                                |
| `/api/v1/admin/orchestration/hooks/:id/deliveries`                   | GET                | Paginated delivery history for an event hook                                                                                                                                                                                                                                                       |
| `/api/v1/admin/orchestration/hooks/deliveries/:id/retry`             | POST               | Retry a `failed` / `exhausted` event-hook delivery                                                                                                                                                                                                                                                 |
| `/api/v1/admin/orchestration/observability/dashboard-stats`          | GET                | Aggregated observability metrics                                                                                                                                                                                                                                                                   |

Validation schemas for every payload live in `lib/validations/orchestration.ts`.

## Agents

### List agents

```
GET /api/v1/admin/orchestration/agents?page=1&limit=20&isActive=true&provider=anthropic&q=support
```

Filters: `isActive` (coerced bool), `provider` (exact match), `q` (case-insensitive `OR` across `name` / `slug` / `description`). Response uses `paginatedResponse` — `{ success, data, meta: { page, limit, total, totalPages } }`. Each item includes `_count: { capabilities, conversations }`, `_budget: BudgetSummary | null` (batch-computed via `groupBy` — not per-row) and `_unapprovedProviders: string[] | null` — the providers the agent names that its org is no longer approved for (§120 t-745; one policy read for the page, `null` when unknown: no org in scope, or the policy could not be read). `GET /agents/:id` carries the same field. Types: `AiAgentListItem` in `types/orchestration.ts`.

### Create agent

```bash
curl -X POST /api/v1/admin/orchestration/agents \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Support Bot",
    "slug": "support-bot",
    "description": "Answers customer questions",
    "systemInstructions": "You are a helpful support assistant.",
    "model": "claude-sonnet-4-6",
    "provider": "anthropic"
  }'
```

Validated by `createAgentSchema`. **`provider` is required and has no default** — it used to default to `'anthropic'`, and that was a fail-open: the value is written to `AiAgent.provider` as an _explicit_ operator choice, and `resolveAgentProviderAndModel` never re-filters an explicit provider, so on an install whose `registerProviderEligibility` rule forbids anthropic a create that simply omitted the field pinned a forbidden provider permanently and silently. Omitting it now returns 400 `Provider is required`. `model` has always been required for the same reason.

> The **column** default was dropped in the same change (`20260905093659_drop_ai_agent_provider_default`), so `provider` is now required in `AiAgentCreateInput` too — a `prisma.aiAgent.create()` that omits it is a compile error rather than a silent substitution. That is what closed the class: the form's `defaultValues`, this schema and the column were three layers each able to supply a provider nobody stated. The empty string stays meaningful and stays allowed at every layer — it is the dynamic-resolution contract system-seeded agents use, the same one `model` uses.

Optional fields include `rateLimitRpm` (Int, per-agent rate limit in requests/minute — null uses global default) and `runtimePromptManaged` (Boolean, default `false`) + `runtimePromptNote` (nullable String ≤ 2,000 chars) — an advisory, behaviour-neutral marker for agents whose system prompt is built in application code per call rather than read from the stored instruction fields; the runtime never reads it (see [`.context/admin/agent-form.md`](../admin/agent-form.md#runtime-built-prompt-honesty-flag)). New agents start with `systemInstructionsHistory: []` and `createdBy = session.user.id`. Slug collision → 409 `ConflictError`.

### Update agent — `systemInstructions` audit push

```bash
curl -X PATCH /api/v1/admin/orchestration/agents/<id> \
  -d '{ "systemInstructions": "You are a friendlier support assistant." }'
```

All `updateAgentSchema` fields are optional and applied conditionally. The **only** fiddly behaviour is the history push:

- When `body.systemInstructions !== undefined && body.systemInstructions !== current.systemInstructions`, the route pushes the _previous_ value onto `systemInstructionsHistory`:
  ```json
  { "instructions": "<old value>", "changedAt": "<ISO>", "changedBy": "<admin user id>" }
  ```
- If `systemInstructionsHistory` is malformed in the DB, it's logged via `logger.warn` and reset to `[]` before the push. Nothing explodes.
- Updates that don't change `systemInstructions` never touch the history column.

### System agent protection

Sunrise's [platform agents](./platform-agents.md) (e.g. `pattern-advisor`, `quiz-master`, the judges) are `isSystem: true` rows, one instance per org, and every reconcile writes their platform-owned fields back. So the API refuses a change to those fields rather than accept it and have it undone (`lib/orchestration/agents/platform-agent-guard.ts`, §116 t-725). The split is the agent field registry's `platformAgent` flag. System agents:

- **Cannot be deleted** — `DELETE` returns 403 `ForbiddenError('System agents cannot be deleted')`.
- **Cannot have a platform-owned field changed** — `PATCH` returns 403 naming every such field it would change, and listing what the org can change. That covers `slug`, `systemInstructions`, `isActive` (in both directions: a retired agent stays off), `profileId`, the knowledge grants and every other behavioural field. Values are compared, not keys: a field sent unchanged passes (JSON by value, grants as sets), so a client echoing the whole agent back is refused only for what it actually changed.
- **Can have the org's fields changed** — `provider`, `model`, `fallbackProviders`, `providerConfig`, `monthlyBudgetUsd`, `maxCostPerTurnUsd`, `rateLimitRpm`, `retentionDays`, `serviceTier` succeed and version normally.
- **Have locked bindings** — the binding routes return 403 for attach, detach, and a change to a binding's `isEnabled`, which the reconcile writes back. `customConfig` and `customRateLimit` stay writable: the reconcile never writes them. `mcp-system`'s definition leaves its bindings to the org (`capabilityBindings: 'org'`), so every binding route accepts them there.
- **Have a locked widget config** — `PATCH /agents/:id/widget-config` returns 403.
- **Can be version-restored, org fields only** — `POST /versions/:versionId/restore` applies the snapshot's org-tunable fields and leaves the platform-owned fields and the grants at their current values (see [Agent version restore](#agent-version-restore)).

`GET /agents/:id` carries the same split for the form: `platformAgent: { lockedFields, tunableFields, bindingsLocked, picksOwnBinding, bindingFollowsPlatform }` on a system agent, `null` otherwise. `picksOwnBinding` says whether the platform picks the agent's provider and model while it owns them (`bindingOwner`, t-798); the form offers the hand-back on those agents (t-818). `bindingFollowsPlatform` says the platform owns them now, the rule a version restore applies (t-821).

**Reserved slugs.** Creating an agent, or renaming one, to a registered platform slug returns 400 `VALIDATION_ERROR` with `details.slug`. Clone refuses such a slug when the caller chose it, and skips past it when it generated it. `POST /agents/import` and the config restore skip such an agent with a warning.

The `isSystem` flag is set only by the platform-agent reconcile and is not exposed as a writable field on create/update schemas.

### Delete agent

`DELETE /api/v1/admin/orchestration/agents/:id` is a **soft delete** (`isActive = false`). Rejected with 403 if the agent is a system agent (`isSystem: true`). `AiAgent` has FKs from `AiConversation`, `AiMessage`, `AiCostLog`, and `AiEvaluationSession`; a hard delete would either cascade audit data or fail. If you really need a hard delete, use Prisma Studio.

## Agent ↔ Capability pivot

### List attached capabilities

```
GET /api/v1/admin/orchestration/agents/:id/capabilities
```

Returns every `AiAgentCapability` pivot row for the agent with the related `AiCapability` eagerly loaded (ordered by `capability.name asc`). 404 when the agent doesn't exist. Admin-auth gated, rate-limited. This is the endpoint the agent edit page's Capabilities tab reads to populate the "Attached" column — see [`../admin/agent-form.md`](../admin/agent-form.md).

### Attach a capability

```bash
curl -X POST /api/v1/admin/orchestration/agents/<agentId>/capabilities \
  -d '{
    "capabilityId": "<cuid>",
    "isEnabled": true,
    "customConfig": { "maxResults": 5 },
    "customRateLimit": 30
  }'
```

Creates an `AiAgentCapability` row. Validates that both the agent and capability exist. `P2002` (already attached) → 409. On success the route calls `capabilityDispatcher.clearCache()` so the dispatcher picks up the new binding on its next dispatch.

### Update or detach

`PATCH` and `DELETE` on `/agents/:id/capabilities/:capId` both use the compound key `(agentId, capabilityId)` — **`capId` is the `AiCapability.id`**, not the pivot row id, which keeps URLs predictable and matches the attach body.

- `PATCH` body: `{ isEnabled?, customConfig?, customRateLimit? }` (`updateAgentCapabilitySchema`).
- `DELETE` returns `{ agentId, capabilityId, detached: true }`.
- `P2025` (link not found) → 404.
- Both call `capabilityDispatcher.clearCache()` on success.

### Capability usage

```
GET /api/v1/admin/orchestration/agents/:id/capabilities/usage
```

Returns a map of capability slug → call count within the last 60-second sliding window. Queries `AiCostLog` where `operation = 'tool_call'`, grouped by `metadata->>'slug'`. Used by the capabilities tab to render live usage badges against configured rate limits.

```json
{ "success": true, "data": { "usage": { "search_knowledge_base": 12, "get_pattern_detail": 3 } } }
```

## Instructions history & revert

### Read history

```
GET /api/v1/admin/orchestration/agents/:id/instructions-history
```

Response:

```json
{
  "success": true,
  "data": {
    "agentId": "<cuid>",
    "slug": "support-bot",
    "current": "You are a helpful support assistant.",
    "history": [
      { "instructions": "...", "changedAt": "...", "changedBy": "...", "versionIndex": 2 }
    ]
  }
}
```

`history` is returned **newest first** for UI convenience, but each entry carries an explicit `versionIndex` field that points at the **raw oldest→newest DB position** — i.e. the exact value the `/instructions-revert` endpoint expects. Clients should pass `history[n].versionIndex` straight through rather than the array position `n`, otherwise the newest-first display order would silently invert the target version. Malformed rows log a warning and return `history: []` rather than failing.

### Revert

```bash
curl -X POST /api/v1/admin/orchestration/agents/<id>/instructions-revert \
  -d '{ "versionIndex": 0 }'
```

Validated by `instructionsRevertSchema`. `versionIndex` is an index into the stored (oldest-first) array — always pass the `versionIndex` carried on the GET response entry, not the array position of the entry in the newest-first list. The route:

1. Fetches the agent.
2. Parses history via `systemInstructionsHistorySchema.safeParse`. Malformed history → 400 `ValidationError` ("cannot revert").
3. Validates `versionIndex < history.length` → 400 if out of range.
4. Pushes the **current** `systemInstructions` onto history with a new timestamp / `changedBy` entry — so the value you're reverting _from_ is recoverable.
5. Writes the target version into `systemInstructions` and the grown history back to the column in a single Prisma `update`.
6. In the same transaction, saves the result as a new `AiAgentVersion` (`ensureBaselineVersion` before the update, `recordAgentVersion` after it, from `lib/orchestration/agents/agent-versioning.ts`), so the newest version still equals what the agent runs and chat turns are pinned to it (t-779).

Without step 4, an accidental revert would be permanent. Don't remove it.

### Clone agent

```
POST /api/v1/admin/orchestration/agents/:id/clone
```

Deep-clones an agent including capability bindings in a single transaction. The new agent gets a fresh `systemInstructionsHistory` (empty) and the session user as `createdBy`.

**Optional body** (defaults apply when omitted):

| Field  | Type   | Default                  |
| ------ | ------ | ------------------------ |
| `name` | string | `"{source.name} (Copy)"` |
| `slug` | string | `"{source.slug}-copy"`   |

Slug collision: if the slug is taken, retries with `-copy-2`, `-copy-3`, up to 5 attempts. Returns **201** with the new agent on success, **409** if all slug variants are taken.

Schema: `cloneAgentBodySchema` in `lib/validations/orchestration.ts`.

### Agent version restore

```
POST /api/v1/admin/orchestration/agents/:id/versions/:versionId/restore
```

Restores an agent to a previous version snapshot. Loads the `AiAgentVersion.snapshot` JSON, applies the snapshotted config to the agent, replaces the knowledge grants, and writes a new version recording the restore. The snapshot model is **point-in-time** (`snapshot` = config _as of_ that version), so "restore to vN" reproduces the agent exactly as it was at vN.

**Fields re-applied on restore** are the registry's versioned scalar set (`versionedScalarFieldNames()` — the single source of truth, so a new versioned field is restored automatically), **plus the knowledge grants** (`grantedTagIds` / `grantedDocumentIds`, reconnected from the snapshot; ids whose tag/document was deleted since are dropped so a stale id can't FK-fail the restore) and **`knowledgeAccessMode`** (restored together with the grants, followed by an access-resolver cache invalidation). `systemInstructions` is restored with the same history-push the PATCH route uses.

**System agents (`isSystem: true`) are restorable**, but only their org-tunable fields are applied — provider, model, fallbacks, provider config, budget, per-turn cap, rate limit and retention. Every platform-owned field keeps its current value, and the knowledge grants are left as they are: the PATCH route refuses those same fields, and the next reconcile would write them back anyway. On an agent whose provider and model the platform picks, while `bindingOwner` is `'platform'` (t-821), those two and the provider config are also left as they are, and the provider is not checked against the org's approved providers. The version's fallbacks are restored without the current primary, and are still checked. On such an agent the write is conditional on the owner, provider and model the restore read: if a reconcile or a hand-back changed them in between, it returns 409 `CONFLICT` and writes nothing, for the admin to retry. Non-system agents restore the full config.

**Response (200):**

```jsonc
{
  "success": true,
  "data": {
    "agent": {/* updated agent */},
    "restoredFromVersion": 3,
    "newVersion": 6,
  },
}
```

Returns **404** if the agent or version doesn't exist; **400** if the stored snapshot fails validation.

Every agent gets an explicit **`v1` ("Initial configuration")** snapshot at create/clone time (and the seed backfill gives pre-existing agents one), so the original config is always a restorable entry — a single later edit can be rolled back. The first edit of a legacy agent that has no version rows backfills its pre-edit state as `v1` before writing the post-edit version.

**Key file:** `app/api/v1/admin/orchestration/agents/[id]/versions/[versionId]/restore/route.ts`

## Export / import

Bundles are versioned (`version: '1'`) and strip server-owned fields (`id`, `createdAt`, `updatedAt`, `createdBy`). Cross-environment relations travel by **slug**, not by id, so bundles are portable: capabilities (`capabilities[].slug`), the linked profile (`profileSlug`), granted knowledge tags (`knowledgeTagSlugs`), and granted knowledge documents (`knowledgeDocumentSlugs` — `AiKnowledgeDocument.slug`, #338). A capability slug missing in the target env warn-skips; a missing profile / tag / document slug **fails the whole import** with an actionable message.

### Export

```bash
curl -X POST /api/v1/admin/orchestration/agents/export \
  -d '{ "agentIds": ["<cuid>", "<cuid>"] }' \
  -o bundle.json
```

Validated by `exportAgentsSchema` (1–100 ids). Any missing id → 404. Response shape:

```json
{
  "success": true,
  "data": {
    "version": "1",
    "exportedAt": "2026-04-10T12:00:00.000Z",
    "agents": [
      {
        "name": "Support Bot",
        "slug": "support-bot",
        "description": "...",
        "systemInstructions": "...",
        "systemInstructionsHistory": [],
        "model": "claude-sonnet-4-6",
        "provider": "anthropic",
        "providerConfig": null,
        "temperature": 0.7,
        "maxTokens": 4096,
        "monthlyBudgetUsd": null,
        "metadata": null,
        "isActive": true,
        "profileSlug": null,
        "knowledgeTagSlugs": ["hr-policies"],
        "knowledgeDocumentSlugs": ["employee-handbook-a3f9c1b2"],
        "capabilities": [
          { "slug": "search-web", "isEnabled": true, "customConfig": null, "customRateLimit": null }
        ]
      }
    ]
  }
}
```

The response also sets `Content-Disposition: attachment; filename="agents-export-<ISO>.json"` so hitting the route from a browser triggers a Save As dialog.

### Import

```bash
curl -X POST /api/v1/admin/orchestration/agents/import \
  -d '{ "bundle": { ... }, "conflictMode": "skip" }'
```

Validated by `importAgentsSchema`. `conflictMode` defaults to `'skip'` — the safer default for accidental re-imports. Per agent:

| State                    | `skip`                        | `overwrite`                                                |
| ------------------------ | ----------------------------- | ---------------------------------------------------------- |
| Slug exists in target DB | Increment `results.skipped`   | Update the row in place, `deleteMany` + rebuild pivot rows |
| Slug does not exist      | Create the agent + pivot rows | Create the agent + pivot rows                              |

A created or overwritten agent also gets an `AiAgentVersion` for its imported config (`v1` for a created one), so its newest version equals what it runs (t-779); an overwrite first saves an agent with no history as `v1`, so its prior config is kept.

Capability slugs that don't exist in the target environment are collected into `results.warnings[]` rather than failing the whole import — bundles frequently come from superset environments. The entire import runs inside a single `prisma.$transaction`, so any failure rolls the whole operation back. `capabilityDispatcher.clearCache()` is called once at the very end.

Response:

```json
{
  "success": true,
  "data": {
    "imported": 2,
    "overwritten": 0,
    "skipped": 1,
    "warnings": ["Agent 'support-bot': capability 'legacy-tool' not found — skipped"]
  }
}
```

## Capabilities

Mirrors the agent endpoints. `createCapabilitySchema` validates everything including the `functionDefinition` (OpenAI function schema). `POST`, `PATCH`, and `DELETE` all call `capabilityDispatcher.clearCache()` so the dispatcher re-reads the registry on its next dispatch.

```bash
# List
curl '/api/v1/admin/orchestration/capabilities?category=web&executionType=internal'

# Create
curl -X POST /api/v1/admin/orchestration/capabilities \
  -d '{
    "name": "Web Search",
    "slug": "web_search",
    "description": "Search the web via DuckDuckGo",
    "category": "web",
    "functionDefinition": {
      "name": "web_search",
      "description": "Search the web and return matching results",
      "parameters": { "type": "object", "properties": {}, "required": [] }
    },
    "executionType": "internal",
    "executionHandler": "WebSearchCapability"
  }'

# Soft delete (returns { id, isActive: false }) — blocked for system capabilities
curl -X DELETE /api/v1/admin/orchestration/capabilities/<id>
```

**`functionDefinition.name` must equal `slug`, and the definition must be complete.** The slug is the tool name advertised to the LLM, and dispatch resolves the name a model emits back as a slug — so a divergent pair would be permission-checked as one capability and executed as another (#509). `description` and `parameters` are required because a write replaces the whole JSON column; a partial definition discards the rest and leaves a row the runtime cannot parse. Capability slugs accept underscores as well as hyphens (unlike every other slug) and are capped at 64 characters, the provider tool-name limit.

Slug collisions on create → 409 `ConflictError`. On PATCH slug collisions → 400 `ValidationError` with `{ slug: ['Slug is already in use'] }`.

### System capability protection

Capabilities seeded by the platform (e.g. `search_knowledge_base`, `get_pattern_detail`, `estimate_workflow_cost`) have `isSystem: true`. System capabilities:

- **Cannot be deleted** — `DELETE` returns 403 `ForbiddenError('System capabilities cannot be deleted')`.
- **Cannot be deactivated** — `PATCH { isActive: false }` returns 403 `ForbiddenError('System capabilities cannot be deactivated')`.
- **Can be edited** — other fields (description, rateLimit, etc.) can still be updated.

### Reverse-lookup: agents using a capability

```
GET /api/v1/admin/orchestration/capabilities/:id/agents
```

Returns the minimal agent projection for every agent in the caller's org that currently attaches this capability via the `AiAgentCapability` pivot — `[{ id, name, slug, isActive }]`, ordered by agent name — with `meta: { otherOrgAgentCount }` for agents in other orgs (active or not), counted and never named (§107 t-752; `0` at `single`; with no org entered — an admin API key — nothing is the caller's, so the array is empty and every agent is in the count). The array keeps its pre-t-752 shape. Empty array if nothing attached; 404 on unknown id; 400 on invalid CUID. Mirrors the additive `/agents/:id/capabilities` exception taken in Session 4.2.

Consumers:

- **Capabilities list page** — `_agents` array is now returned inline on each capability from `GET /capabilities`, so the list page no longer makes per-row requests. This endpoint is still used by the edit page.
- **Capability edit page** — the Safety tab's "Used by N agents" card and the quarantine card's blast radius. The soft-delete warning lives on the list page and reads the list's inline `_agents` / `_otherOrgAgentCount`.

## Providers

CRUD over `AiProviderConfig`, plus a live connection test and a per-provider model listing.

### API-key safety (hard guarantee)

`AiProviderConfig` stores only `apiKeyEnvVar` — the **name** of the environment variable, never the key itself. Every GET / POST / PATCH response hydrates rows with:

```json
{ "apiKeyEnvVar": "ANTHROPIC_API_KEY", "apiKeyPresent": true }
```

`apiKeyPresent` is derived from `typeof process.env[apiKeyEnvVar] === 'string' && length > 0` inside `isApiKeyEnvVarSet()` in `lib/orchestration/llm/provider-manager.ts`. The env var **value** is never read into a response, returned from a route, or written to a log. This is covered by the "never exposes env var value" assertion in `tests/integration/api/v1/admin/orchestration/providers.id.test.ts`.

### SSRF safety (hard guarantee)

`AiProviderConfig.baseUrl` is an admin-settable outbound HTTP target — without guardrails a malicious admin could point it at AWS IMDS (`169.254.169.254`), an RFC1918 host, or an internal service and use the live `/test` + `/models` routes as a blind-SSRF oracle. Three layers defend against this:

1. **Schema validation** — `providerConfigSchema` and `updateProviderConfigSchema` both `.superRefine()` through `checkSafeProviderUrl()` in `lib/security/safe-url.ts`. Rejects non-`http(s)` schemes, cloud metadata hosts (AWS / GCP / Azure / Alibaba), `0.0.0.0` / `[::]`, RFC1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64/10`), link-local (`169.254/16`, `fe80::/10`), IPv6 unique-local (`fc00::/7`), and loopback unless the row is marked `isLocal: true`.
2. **Build-time re-check** — `buildProviderFromConfig()` in `provider-manager.ts` calls the same validator before passing `baseUrl` to `OpenAiCompatibleProvider`. Throws `ProviderError({ code: 'unsafe_base_url' })` on reject. Catches PATCH merges where `isLocal` was flipped without `baseUrl` being re-sent, plus any direct DB writes that bypass Zod (seed scripts, migrations, manual SQL).
3. **Error-oracle suppression** — `/providers/:id/test` and `/providers/:id/models` never forward raw SDK error messages to the client. The test route returns a flat `{ ok: false, models: [], error: 'connection_failed' }`; the models route returns a generic `"Provider X is unavailable"` at 503. The actual SDK error is logged server-side via `log.warn()` only. Without this, a bad-baseUrl attacker could distinguish ECONNREFUSED vs. TLS failure vs. 404 and use that as a port-scanning signal.

Loopback is only permitted when the provider row explicitly sets `isLocal: true` — this is how "local" provider rows pointing at Ollama / LM Studio / vLLM on the same box work. Even with `isLocal: true`, private / link-local / metadata ranges remain blocked; local model servers run on loopback, not on the LAN.

No DNS resolution happens at validate-time — defending against DNS rebinding would require pinning the resolved IP through the subsequent fetch, which the OpenAI / Anthropic SDKs don't expose. The build-time re-check is still run on every `getProvider()` miss, which narrows the rebinding window. See the module comment at the top of `lib/security/safe-url.ts` for full details.

### List / create

```bash
curl '/api/v1/admin/orchestration/providers?isActive=true&providerType=anthropic&q=claude'
```

Filters: `isActive` (coerced bool), `providerType` (`anthropic` / `openai-compatible`), `isLocal` (coerced bool), `q` (case-insensitive match on `name` / `slug`). Response is paginated; each row carries `apiKeyPresent`, `approvedForOrg` (whether the org in context may use it, §120 t-745: always `true` at `single` and for the install org, `null` when unknown: no org in scope, or the policy could not be read) and `circuitBreaker: { state, failureCount, openedAt, config }` (from in-memory breaker state, defaults to `{ state: 'closed', failureCount: 0 }` if no breaker exists).

```bash
curl -X POST /api/v1/admin/orchestration/providers \
  -d '{
    "name": "Anthropic",
    "slug": "anthropic",
    "providerType": "anthropic",
    "apiKeyEnvVar": "ANTHROPIC_API_KEY",
    "isActive": true
  }'
```

Validated by `providerConfigSchema`. `apiKeyEnvVar` must match `/^[A-Z][A-Z0-9_]*$/`. `slug` or `name` conflict → 409 `ConflictError`. Successful writes call `providerManager.clearCache()` so the next `getProvider()` rebuilds the instance.

### Read / update / delete

`GET /providers/:id` hydrates `apiKeyPresent`. `PATCH` uses `updateProviderConfigSchema` (all fields optional, `apiKeyEnvVar` and `baseUrl` nullable). On slug change the route clears the cache for **both** the old and new slug so no stale instance lingers. `DELETE` is a **soft delete** (`isActive = false`) and clears the cache for that slug.

### Test connection

```bash
curl -X POST /api/v1/admin/orchestration/providers/<id>/test
```

Rate-limited. Loads the provider row, calls `providerManager.testProvider(slug)`, returns:

```json
{ "success": true, "data": { "ok": true, "models": ["claude-sonnet-4-6", "..."] } }
```

`{ ok: false }` is returned with **HTTP 200** — the endpoint itself succeeded; the provider just failed. Only 404 / 401 / 403 / 5xx indicate the endpoint itself broke. A thrown `ProviderError` is caught and surfaced in `{ ok: false, error }` at 200.

### Test model

```bash
curl -X POST /api/v1/admin/orchestration/providers/<id>/test-model \
  -H 'Content-Type: application/json' \
  -d '{ "model": "claude-sonnet-4-6" }'
```

Rate-limited. Sends a trivial prompt (`"Say hello."`, maxTokens: 10, temperature: 0) to the specified provider + model combination. Returns:

```json
{ "success": true, "data": { "ok": true, "latencyMs": 246, "model": "claude-sonnet-4-6" } }
```

On model failure: `{ ok: false, latencyMs: null, model }` at **HTTP 200** (same convention as `/test`). Raw SDK errors are logged server-side but never forwarded to the client.

### List models (per provider)

```bash
curl /api/v1/admin/orchestration/providers/<id>/models
```

Calls `getProvider(slug).listModels()` live — this is "what does _this_ provider say it has", distinct from the aggregated registry below. Failures return 503 via a typed error so callers can differentiate transient provider outages from 404s.

### Provider health (circuit breaker)

```bash
# Read breaker state
curl /api/v1/admin/orchestration/providers/<id>/health

# Reset the breaker (rate-limited)
curl -X POST /api/v1/admin/orchestration/providers/<id>/health
```

GET returns the circuit breaker status for the provider: `{ state, failureCount, openedAt, config }`. When no breaker exists yet (provider has never been called), returns a default closed state.

POST resets the breaker to closed (useful after a provider outage is resolved). Rate-limited by `adminLimiter`.

### Per-provider timeout

Providers support optional `timeoutMs` (1,000–300,000 ms) and `maxRetries` (0–10) fields set via POST/PATCH. Resolution order in `buildProviderFromConfig()`: `config.timeoutMs` → `LOCAL_TIMEOUT_MS` (if `isLocal`) → `DEFAULT_TIMEOUT_MS`. These are passed to the provider SDK constructor.

### Aggregated model registry

```bash
curl /api/v1/admin/orchestration/models
curl '/api/v1/admin/orchestration/models?refresh=true'
```

Returns `{ models, refreshed }` from `modelRegistry.getAvailableModels()` — the merged view across static fallback + OpenRouter. `?refresh=true` calls `refreshFromOpenRouter({ force: true })` first and **rate-limits the refresh path only**. The plain GET is unrate-limited per house convention.

## Workflows

CRUD over `AiWorkflow`, plus a pure-logic DAG `/validate` endpoint and a live SSE `/execute` path. The runtime engine is documented in [`engine.md`](./engine.md); execution HTTP contracts are in [Executions](#executions) below.

### List / create / read / update / delete

```bash
curl '/api/v1/admin/orchestration/workflows?isActive=true&isTemplate=false&q=onboarding'
```

Filters: `isActive`, `isTemplate`, `q` (matches `name` / `slug` / `description`). Paginated. Each item includes `_count: { executions: number }`. Types: `AiWorkflowListItem` in `types/orchestration.ts`.

```bash
curl -X POST /api/v1/admin/orchestration/workflows \
  -d '{
    "name": "Research Pipeline",
    "slug": "research-pipeline",
    "description": "Multi-step research workflow",
    "workflowDefinition": {
      "entryStepId": "start",
      "errorStrategy": "fail",
      "steps": [
        { "id": "start", "name": "Start", "type": "llm_call", "config": {}, "nextSteps": [] }
      ]
    }
  }'
```

Validated by `createWorkflowSchema`. `PATCH` re-runs `updateWorkflowSchema` over provided fields — including the Zod validation of `workflowDefinition` — so a malformed update never slips in. `DELETE` is a **soft delete**.

### Validate workflow

```bash
curl -X POST /api/v1/admin/orchestration/workflows/<id>/validate
```

Empty body. Runs structural validation (`validateWorkflow`) then semantic validation (`semanticValidateWorkflow`). Structural checks: DAG integrity, cycles, reachability, step-type configs. Semantic checks: model overrides exist in registry, their providers are active, capability slugs are active.

**Structural error codes:** `MISSING_ENTRY`, `UNKNOWN_TARGET`, `UNREACHABLE_STEP`, `CYCLE_DETECTED`, `DUPLICATE_STEP_ID`, `MISSING_APPROVAL_PROMPT`, `MISSING_CAPABILITY_SLUG`, `MISSING_GUARD_RULES`, `MISSING_EVALUATE_RUBRIC`, `MISSING_EXTERNAL_URL`.

**Semantic error codes:** `UNKNOWN_MODEL_OVERRIDE`, `INACTIVE_PROVIDER`, `PROVIDER_NOT_APPROVED` (at `multi`; §120 t-743), `INACTIVE_CAPABILITY`, `INACTIVE_AGENT`.

```json
{
  "success": true,
  "data": {
    "ok": false,
    "errors": [
      { "code": "UNKNOWN_TARGET", "stepId": "a", "message": "..." },
      { "code": "INACTIVE_PROVIDER", "stepId": "b", "message": "..." }
    ]
  }
}
```

Errors are **typed by `code`**, never just message strings — clients and the workflow-editor UI should render them structurally.

### Dry-run workflow

```bash
curl -X POST /api/v1/admin/orchestration/workflows/<id>/dry-run \
  -d '{ "inputData": { "query": "test", "topic": "AI" } }'
```

Runs structural + semantic validation and extracts `{{input.key}}` template variables from step configs. Checks if `inputData` covers all referenced variables.

```json
{
  "success": true,
  "data": {
    "ok": true,
    "errors": [],
    "warnings": ["Template variable \"{{input.missing}}\" is not provided in inputData"],
    "extractedVariables": ["missing", "query", "topic"]
  }
}
```

`extractedVariables` includes `"__whole__"` when a step uses bare `{{input}}`. Warnings are informational — they don't set `ok: false`.

Schema: `dryRunWorkflowBodySchema` in `lib/validations/orchestration.ts`.

## Executions

Three admin routes drive the runtime engine. The engine implementation lives in `lib/orchestration/engine/` — see [`engine.md`](./engine.md) for the event model, executor registry, context lifecycle, and error strategies. This section is the **HTTP contract**.

**Ownership scoping.** Every route gates on `adminCanViewExecution` (`lib/orchestration/access/execution-access.ts`): the caller's own runs, plus **system-owned** ones — schedule- and inbound-triggered runs carry `userId = null` because nobody with an account started them ([#502](https://github.com/human-centric-engineering/sunrise/issues/502)), and without that arm they would be invisible and un-actionable here. The system arm is the authorization policy's answer, read from `session.unattributedReads.execution`: it is open on a default install, and a fork that narrows `canRead` gets 404s here instead — except on `approve` / `reject` / `cancel`, which additionally admit an admin the run's trace names in `approverUserIds` (`cancel` only while it is `paused_for_approval`). That exception covers the act and not the discovery, on every install: the list and detail routes have no approver arm, so a delegated approver who is neither the owner nor admitted by the policy reaches their gate through the notification link, not the queue — and under a narrowing policy that is the position for system-owned runs too. Settled with t-690: the read routes stay as they are, and a fork's policy must admit some principal to ownerless executions (`checkOwnerlessReachability` in `lib/auth/orphan-reads.ts` is the test). See [`.context/auth/authorization.md`](../auth/authorization.md). A lookup on another admin's own run via `GET /executions/:id` or `POST /executions/:id/approve` returns **404**, not 403 — we do not confirm existence of rows outside what the caller can see. The same rule applies when resuming via `?resumeFromExecutionId=` on `/execute`.

### Execute workflow (SSE)

```bash
curl -N -X POST /api/v1/admin/orchestration/workflows/<id>/execute \
  -H 'Content-Type: application/json' \
  -d '{
    "inputData": { "query": "Summarise the ReAct pattern" },
    "budgetLimitUsd": 0.5
  }'
```

Validated by `executeWorkflowBodySchema` (`inputData` required, optional `budgetLimitUsd`). The route:

1. Runs admin auth + rate limit.
2. Loads the workflow, rejects with **404** when missing, **400 VALIDATION_ERROR** when `isActive === false`.
3. Runs `validateWorkflow()` pre-flight on the stored definition — structural errors surface as `400` with the full DAG error list on `error.details`.
4. Optionally resolves `?resumeFromExecutionId=<cuid>` — gated by `adminCanViewExecution`, so another admin's own run is **404** (never 403) while a system-owned one resumes for anybody. A resumed run **keeps the user context it was created with**, exactly as it keeps its pinned `versionId` and persisted `scope`: the route passes the row's `userId`, not the resuming admin's. Handing over the session id would give a system-owned run's second half a user context its first half never had — `judge_call` would start filing a stranger's transcript into that admin's history, and `user_memory` would read their remembered facts from inbound traffic. For an owner-resume the two are the same value.
5. Instantiates `OrchestrationEngine`, hands the resulting `AsyncIterable<ExecutionEvent>` straight to [`sseResponse`](../api/sse.md), and returns the `text/event-stream` response.

Each frame is a discriminated `ExecutionEvent` — `workflow_started`, `step_started`, `step_completed`, `step_failed`, `approval_required`, `budget_warning`, `workflow_completed`, `workflow_failed`. See [`engine.md`](./engine.md#executionevent-sse-payloads) for the full union and [`../api/sse.md`](../api/sse.md) for the framing contract and error sanitization guarantee (raw executor errors never reach the wire).

The client's `AbortController.abort()` is forwarded to the engine via `request.signal`; aborting mid-stream leaves the `AiWorkflowExecution` row at its last checkpoint.

### Read execution detail

```bash
curl /api/v1/admin/orchestration/executions/<id>
```

No body. Returns the row plus a parsed `ExecutionTraceEntry[]`:

```json
{
  "success": true,
  "data": {
    "execution": {
      "id": "<cuid>",
      "workflowId": "<cuid>",
      "status": "running",
      "currentStep": "step2",
      "totalTokensUsed": 2400,
      "totalCostUsd": 0.012,
      "budgetLimitUsd": 0.5,
      "startedAt": "2026-04-11T12:00:00.000Z",
      "completedAt": null
    },
    "trace": [
      {
        "stepId": "step1",
        "stepType": "llm_call",
        "label": "Generate",
        "status": "completed",
        "output": "...",
        "tokensUsed": 1200,
        "costUsd": 0.006,
        "startedAt": "2026-04-11T12:00:00.000Z",
        "completedAt": "2026-04-11T12:00:01.200Z",
        "durationMs": 1200
      }
    ]
  }
}
```

Cross-user → **404**. Malformed CUID → **400 VALIDATION_ERROR**.

### Approve paused execution

```bash
curl -X POST /api/v1/admin/orchestration/executions/<id>/approve \
  -H 'Content-Type: application/json' \
  -d '{
    "approvalPayload": { "decision": "approved", "reviewer": "alice" },
    "notes": "LGTM"
  }'
```

Validated by `approveExecutionBodySchema` (`approvalPayload` optional object, `notes` optional string ≤ 5000 chars). The route:

1. Auth + rate limit + CUID + ownership check (cross-user → **404**).
2. Rejects with **400** if `execution.status !== 'paused_for_approval'`.
3. Flips the row's `status` from `paused_for_approval` → `pending`, persists `approvalPayload` onto the awaiting step's trace entry (marking it `status: 'completed'` with `approvalPayload` merged into its `output`).
4. Calls `resumeApprovedExecution(id)` (`lib/orchestration/scheduling/scheduler.ts`) in the background to drain the engine immediately, handed to `after()` so it outlives the response (t-846). `claimLease` inside `initRun` then transitions `pending → running` and the workflow continues from `currentStep`. Resume failures are caught and logged — they can't fail the approve response, since the approval itself is already committed.
5. Returns:

```json
{
  "success": true,
  "data": { "success": true, "resumeStepId": "<stepId>" }
}
```

The client does not need to reconnect — the engine drains in the background. Clients that want to watch progress can poll `GET /executions/:id` or `GET /executions/:id/status`, or stream events by passing `?resumeFromExecutionId=<id>` to `POST /workflows/:id/execute` if SSE is preferred.

### Cancel execution

```bash
curl -X POST /api/v1/admin/orchestration/executions/<id>/cancel
```

No request body. The route:

1. Auth + rate limit + CUID + ownership check (cross-user → **404**).
2. Rejects with **400** if `execution.status` is not `running` or `paused_for_approval`.
3. Sets `status: 'cancelled'`, `completedAt: now`, `errorMessage: 'Cancelled by user'`.

```json
{
  "success": true,
  "data": { "success": true, "executionId": "<id>" }
}
```

The engine polls execution status between steps and stops when it sees `cancelled`.

### Workflow definition history

```bash
curl /api/v1/admin/orchestration/workflows/<id>/definition-history
```

Returns `{ workflowId, slug, current, history }` where `history` is newest-first, each entry annotated with `versionIndex` (the raw oldest→newest DB array index). Malformed history JSON returns an empty array with a warning log.

### Revert workflow definition

```bash
curl -X POST /api/v1/admin/orchestration/workflows/<id>/definition-revert \
  -H 'Content-Type: application/json' \
  -d '{ "versionIndex": 0 }'
```

Validated by `workflowDefinitionRevertSchema`. Pushes the current definition onto history before overwriting with the target version. Returns the updated workflow. Rejects with **400** if `versionIndex >= history.length`.

## Chat (streaming)

One SSE endpoint that pipes `StreamingChatHandler` through the `lib/api/sse.ts` bridge. The first SSE route in the repo.

### Endpoint

```
POST /api/v1/admin/orchestration/chat/stream
Content-Type: application/json
```

Request body validated by `chatStreamRequestSchema`:

```json
{
  "message": "Explain the ReAct pattern",
  "agentSlug": "pattern-coach",
  "conversationId": "<cuid, optional>",
  "contextType": "pattern",
  "contextId": "1",
  "entityContext": { "optional": "record" }
}
```

- `message` — required, 1–50_000 chars, trimmed
- `agentSlug` — required, slug of an **active** `AiAgent`
- `conversationId` — optional. Omit to start a new conversation; supply to continue one. Mismatched `userId`/`agentId`/`isActive` → terminal `conversation_not_found` error event.
- `contextType` + `contextId` — optional locked-context pair. Only `pattern` is loaded today.
- `entityContext` — opaque, passed through to capability handlers

### Response

`200 OK` with headers:

```
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

The body is a sequence of SSE frames. Each frame:

```
event: <ChatEvent.type>
data: <full ChatEvent JSON>

```

### ChatEvent types

From `types/orchestration.ts:191-197`:

| Type                | Payload shape                   | When                                                                                      |
| ------------------- | ------------------------------- | ----------------------------------------------------------------------------------------- |
| `start`             | `{ conversationId, messageId }` | Once, after the user message is persisted                                                 |
| `content`           | `{ delta }`                     | Zero or more. Incremental assistant text — concatenate for the full message               |
| `status`            | `{ message }`                   | Before dispatching a tool call (e.g. `"Executing search_knowledge_base"`)                 |
| `capability_result` | `{ capabilitySlug, result }`    | After the capability dispatcher resolves a tool call. `result` may carry `success: false` |
| `done`              | `{ tokenUsage, costUsd }`       | Terminal. Final turn's usage and cost only — per-turn cost logs are persisted out-of-band |
| `error`             | `{ code, message }`             | Terminal alternative. Stable `code` values listed in [`chat.md`](./chat.md#error-codes)   |

Every turn yields exactly one terminal event (`done` or `error`) — consumers should loop until they see one and then close the reader.

### Error-frame sanitization (hard guarantee)

The chat route never forwards raw error strings to the client. **Two** layers enforce this:

1. **Domain layer** — `lib/orchestration/chat/streaming-handler.ts` catches any thrown exception in its outer try and yields `{ type: 'error', code: 'internal_error', message: 'An unexpected error occurred' }`. The detailed error is logged via `logger.error` server-side only. This catches Prisma internals, provider SDK error text, internal hostnames, and stack-trace fragments before they reach the iterator boundary.
2. **Transport layer** — `sseResponse` in `lib/api/sse.ts` has its own last-resort catch. If the iterator itself throws (a bug in the handler, not a domain error), it emits one sanitized terminal frame:

   ```
   event: error
   data: {"type":"error","code":"stream_error","message":"Stream terminated unexpectedly"}
   ```

   and closes. Again, the raw `err.message` is **never** forwarded.

See [`../api/sse.md`](../api/sse.md) for the full bridge contract.

### AbortSignal and client disconnect

`request.signal` is wired into both the chat handler and the SSE bridge. When the client disconnects:

1. Next.js aborts `request.signal`
2. `sseResponse`'s abort listener stops the keepalive timer and closes the stream controller
3. The chat handler's in-flight `provider.chatStream` call is aborted via the same signal
4. No further frames are emitted; no orphan DB writes happen beyond the fire-and-forget cost log that was already in flight

### Keepalive

Every 15 s (default) the bridge emits `: keepalive\n\n` — an SSE comment frame ignored by `EventSource` but enough to keep reverse proxies from timing out an idle stream during long tool calls.

### Example — `curl -N`

```bash
curl -N -X POST http://localhost:3000/api/v1/admin/orchestration/chat/stream \
  -H 'Content-Type: application/json' \
  -b cookies.txt \
  -d '{"message":"Explain the ReAct pattern","agentSlug":"pattern-coach","contextType":"pattern","contextId":"1"}'
```

`-N` disables curl's output buffering so frames print as they arrive.

### Example — browser JS client

```typescript
const res = await fetch('/api/v1/admin/orchestration/chat/stream', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message, agentSlug, conversationId }),
  signal: abortController.signal,
});

const reader = res.body!.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });

  // Split complete frames on the double-newline terminator
  const frames = buffer.split('\n\n');
  buffer = frames.pop() ?? '';
  for (const frame of frames) {
    const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
    if (!dataLine) continue;
    const event = JSON.parse(dataLine.slice(6));
    handleChatEvent(event); // your switch on event.type
  }
}
```

Prefer this over `EventSource` — `EventSource` doesn't support POST bodies, custom headers, or `AbortController`.

## Knowledge Base

Sixteen routes (8 top-level paths with nested sub-routes) wrapping `document-manager`, `search`, `seeder`, `embedder`, and `url-fetcher`. See [`knowledge.md`](./knowledge.md) for the underlying library API and document lifecycle.

### Search

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/search \
  -H 'Content-Type: application/json' \
  -d '{
    "query": "chain of thought reasoning",
    "filters": { "chunkType": "pattern_overview" },
    "limit": 10
  }'
```

POST (not GET) — the filter payload can contain arbitrary text and we don't want search queries in URL logs. Rate-limited via `adminLimiter`. Validated by `knowledgeSearchSchema` (existing). Returns `{ results: [...] }`.

### Pattern detail

```bash
curl /api/v1/admin/orchestration/knowledge/patterns/1
```

Path param validated by `getPatternParamSchema` (`number` coerced positive integer). Delegates to `getPatternDetail(number)`. Returns 404 `NotFoundError` when no chunks exist for that pattern number. Non-numeric path segments → 400.

### List / upload documents

```bash
# List
curl '/api/v1/admin/orchestration/knowledge/documents?page=1&limit=20&status=ready&q=react'
```

`GET` paginates via `listDocumentsQuerySchema`. Filters: `status` (`pending` / `processing` / `ready` / `failed` / `pending_review`), `scope` (`system` / `app`), `category`, `q` (substring match on name, case-insensitive). Each row includes `_count.chunks`.

```bash
# Upload — MULTIPART, not JSON
curl -X POST /api/v1/admin/orchestration/knowledge/documents \
  -F 'file=@react-patterns.md'
```

**Multipart upload contract (load-bearing):**

- **Field name:** `file` (form field)
- **Max size:** 50 MB (`MAX_UPLOAD_BYTES = 50 * 1024 * 1024` in the route)
- **Allowed extensions:** `.md`, `.markdown`, `.txt`, `.epub`, `.docx`, `.pdf` — see [`document-ingestion.md`](./document-ingestion.md) for parser details and the `.pdf` preview/confirm flow
- **MIME type:** advisory only. The extension check is the source of truth — browsers frequently omit `Content-Type` for `.md` files
- **Unknown file field / missing file / wrong type** → 400 `ValidationError`
- **Returns** 201 with `{ document: { id, title, status, ... } }`

Uploaded documents are parsed synchronously via `documentManager.uploadDocument`, which handles chunking and embedding in-process.

### Read / delete a document

```bash
curl /api/v1/admin/orchestration/knowledge/documents/<id>                 # GET — 404 if missing
curl -X DELETE /api/v1/admin/orchestration/knowledge/documents/<id>       # DELETE — cascades chunks
```

Knowledge documents are **not per-user scoped** — any admin can read or delete any document. `uploadedBy` is stored for audit only.

### Rechunk

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/documents/<id>/rechunk
```

Empty body. Re-runs the chunker + embedder on an existing document — use it after improving `chunker.ts` or fixing a classification bug. 404 if the document is missing; **409 `ConflictError`** if the document is currently `status === 'processing'` (guards against double-rechunk races).

### Seed

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/seed
```

Empty body. Resolves `path.join(process.cwd(), 'prisma/seeds/data/chunks/chunks.json')` and calls `seedChunks`, which writes the **caller's org's** copy of the "Agentic Design Patterns" document into that org's default knowledge base. **Idempotent** — if the org already holds the document (by its slug), or an earlier version of it, the seeder is a no-op. The install org normally has its copy already: the platform-agent reconcile writes it there, beside the install-only pattern advisor and quiz master. Returns `{ seeded: true }`.

### List patterns

```bash
curl /api/v1/admin/orchestration/knowledge/patterns
```

Returns a summary of every distinct pattern in the knowledge base with pattern number, name, description, complexity, and chunk count. Used by the pattern explorer card grid.

### Document chunks

```bash
curl /api/v1/admin/orchestration/knowledge/documents/<id>/chunks
```

Returns all chunks for a document in document order (by `position`, else numeric `-N` within each section; see `document-ingestion.md`). Each chunk includes `content`, `chunkType`, `patternNumber`, `patternName`, `section`, `category`, `keywords`, `estimatedTokens`. No pagination — documents are typically bounded to a few hundred chunks. 404 if document missing, 400 if malformed CUID.

### Confirm preview

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/documents/<id>/confirm \
  -H 'Content-Type: application/json' \
  -d '{ "documentId": "<id>", "correctedContent": "...", "category": "reports" }'
```

Confirms a `pending_review` document (PDF) and proceeds with chunking + embedding. Body validated by `confirmDocumentPreviewSchema`. `documentId` must match the URL param. `correctedContent` (optional, max 5 MB) replaces auto-extracted text. `category` (optional) overrides document category. Rate-limited.

### Retry failed

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/documents/<id>/retry
```

Empty body. Resets a `failed` document to `pending` (clearing `errorMessage`) and re-runs the chunker pipeline via `rechunkDocument`. **409** if the document is not in `failed` state. Rate-limited.

### Bulk upload

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/documents/bulk \
  -F 'files=@file1.md' -F 'files=@file2.txt' -F 'category=sales'
```

Multipart upload of up to **10 files per batch**. Same per-file validation as the single upload route (50 MB, extension whitelist). PDFs are skipped in bulk (status `skipped_pdf` in results) — use the single upload route for PDF preview flow. Returns per-file results array with `status` + `documentId` or `error`. Rate-limited.

### Fetch from URL

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/documents/fetch-url \
  -H 'Content-Type: application/json' \
  -d '{ "url": "https://example.com/guide.md", "category": "reference" }'
```

Fetches a document from a remote URL with **SSRF protection** and 50 MB size limit. `url` is validated (absolute HTTP(S), max 2000 chars). Extension inferred from response. Text files go through `uploadDocument`; binary formats through `uploadDocumentFromBuffer`. PDFs and other preview-requiring formats return **422 `PREVIEW_REQUIRED`** — download the file and use the multipart upload with preview flow instead. Returns 201 with the created document on success. Rate-limited. Audit-logged with `sourceUrl` in metadata.

### Embed (backfill)

```bash
curl -X POST /api/v1/admin/orchestration/knowledge/embed
```

Empty body. Finds every chunk where `embedding IS NULL` and embeds in batches via `embedChunks()`. **Idempotent** — only processes chunks that still need embeddings. A completed run is a cheap no-op. Rate-limited.

### Embedding status

```bash
curl /api/v1/admin/orchestration/knowledge/embedding-status
```

Returns `{ total, embedded, pending, hasActiveProvider, providerState, providerIsLocal }`. `hasActiveProvider` is `true` when the embedding resolver actually resolves a provider (`resolveEmbeddingAvailability()`); `providerState` carries the reason when it does not; `providerIsLocal` is whether that provider is marked local, `null` when none resolves; `providerSetupMessage` is the step left to take when embedding is set up but cannot run yet (a local provider whose model is not picked, or a picked model that cannot be used), `null` otherwise (t-1011). A bare `OPENAI_API_KEY` with no provider row no longer counts (t-740). Rate-limited.

### Graph

```bash
curl '/api/v1/admin/orchestration/knowledge/graph?view=structure&scope=app'
```

Builds a hierarchical node/link graph: central KB node → document nodes → chunk nodes (if total < 500 chunks). Query params: `scope` (`system` | `app`, optional), `view` (`structure` | `embedded`, default `structure`). The `embedded` view filters to chunks with non-NULL embeddings. Returns `{ nodes, links, categories, stats }`. Rate-limited.

## Conversations

Four routes over `AiConversation` / `AiMessage`. **Every endpoint gates on `adminCanViewConversation`** — the caller's own, actively shared with them, or system-owned (an inbound thread nobody owns) where the authorization policy permits an unattributed read. Only that last arm asks the policy; owning a thread and holding an active share are facts about one caller and one row.

### Ownership model (read this)

> **Loud warning:** Admins using these endpoints see only **their own** conversations. There is no cross-user admin audit view in this session — that would be a separate endpoint with its own auth model and audit logging (deliberately out of scope).
>
> **Cross-user access returns 404, not 403.** We do not confirm the existence of resources owned by another user. Every mutating route does the ownership check via `findFirst({ where: { id, userId: session.user.id } })` — a null result becomes `NotFoundError`. Don't "helpfully" switch this to 403: the information leak is the whole point 404 is avoiding.
>
> Conversation routes reach their owner clause through `lib/orchestration/access/conversation-access.ts` — `adminCanViewConversation` for a single row, `conversationVisibilityWhere` for a set — so the literal `userId: session.user.id` no longer appears in the list route at all. **A derived check now enforces the import, and only the import**: the always-run test `tests/unit/scripts/ci/ownerless-surfaces.test.ts` parses every source file (via `scripts/ci/ownerless-surfaces.ts`) for a read of `AiConversation`, `AiMessage` or `AiWorkflowExecution` and its always-run test fails unless the file imports the helper for that model or is declared as an exception with a reason (t-692, from #775). It cannot see whether the helper was applied to _every_ query in the file — the coupling itself is what keeps the two faces from disagreeing: both read the same policy answer.

### List conversations

```bash
curl '/api/v1/admin/orchestration/conversations?page=1&limit=20&agentId=<cuid>&isActive=true&q=support'
```

Validated by `listConversationsQuerySchema`. Filters: `agentId` (CUID), `isActive` (coerced bool), `q` (case-insensitive `contains` on `title`). Response includes `_count.messages`. Scoped by `conversationVisibilityWhere(session)`: the caller's own rows, actively-shared ones, and ownerless inbound threads where the authorization policy permits an unattributed read. The owner arm is non-negotiable — it is emitted unconditionally, so no combination of policy answers can widen the clause to every row.

### Read messages

```bash
curl /api/v1/admin/orchestration/conversations/<id>/messages
```

First runs the ownership check (`findFirst` with `userId`), then `aiMessage.findMany` ordered by `createdAt asc`. Cross-user id → 404. Malformed id → 400. No rate limit (GET).

### Delete one conversation

```bash
curl -X DELETE /api/v1/admin/orchestration/conversations/<id>
```

Rate-limited. Ownership check as above, then `prisma.aiConversation.delete({ where: { id } })`. `AiMessage` cascades via the existing FK relation. Returns `{ deleted: true }`.

### Clear conversations (bulk)

```bash
curl -X POST /api/v1/admin/orchestration/conversations/clear \
  -H 'Content-Type: application/json' \
  -d '{ "olderThan": "2025-01-01T00:00:00Z" }'
```

**This is the single most dangerous endpoint in the orchestration admin surface.** Validated by `clearConversationsBodySchema`, which uses a Zod `.refine()` to **require at least one of `olderThan` or `agentId`**:

- **Empty body → 400.** This is deliberate. An empty-body "delete everything" call is a common tooling mistake; the schema makes it impossible.
- `{ olderThan }` — conversations with `createdAt < olderThan`
- `{ agentId }` — conversations bound to that agent
- Both — AND-combined

**Scope** (optional, opt-in):

- default → `userId = session.user.id` (caller's own conversations)
- `{ userId: "<cuid>" }` → that specific user's conversations
- `{ allUsers: true }` → across all users — still narrowed by the `olderThan` / `agentId` filters — plus the threads nobody owns (inbound, `userId = null`) where the authorization policy permits this caller an unattributed read of conversations; a caller it refuses gets `userId: { not: null }` added, the same rule `DELETE /conversations/:id` applies (t-691). A default install reaches them.

`userId` and `allUsers` are mutually exclusive. `allUsers: true` alone (no narrowing filter) is rejected by the same `.refine()` safety rail. Cross-user deletions (`userId` or `allUsers`) append an `AiAdminAuditLog` entry (`conversation.bulk_clear`). Returns `{ deletedCount }`. `AiMessage` rows cascade.

## Costs

Admin-global observability over `AiCostLog`. Unlike every other user-scoped endpoint in this document, **cost endpoints are not scoped to the caller** — `AiCostLog` has no `userId` relation; it's a system-wide ledger. Every admin sees the same totals. This mirrors the knowledge base design.

Validation schemas for the cost surface live in `lib/validations/orchestration.ts` (`costBreakdownQuerySchema`). Aggregation logic lives in `lib/orchestration/llm/cost-reports.ts` — a platform-agnostic query module sitting alongside the existing `cost-tracker.ts`. No new Prisma migration was introduced; `AiCostLog` and `AiAgent.monthlyBudgetUsd` already existed from Phase 2a.

### Cost breakdown

```bash
curl '/api/v1/admin/orchestration/costs?dateFrom=2026-03-01&dateTo=2026-04-01&groupBy=day'
curl '/api/v1/admin/orchestration/costs?dateFrom=2026-03-01&dateTo=2026-04-01&groupBy=agent'
curl '/api/v1/admin/orchestration/costs?dateFrom=2026-03-01&dateTo=2026-04-01&groupBy=model&agentId=<cuid>'
```

Query params (validated by `costBreakdownQuerySchema`):

| Field      | Type                    | Notes                                        |
| ---------- | ----------------------- | -------------------------------------------- |
| `agentId`  | CUID (optional)         | Restrict the aggregation to a single agent   |
| `dateFrom` | ISO date                | Inclusive, interpreted at UTC midnight       |
| `dateTo`   | ISO date                | Inclusive, interpreted for the whole UTC day |
| `groupBy`  | `day \| agent \| model` | Required                                     |

**Hard guards:**

- `dateTo` must be on or after `dateFrom` (schema refine).
- Date span must be ≤ **366 days** (schema refine). Wider windows would unbounded-scan `AiCostLog` — the limit exists to keep the query bounded, not to match a calendar.
- `groupBy=day` runs a Postgres-native `date_trunc('day', "createdAt")` via `$queryRawUnsafe`. `agent` and `model` use `prisma.aiCostLog.groupBy`; `agent` does a single follow-up `aiAgent.findMany({ where: { id: { in: [...] } } })` to resolve names (no N+1).
- Agents that have been deleted still show up under a `(deleted)` key when rows point at `agentId: null`.

Response envelope:

```json
{
  "success": true,
  "data": {
    "groupBy": "day",
    "rows": [
      {
        "key": "2026-03-01",
        "totalCostUsd": 1.5,
        "inputTokens": 1000,
        "outputTokens": 500,
        "count": 3
      }
    ],
    "totals": { "totalCostUsd": 1.5, "inputTokens": 1000, "outputTokens": 500, "count": 3 }
  }
}
```

Rows from `groupBy=agent` / `groupBy=model` also carry a `label` (agent name / model id) and are sorted by `totalCostUsd` descending. Rows from `groupBy=day` are sorted ascending.

### Cost summary

```bash
curl /api/v1/admin/orchestration/costs/summary
```

No query params. Dashboard-friendly aggregation computed by `getCostSummary()` with all sub-queries running in parallel:

- `totals.today` — rolling UTC day (`[todayStart, tomorrowStart)`)
- `totals.week` — rolling 7 UTC days ending at next UTC midnight
- `totals.month` — current UTC calendar month, matching `checkBudget`'s convention
- `byAgent` — month-to-date spend per agent, sorted by spend desc, with `utilisation = monthSpend / monthlyBudgetUsd`. Agents without a budget return `utilisation: null`. Agents that were deleted (no row in `aiAgent`) drop out entirely.
- `byModel` — month-to-date spend per model id, sorted desc
- `trend` — 30 UTC days of daily totals in ascending order. Days with no spend are omitted.

### Budget alerts

```bash
curl /api/v1/admin/orchestration/costs/alerts
```

Returns every agent with a `monthlyBudgetUsd` where `spent / budget >= 0.8`, classified by severity:

| Utilisation | Severity   |
| ----------- | ---------- |
| `< 0.8`     | _omitted_  |
| `0.8..<1.0` | `warning`  |
| `>= 1.0`    | `critical` |

Agents without a budget, and agents with `monthlyBudgetUsd <= 0`, are filtered out unconditionally. Sorted by utilisation desc.

```json
{
  "success": true,
  "data": {
    "alerts": [
      {
        "agentId": "cmj...",
        "name": "Support Bot",
        "slug": "support-bot",
        "monthlyBudgetUsd": 100,
        "spent": 92.34,
        "utilisation": 0.9234,
        "severity": "warning"
      }
    ]
  }
}
```

### Agent budget status

```bash
curl /api/v1/admin/orchestration/agents/<id>/budget
```

Read-only convenience over `checkBudget()` from `lib/orchestration/llm/cost-tracker.ts`. Returns the existing `BudgetStatus` shape:

```json
{
  "success": true,
  "data": {
    "withinBudget": true,
    "spent": 42.17,
    "limit": 100,
    "remaining": 57.83
  }
}
```

Agents with no `monthlyBudgetUsd` return `{ withinBudget: true, spent, limit: null, remaining: null }`. Malformed `id` → 400. Missing agent → 404 (the handler catches the `Error('Agent ... not found')` thrown by `checkBudget` and rethrows as `NotFoundError`).

**This endpoint is read-only by design.** Budget mutations go through `PATCH /api/v1/admin/orchestration/agents/:id` via `updateAgentSchema.monthlyBudgetUsd`. A second mutation path would fork the audit trail, so there is deliberately no `PATCH /agents/:id/budget`.

## Evaluations

Evaluation sessions drive the "review an agent's performance" flow. Each session owns an ordered list of `AiEvaluationLog` rows (user inputs, AI responses, capability calls, results, errors) and transitions through `draft → in_progress → completed` or `draft → in_progress → archived`. The `/complete` endpoint is the only path that can set `status='completed'` — by design, `PATCH` cannot.

**Ownership:** every evaluation endpoint is scoped to `session.user.id`. Cross-user access returns **404, not 403** — matching the conversations convention. Do not "fix" this.

The handler layer lives in `lib/orchestration/evaluations/` — platform-agnostic, no `next/*` imports. Validation schemas live in `lib/validations/orchestration.ts` (`createEvaluationSchema`, `updateEvaluationSchema`, `listEvaluationsQuerySchema`, `evaluationLogsQuerySchema`, `completeEvaluationBodySchema`, `rescoreEvaluationBodySchema`).

`/complete` and `/rescore` both run a named-metric scoring pass alongside the AI summary — see [`evaluation-metrics.md`](./evaluation-metrics.md) for the rubric (faithfulness, groundedness, relevance), the persistence shape, and the judge-model env vars.

### List evaluations

```
GET /api/v1/admin/orchestration/evaluations?page=1&limit=20&agentId=<cuid>&status=in_progress&q=foo
```

Filters (`listEvaluationsQuerySchema`): `agentId`, `status` (`draft | in_progress | completed | archived`), and `q` (case-insensitive `title` contains). Every `where` clause hardcodes `userId: session.user.id`. Response includes `agent` (id/name/slug) and `_count.logs`.

### Create evaluation

```bash
curl -X POST /api/v1/admin/orchestration/evaluations \
  -H 'Content-Type: application/json' \
  -d '{
    "agentId": "<cuid>",
    "title": "Support bot tone review",
    "description": "Sample of Q1 support conversations",
    "metadata": { "sampleSize": 50 }
  }'
```

Validated by `createEvaluationSchema`. The route checks the agent exists (any admin can create a session against any agent — agents are shared) and creates the session in `status='draft'` with `userId = session.user.id`. Returns `201` with the created row.

### Read / update one evaluation

```bash
curl /api/v1/admin/orchestration/evaluations/<id>
curl -X PATCH /api/v1/admin/orchestration/evaluations/<id> \
  -d '{ "status": "in_progress", "startedAt": "2026-04-25T10:00:00.000Z", "description": "Expanded to 100 conversations" }'
```

Both methods run an ownership check via `findFirst({ where: { id, userId: session.user.id } })` and throw `NotFoundError` on miss. PATCH is rate-limited.

**PATCH deliberately cannot set `status='completed'`.** `updateEvaluationSchema.status` is an enum excluding `'completed'` — Zod rejects the value at the boundary. Completion must go through `/complete` so the AI analysis and the status flip happen atomically. The schema also uses a `.refine()` to reject empty update bodies. PATCH also accepts an optional `startedAt` (ISO 8601 datetime) to record when the evaluation session began.

### Read evaluation logs

```
GET /api/v1/admin/orchestration/evaluations/<id>/logs?limit=100&before=<sequenceNumber>
```

Cursor pagination — `limit` defaults to 100, hard-capped at 500. `before` is a positive integer `sequenceNumber`; rows are returned where `sequenceNumber < before`, ordered by `sequenceNumber` ascending. The cursor and the order are on the same key, so backward paging is exact (an earlier CUID-cursor implementation was replaced because CUID lexicographic order diverges from numeric sequence order). Ownership is checked on the parent session; cross-user → 404.

### Complete evaluation

```bash
curl -X POST /api/v1/admin/orchestration/evaluations/<id>/complete
```

**Synchronous POST**, not SSE. Runs in `completeEvaluationSession()` (`lib/orchestration/evaluations/complete-session.ts`):

1. Load the session `{ id, userId }` (include `agent`, `logs`) — missing → `NotFoundError`.
2. Reject if `status === 'completed'` or `status === 'archived'` → `ConflictError`.
3. Reject if `logs.length === 0` → `ValidationError('evaluation_has_no_logs')`.
4. Fetch up to **50** logs (`MAX_LOGS_IN_PROMPT`), ordered by `sequenceNumber` ascending. The cap bounds the analysis prompt; longer sessions are summarised from the first 50 events.
5. Resolve the provider via `getProvider(session.agent.provider)`. If the agent has been deleted (`session.agentId === null`), fall back to `process.env.EVALUATION_DEFAULT_PROVIDER ?? 'anthropic'` with `EVALUATION_DEFAULT_MODEL ?? 'claude-sonnet-4-6'`.
6. Issue a single non-streaming `provider.chat()` call capped at `temperature: 0.2`, `maxTokens: 1500`, and a `10_000 ms` `AbortSignal.timeout`.
7. Parse the response as `{ summary: string, improvementSuggestions: string[] }`. Code fences (` ```json `) are stripped. On malformed JSON, retry once with a stricter "respond only with JSON" prompt; on a second failure, throw a sanitized `Error('Failed to generate evaluation analysis')` — **the raw LLM output is never forwarded**.
8. Fire-and-forget `logCost({ operation: CostOperation.EVALUATION, metadata: { phase: 'summary' } })`. A Prisma failure here is logged but does not abort completion.
9. Score every `ai_response` log against the three named metrics via the judge model (`EVALUATION_JUDGE_MODEL`). Per-log scores persist on `AiEvaluationLog.{faithfulnessScore,groundednessScore,relevanceScore,judgeReasoning}`. Aggregate averages persist on `AiEvaluationSession.metricSummary`. Per-log judge errors are swallowed at warn level — `metricSummary.scoredLogCount` reflects the successful subset. Wholesale scoring failure leaves the session `completed` with `metricSummary: null`. Scoring spend is logged separately as `metadata: { phase: 'scoring', logsScored: N }`.
10. Update the session: `status='completed'`, `summary`, `improvementSuggestions`, `metricSummary`, `completedAt = new Date()`.

Response:

```json
{
  "success": true,
  "data": {
    "session": {
      "sessionId": "cmj...",
      "status": "completed",
      "summary": "...",
      "improvementSuggestions": ["...", "..."],
      "tokenUsage": { "input": 120, "output": 55 },
      "costUsd": 0,
      "metricSummary": {
        "avgFaithfulness": 0.92,
        "avgGroundedness": 0.85,
        "avgRelevance": 0.95,
        "scoredLogCount": 4,
        "judgeProvider": "anthropic",
        "judgeModel": "claude-sonnet-4-6",
        "scoredAt": "2026-05-03T16:00:00.000Z",
        "totalScoringCostUsd": 0.012
      }
    }
  }
}
```

`metricSummary` is `null` when scoring failed wholesale or the session had no `ai_response` logs. See [`evaluation-metrics.md`](./evaluation-metrics.md) for the per-metric rubric and the noisy-scores caveat below ~20 messages.

Error mapping:

| Thrown            | HTTP | When                                              |
| ----------------- | ---- | ------------------------------------------------- |
| `NotFoundError`   | 404  | Session missing or cross-user                     |
| `ConflictError`   | 409  | Session already `completed`                       |
| `ValidationError` | 400  | Session has no logs                               |
| Any other `Error` | 500  | Sanitized message — raw LLM/provider text dropped |

The route is rate-limited (`adminLimiter`) because completion is both a mutation and an LLM call — the most expensive endpoint in the evaluation surface.

### Re-score evaluation

```bash
curl -X POST /api/v1/admin/orchestration/evaluations/<id>/rescore
```

Re-runs the named-metric scorer over an already-completed session. Useful after a knowledge-base update, prompt tweak, or judge-model swap.

- Gated on `status === 'completed'` — non-completed sessions throw `ConflictError` (`409`).
- Per-log scores overwrite in place; `metricSummary.scoredAt` advances; `totalScoringCostUsd` accumulates across runs (this run's spend is added to whatever the previous summary held).
- Same per-log error swallowing as `/complete` — one bad turn doesn't void the pass.
- Synchronous POST. Response body shape: `{ session: { sessionId, metricSummary } }` — no summary regeneration.
- Rate-limited (`adminLimiter`).

Error mapping mirrors `/complete` (NotFoundError → 404, ConflictError → 409 when not yet completed, ValidationError → 400 when logs are empty).

### Per-agent evaluation trend

```
GET /api/v1/admin/orchestration/agents/<id>/evaluation-trend
```

Returns one trend point per completed evaluation session for the agent, scoped to the caller's user, sorted by `completedAt` ascending. Powers the per-agent quality chart on `/admin/orchestration/agents/[id]`.

```json
{
  "success": true,
  "data": {
    "points": [
      {
        "sessionId": "cmj...",
        "title": "Q1 sample",
        "completedAt": "2026-04-15T10:00:00.000Z",
        "avgFaithfulness": 0.92,
        "avgGroundedness": 0.85,
        "avgRelevance": 0.95,
        "scoredLogCount": 5
      }
    ]
  }
}
```

Sessions whose `metricSummary` is `null` (e.g. scoring failed wholesale) are excluded.

## Smoke testing

The full admin HTTP surface has an end-to-end smoke script at `scripts/smoke/orchestration.ts`. It spins up an **in-process mock** OpenAI-compatible server (`/v1/chat/completions` JSON + SSE, `/v1/embeddings`, `/v1/models`), signs up a throwaway admin via better-auth, and drives ~32 assertions across:

- Providers CRUD + `/:id/test` connection
- Agents CRUD
- Capabilities CRUD + `/agents/:id/capabilities` pivot attach
- Workflows CRUD + `/validate` + `/execute` 501 stub
- `POST /chat/stream` — asserts `start` + terminal `done`/`error` frames
- Knowledge upload (mock `.md`) + chunk + embed + `POST /search`
- Evaluations create + log-seed + `/complete` (hits the mock LLM for the summary)
- Conversations list + `/clear` ownership scoping (empty body rejected, filter required)
- Costs breakdown / summary / alerts + `/agents/:id/budget`
- Direct Prisma re-query of `AiCostLog` to prove fire-and-forget cost writes persisted

All rows are scoped by a `smoke-test-orch-*` prefix and cleaned up at the end; the throwaway admin's `User` / `Session` / `Account` rows are also deleted. Run with:

```bash
npm run dev &            # dev server must be running
npm run smoke:orchestration
```

Successive runs inside the 60-second `adminLimiter` window may hit 429s — wait out the window or let the next run pre-flight poll. See [`scripts/smoke/README.md`](../../scripts/smoke/README.md) for the safety rules every smoke script must follow.

## Anti-patterns

- **Don't** call `capabilityDispatcher.dispatch()` from admin routes — the dispatcher is for the runtime chat loop, not CRUD. Only `clearCache()` belongs in this layer.
- **Don't** hand-roll auth checks — use `withAdminAuth` so rate limiting, request context, and error handling are consistent.
- **Don't** hard-delete agents or capabilities. Soft delete (`isActive = false`) preserves the audit trail the schema was designed for.
- **Don't** skip the `systemInstructionsHistory` push when updating `systemInstructions`. It's the only audit trail for prompt changes; the revert endpoint depends on it.
- **Don't** cast Prisma `Json` columns with `as` — parse via the relevant Zod schema and warn-and-skip on failure. See `systemInstructionsHistorySchema` usage in `agents/[id]/route.ts` and the history/revert routes for the pattern.
- **Don't** import from `next/*` inside `lib/orchestration/**`. Routes own the HTTP wrapping.
- **Don't** return or log `process.env[apiKeyEnvVar]` from any provider route. Only `apiKeyPresent: boolean` leaves the server. `provider-manager.ts` is the only module that reads the value, and it never emits it.
- **Don't** forward raw SDK / fetch error messages from `/providers/:id/test` or `/providers/:id/models`. They'd act as a blind-SSRF exfiltration oracle for the configured `baseUrl`. Return the generic `connection_failed` / `PROVIDER_UNAVAILABLE` responses those routes already use; log the real error server-side only.
- **Don't** skip `checkSafeProviderUrl` when adding new `baseUrl`-accepting fields or new provider types. The validator runs at both the schema and build-time layers for a reason — bypassing either lets admin input reach an outbound fetch unchecked.
- **Don't** flip the `501` stubs to `200` with mock data to unblock UI work. Phase 4 UI should build against real 501s until Session 5.2 lands — that's what locks the contract in place.
- **Don't** forward `err.message` from the chat stream route. The streaming-handler catch-all sanitizes to a generic message; the SSE bridge sanitizes again as defense-in-depth. If you need a richer error taxonomy, yield a typed `{ type: 'error', code, message }` from the source iterable — those pass through verbatim because they're not thrown.
- **Don't** return 403 on cross-user conversation access. It confirms the resource exists but belongs to someone else — information leak. Every ownership check must funnel through `NotFoundError` (404).
- **Don't** relax the `.refine()` on `clearConversationsBodySchema` to "make empty body convenient." An empty-body bulk delete is the exact accident the refine prevents.
- **Don't** add `application/json` document upload support without also adding a parallel security review. The multipart + extension-whitelist combo is the entire defence against uploading executable content disguised as markdown; a JSON `{ content, fileName }` endpoint would need its own content-type guards.
- **Don't** trust `file.type` (the MIME header) as a security boundary on upload. Browsers frequently omit it for `.md` files — the extension whitelist is the source of truth.

## Related

## Orchestration settings (singleton)

`AiOrchestrationSettings` is a single row (`slug: 'global'`) storing task-type model defaults, an optional cross-agent monthly budget cap, optional hybrid-search weight overrides, and the timestamp of the last knowledge-base seed. Lazily upserted on first read — the seeder deliberately does not touch most fields, so admin edits survive re-seeds (only `lastSeededAt` is updated by the seeder).

### GET /settings

```http
GET /api/v1/admin/orchestration/settings
```

Returns the hydrated singleton. Missing task keys are filled in from `computeDefaultModelMap()` so the response always has a complete `defaultModels` map even on first read. They are suggestions for display: `defaultModelsStored` holds only what was saved, which is all the runtime uses, and no suggestion is ever written to the row (t-1283).

```json
{
  "success": true,
  "data": {
    "id": "cmjbv4i3x00003wsloputgwu1",
    "slug": "global",
    "defaultModels": {
      "routing": "claude-haiku-4-5",
      "chat": "claude-sonnet-4-6",
      "reasoning": "claude-opus-4-6",
      "embeddings": "claude-haiku-4-5"
    },
    "globalMonthlyBudgetUsd": null,
    "searchConfig": null,
    "lastSeededAt": "2026-04-15T12:00:00.000Z",
    "defaultApprovalTimeoutMs": null,
    "approvalDefaultAction": "deny",
    "inputGuardMode": "log_only",
    "createdAt": "2026-04-11T00:00:00.000Z",
    "updatedAt": "2026-04-11T00:00:00.000Z"
  }
}
```

### PATCH /settings

```http
PATCH /api/v1/admin/orchestration/settings
Content-Type: application/json

{ "defaultModels": { "routing": "claude-haiku-4-5" }, "globalMonthlyBudgetUsd": 500 }
```

Rate-limited by `adminLimiter`. Validated by `updateOrchestrationSettingsSchema`:

- `defaultModels` is a `z.partialRecord(z.enum(TASK_TYPES), z.string().min(1).max(200))` — any subset of `routing | chat | reasoning | embeddings` keys may be sent; omitted slots keep their previously-stored value, and one never saved stays unset (the route merges the patch into what is stored, nothing else). Empty strings are still rejected.
- Each value is a model pin (§136 t-1068): `provider::model`, or a bare model id, which resolves to the provider the model registry gives it ([`llm-providers.md` § A pin names its provider](./llm-providers.md#a-pin-names-its-provider-136-t-1068)). A chat/routing/reasoning pin's model id must resolve via `getModel()` in the in-memory chat-model registry (`validateTaskDefaults()`), and a pin naming its provider must name an active model-matrix row of that provider (or the registry's entry for the id must be that provider's), checked in the route handler; 400 `VALIDATION_ERROR` with `details: { task, value }` otherwise. The embeddings slot takes a bare id only (its provider is the fallback chain's, or the active embedding model's), and while an embedding model is picked it is refused with 409 `EMBEDDING_MODEL_PICKED` unless it names that model or repeats the stored value (t-1282: it would change nothing); the embeddings slot is checked as a non-empty string in the Zod schema because embedding ids live in a separate DB-backed registry that can't be queried synchronously from a Zod refinement, then re-validated in the route handler against `getEmbeddingModels()` (defence-in-depth — rejects bogus ids before they reach the DB)
- `globalMonthlyBudgetUsd` must be `null`, `0`, or a positive number ≤ 1,000,000
- `searchConfig` — optional object `{ keywordBoostWeight: number, vectorWeight: number }` or `null` to reset to defaults. `keywordBoostWeight` must be between -0.2 and 0 (non-positive, reduces cosine distance for keyword matches). `vectorWeight` must be between 0.1 and 2.0 (multiplier on vector similarity score).
- `lastSeededAt` — read-only, set automatically by the knowledge seeder; not accepted in PATCH
- `escalationConfig` — a versioned save (§122 t-899): send the `escalationVersion` that `GET /settings` returned as `If-Match`. Without it the PATCH is refused with `428`; when the list changed since that read (another admin, or an erasure) it is refused with `412 STALE_RECORD` and nothing is written. A PATCH that leaves `escalationConfig` out needs no `If-Match`. See [Saves of a record that moved on](../privacy/data-erasure.md#saves-of-a-record-that-moved-on-version-t-899)
- `defaultApprovalTimeoutMs` — optional `number | null`, positive int ≤ 3,600,000. Global fallback timeout for capability approval gates. When a capability has no `approvalTimeoutMs`, this value is used.
- `approvalDefaultAction` — `'deny' | 'allow' | null`. What happens when an approval gate times out. Default: `'deny'`.
- `inputGuardMode` — `'log_only' | 'warn_and_continue' | 'block'`. Controls the input guard behavior when prompt injection is detected. `log_only` silently logs (default), `warn_and_continue` yields a warning event to the client, `block` returns an error and stops processing.
- At least one field must be present (empty PATCH rejected)

On success the handler calls `invalidateSettingsCache()` in `model-registry.ts` so the next chat turn picks up the new defaults immediately (otherwise the 30s TTL cache would delay the change).

### Enforcement

- `getDefaultModelForTask(task)` in `lib/orchestration/llm/model-registry.ts` resolves `task → model` through this row. Used by any orchestration code that needs "the default model for X" rather than an agent-specific override.
- `checkBudget()` in `lib/orchestration/llm/cost-tracker.ts` consults `globalMonthlyBudgetUsd` in addition to the per-agent cap. When the month-to-date cross-agent total meets or exceeds the cap it returns `{ withinBudget: false, globalCapExceeded: true }`, which the streaming chat handler translates into a `BUDGET_EXCEEDED_GLOBAL` error frame.

Failures in the global-cap lookup are swallowed and the code falls back to the per-agent path so a flaky Prisma read can't lock up chat globally.

## ETag Support

Three frequently polled GET endpoints return weak ETags and support conditional requests via `If-None-Match`:

| Endpoint                             | Purpose                 |
| ------------------------------------ | ----------------------- |
| `GET /costs/summary`                 | Cost dashboard totals   |
| `GET /observability/dashboard-stats` | Observability dashboard |
| `GET /settings`                      | Orchestration settings  |

```bash
# First request — get the ETag
curl -i /api/v1/admin/orchestration/costs/summary
# → ETag: W/"abc123..."

# Subsequent poll — send it back
curl -H 'If-None-Match: W/"abc123..."' /api/v1/admin/orchestration/costs/summary
# → 304 Not Modified (no body)
```

Implementation: `computeETag()` and `checkConditional()` from `lib/api/etag.ts`. SHA-256 of the JSON response body, truncated to 27 base64url chars.

- [`overview.md`](./overview.md) — Orchestration module layout and architecture decisions
- [`workflows.md`](./workflows.md) — DAG validator, step shapes, error codes, Phase 5.2 roadmap
- [`llm-providers.md`](./llm-providers.md) — Provider abstraction, cost tracking, model registry
- [`capabilities.md`](./capabilities.md) — Dispatcher internals, built-in capabilities, rate limiting
- [`chat.md`](./chat.md) — Streaming chat handler and tool loop
- [`knowledge.md`](./knowledge.md) — Knowledge base library API and document lifecycle
- [`../api/sse.md`](../api/sse.md) — `sseResponse` bridge helper contract
- [`../api/admin-endpoints.md`](../api/admin-endpoints.md) — Other admin API endpoints
- `lib/validations/orchestration.ts` — All Zod schemas referenced above
- `prisma/schema/` — `AiAgent`, `AiCapability`, `AiAgentCapability`, `AiConversation`, `AiMessage`, `AiKnowledgeDocument`, `AiKnowledgeChunk` models
