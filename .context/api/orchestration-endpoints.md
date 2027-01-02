# Agent Orchestration API Endpoints

Consumer-focused HTTP reference for every admin orchestration endpoint, consolidated across Phase 3 sessions 3.1 – 3.4. For architecture and design rationale see the per-domain docs under `.context/orchestration/`.

**Base path:** `/api/v1/admin/orchestration`
**Authentication:** Every route goes through `withAdminAuth` (`lib/auth/guards.ts`). A platform admin (the `ADMIN` role) reaches all of them. At `multi`, an org OWNER/ADMIN also reaches the routes behind the customer's sections, which are the ones listed in `ORG_TIER_ADMIN_ROUTES` (`lib/auth/admin-tier.ts`), and only in their own org; see [Authorization → Admin tiers](../auth/authorization.md#admin-tiers). Anyone else gets 403, and unauthenticated callers get 401.
**Rate limiting:** Every mutating handler (`POST`, `PATCH`, `DELETE`) is gated by `adminLimiter` (30 req/min per IP, see `lib/security/rate-limit.ts`). Most `GET` routes are unlimited; some sub-resource GETs (capabilities list, capabilities usage, embed-tokens list, invite-tokens list, compare) are also rate-limited.
**Response envelope:**

```jsonc
// Success
{ "success": true, "data": <payload>, "meta": { /* optional pagination */ } }

// Error
{ "success": false, "error": { "code": "ERROR_CODE", "message": "...", "details": { /* optional */ } } }
```

Validation schemas for every request body / query live in `lib/validations/orchestration.ts`. Typed errors (`NotFoundError`, `ValidationError`, `ConflictError`) funnel through `handleAPIError`.

## Quick reference

| Endpoint                                  | Methods            | Purpose                                                                                                                                                                                                                    | Session |
| ----------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `/agents`                                 | GET, POST          | List / create agents                                                                                                                                                                                                       | 3.1     |
| `/agents/:id`                             | GET, PATCH, DELETE | Read / update / soft-delete                                                                                                                                                                                                | 3.1     |
| `/agents/:id/capabilities`                | GET, POST          | List attached / attach capability                                                                                                                                                                                          | 3.1     |
| `/agents/:id/capabilities/:capId`         | PATCH, DELETE      | Update / detach pivot row                                                                                                                                                                                                  | 3.1     |
| `/agents/:id/instructions-history`        | GET                | Read `systemInstructions` audit trail                                                                                                                                                                                      | 3.1     |
| `/agents/:id/instructions-revert`         | POST               | Revert to a previous `systemInstructions`                                                                                                                                                                                  | 3.1     |
| `/agents/:id/clone`                       | POST               | Deep-clone agent with capability bindings                                                                                                                                                                                  | 5.1     |
| `/agents/:id/capabilities/usage`          | GET                | Capability rate limit usage per slug (last 60s)                                                                                                                                                                            | 5.1     |
| `/agents/bulk`                            | POST               | Bulk activate/deactivate/delete agents                                                                                                                                                                                     | 5.1     |
| `/agents/compare`                         | GET                | Compare two agents side-by-side                                                                                                                                                                                            | 5.1     |
| `/agents/export`                          | POST               | Export selected agents as a bundle                                                                                                                                                                                         | 3.1     |
| `/agents/import`                          | POST               | Import an agent bundle                                                                                                                                                                                                     | 3.1     |
| `/agent-profiles`                         | GET, POST          | List / create reusable persona / brand voice / guardrails profiles                                                                                                                                                         | —       |
| `/agent-profiles/:id`                     | GET, PATCH, DELETE | Read / update / hard-delete (FK SET NULL detaches agents)                                                                                                                                                                  | —       |
| `/capabilities`                           | GET, POST          | List / create capabilities                                                                                                                                                                                                 | 3.1     |
| `/capabilities/:id`                       | GET, PATCH, DELETE | Read / update / soft-delete                                                                                                                                                                                                | 3.1     |
| `/capabilities/:id/stats`                 | GET                | Capability execution metrics + daily breakdown                                                                                                                                                                             | 5.1     |
| `/providers`                              | GET, POST          | List / create LLM provider configs                                                                                                                                                                                         | 3.2     |
| `/providers/:id`                          | GET, PATCH, DELETE | Read / update / soft-delete                                                                                                                                                                                                | 3.2     |
| `/providers/:id/test`                     | POST               | Live connection test                                                                                                                                                                                                       | 3.2     |
| `/providers/:id/test-model`               | POST               | Test a specific model via provider                                                                                                                                                                                         | 5.1     |
| `/providers/:id/health`                   | GET, POST          | Read / reset circuit breaker state                                                                                                                                                                                         | 5.1     |
| `/providers/:id/models`                   | GET                | Provider-reported models                                                                                                                                                                                                   | 3.2     |
| `/providers/detect`                       | GET                | Scan `process.env` for known provider API keys; returns booleans + suggested config (no values)                                                                                                                            | 5.3     |
| `/providers/test-bulk`                    | POST               | Run `testConnection()` on up to 50 providers in one round trip — replaces the list-mount N+1 fan-out                                                                                                                       | 5.3     |
| `/models`                                 | GET                | Aggregated model registry                                                                                                                                                                                                  | 3.2     |
| `/provider-models`                        | GET, POST          | List / create provider model entries (selection matrix)                                                                                                                                                                    | 5.2     |
| `/provider-models/bulk`                   | POST               | Bulk-create up to 50 models in one request (powers the discovery dialog)                                                                                                                                                   | 5.3     |
| `/provider-models/:id`                    | GET, PATCH, DELETE | Read / update / soft-delete provider model                                                                                                                                                                                 | 5.2     |
| `/provider-models/:id/move-uses/preview`  | POST               | What moving every use of the model to a same-provider replacement would do, org by org (§136 t-1066)                                                                                                                       | 5.2     |
| `/provider-models/:id/move-uses`          | POST               | Move every use of the model to the replacement: agents, workflows and settings, one org per transaction (§136 t-1066)                                                                                                      | 5.2     |
| `/provider-models/recommend`              | GET                | Scored model recommendations by task intent                                                                                                                                                                                | 5.2     |
| `/discovery/models?providerSlug=X`        | GET                | Two-tier candidate fan-out (vendor SDK + OpenRouter cache) with heuristic-derived matrix suggestions                                                                                                                       | 5.3     |
| `/workflows`                              | GET, POST          | List / create workflows                                                                                                                                                                                                    | 3.2     |
| `/workflows/:id`                          | GET, PATCH, DELETE | Read / update / soft-delete                                                                                                                                                                                                | 3.2     |
| `/workflows/:id/validate`                 | POST               | DAG validation                                                                                                                                                                                                             | 3.2     |
| `/workflows/:id/dry-run`                  | POST               | Validate + check inputData against template vars                                                                                                                                                                           | 5.1     |
| `/workflows/:id/execute`                  | POST               | Run workflow (SSE `text/event-stream`)                                                                                                                                                                                     | 3.2     |
| `/workflows/:id/execute-stream`           | GET                | Run workflow via EventSource (SSE GET)                                                                                                                                                                                     | 5.1     |
| `/workflows/:id/cost-estimate`            | GET                | Planning-grade USD estimate (any workflow) — see [cost-estimation.md](../orchestration/cost-estimation.md)                                                                                                                 | 5.4     |
| `/workflows/:id/versions`                 | GET                | List published versions (paginated, desc by version)                                                                                                                                                                       | 5.1     |
| `/workflows/:id/versions/:version`        | GET                | Single-version snapshot read                                                                                                                                                                                               | 5.1     |
| `/workflows/:id/publish`                  | POST               | Promote `draftDefinition` to a new published version. Requires `If-Match`: the `definitionVersion` from `GET /workflows/:id` (428 without, 412 `STALE_RECORD` once it moved on, §122 t-900); returns the new one           | 5.1     |
| `/workflows/:id/discard-draft`            | POST               | Clear `draftDefinition`; published version unchanged. Requires `If-Match` as `/publish` does                                                                                                                               | 5.1     |
| `/workflows/:id/rollback`                 | POST               | Create a NEW version copied from a target version. No `If-Match`: it re-reads the target under erasure's locks                                                                                                             | 5.1     |
| `/executions/:id`                         | GET                | Read execution + parsed trace + `currentRunningSteps[]` for live indicator                                                                                                                                                 | 3.2     |
| `/executions/:id/status`                  | GET                | Lightweight status read (no trace, polling-friendly)                                                                                                                                                                       | —       |
| `/executions/:id/live`                    | GET                | Snapshot + trace + cost entries + `currentRunningSteps[]` (1 s-poll friendly)                                                                                                                                              | —       |
| `/executions/:id/lease`                   | GET                | Current lease state + last 50 lease events (lease inspector drill-in). Token returned as redacted tail.                                                                                                                    | —       |
| `/executions/live`                        | GET                | Live-engine snapshot — counts of running / queued / orphaned + per-provider in-flight. Polled at 5 s by the live dashboard. NOT the per-execution `/executions/:id/live` above.                                            | —       |
| `/executions/counts`                      | GET                | Status-count aggregate (single `groupBy`). Drives admin-sidebar approval / in-progress badges from one request. Accepts `?statuses=<csv>` (1–10 of `executionStatusSchema`); response is zero-filled per requested status. | —       |
| `/executions/:id/approve`                 | POST               | Approve paused execution                                                                                                                                                                                                   | 3.2     |
| `/executions/:id/reject`                  | POST               | Reject paused execution with reason                                                                                                                                                                                        | —       |
| `/executions/:id/cancel`                  | POST               | Cancel a running/paused execution                                                                                                                                                                                          | 5.1     |
| `/executions/:id/force-fail`              | POST               | Admin force-fails a stuck running / pending / paused execution. Audit + dual hook (`workflow.failed` + `execution.force_failed`). `?orgId=` names the org (t-1083).                                                        | —       |
| `/executions/:id/retry-step`              | POST               | Retry from a failed step                                                                                                                                                                                                   | 7.0     |
| `/executions/:id/rerun`                   | POST               | Re-run the execution against a chosen workflow version (SSE)                                                                                                                                                               | 8.0     |
| `/approvals/history`                      | GET                | Past approval decisions (filters, paging, CSV export)                                                                                                                                                                      | —       |
| `/chat/stream`                            | POST               | Streaming chat turn (SSE)                                                                                                                                                                                                  | 3.3     |
| `/chat/transcribe`                        | POST               | Speech-to-text — multipart audio in, transcript out                                                                                                                                                                        | —       |
| `/knowledge/search`                       | POST               | Hybrid vector + keyword search                                                                                                                                                                                             | 3.3     |
| `/knowledge/patterns/:number`             | GET                | Fetch all chunks for a single design pattern                                                                                                                                                                               | 3.3     |
| `/knowledge/documents`                    | GET, POST          | List / upload document (multipart)                                                                                                                                                                                         | 3.3     |
| `/knowledge/documents/:id`                | GET, DELETE        | Read / delete document                                                                                                                                                                                                     | 3.3     |
| `/knowledge/documents/:id/rechunk`        | POST               | Rechunk + re-embed                                                                                                                                                                                                         | 3.3     |
| `/knowledge/documents/:id/agents`         | GET                | List active agents that can search this document, with access paths (full / direct / tag / system)                                                                                                                         | —       |
| `/knowledge/documents/:id/download`       | GET                | Download the document's text as Markdown. `?variant=cleaned\|original\|chunks`; omitted takes the best available for the document's state                                                                                  | —       |
| `/knowledge/seed`                         | POST               | Seed chunks (no embeddings) for design patterns                                                                                                                                                                            | 3.3     |
| `/knowledge/embed`                        | POST               | Generate embeddings for unembedded chunks                                                                                                                                                                                  | 3.3     |
| `/knowledge/documents/:id/retry`          | POST               | Retry failed document ingestion                                                                                                                                                                                            | 5.1     |
| `/knowledge/graph`                        | GET                | Knowledge graph data (nodes + links)                                                                                                                                                                                       | 5.1     |
| `/knowledge/embeddings`                   | GET                | UMAP-projected 2D coordinates for every embedded chunk (drives the Visualize tab's Embedding space)                                                                                                                        | 9.1     |
| `/knowledge/embedding-status`             | GET                | Embedding coverage stats + provider availability                                                                                                                                                                           | 3.3     |
| `/embedding-models`                       | GET                | Static registry of embedding models (filterable)                                                                                                                                                                           | 7.0     |
| `/embeddings/switch`                      | GET, POST          | The embedding model switch: the model in use, the latest `Run`, the candidates; start a switch (install org only; `.context/orchestration/embedding-switch.md`)                                                            | §132    |
| `/embeddings/switch/estimate`             | POST               | Chunks, orgs and list-price cost of a switch to a model                                                                                                                                                                    | §132    |
| `/embeddings/switch/cancel`               | POST               | Cancel the switch before its cut-over; removes every side vector                                                                                                                                                           | §132    |
| `/embeddings/switch/cutover`              | POST               | Move search to the new model org by org (`{ acceptUnfinished }`); 409 not ready, 422 documents unfinished                                                                                                                  | §132    |
| `/conversations`                          | GET                | List caller's conversations                                                                                                                                                                                                | 3.3     |
| `/conversations/:id`                      | GET, DELETE        | Read / delete one of the caller's conversations                                                                                                                                                                            | 3.3     |
| `/conversations/:id/messages`             | GET                | Read messages of one conversation                                                                                                                                                                                          | 3.3     |
| `/conversations/:id/provenance`           | GET                | Per-message provenance bundle (JSON) — versions, citations, capability calls, workflow sources                                                                                                                             | 7.7     |
| `/conversations/:id/provenance.md`        | GET                | Deterministic Markdown rendering of the provenance bundle (downloadable attachment)                                                                                                                                        | 7.7     |
| `/conversations/clear`                    | POST               | Bulk-delete by filter (at least one filter required); `?orgId=` names the org (t-1083)                                                                                                                                     | 3.3     |
| `/costs`                                  | GET                | Breakdown by day / agent / model                                                                                                                                                                                           | 3.4     |
| `/costs/summary`                          | GET                | Today / week / month + per-agent + trend                                                                                                                                                                                   | 3.4     |
| `/costs/alerts`                           | GET                | Agents ≥ 80% of their budget                                                                                                                                                                                               | 3.4     |
| `/costs/orgs`                             | GET                | Each org's month spend vs its cap (install org only at multi)                                                                                                                                                              | §110    |
| `/settings`                               | GET, PATCH         | Task-type defaults + global monthly budget cap                                                                                                                                                                             | 4.4     |
| `/privacy/adapters`                       | GET                | Every registered privacy adapter: egress, country, required, timeout, replaces, health (6 s each), org approvals at `multi`; read-only ([spec](../privacy/llm-privacy-layer.md#settings))                                  | §128    |
| `/agents/:id/budget`                      | GET                | Read-only budget status                                                                                                                                                                                                    | 3.4     |
| `/agents/:id/evaluation-trend`            | GET                | Per-agent F/G/R quality trend across completed sessions                                                                                                                                                                    | 7.6     |
| `/evaluations`                            | GET, POST          | List caller's sessions / create                                                                                                                                                                                            | 3.4     |
| `/evaluations/:id`                        | GET, PATCH         | Read / update                                                                                                                                                                                                              | 3.4     |
| `/evaluations/:id/logs`                   | GET                | Read log events                                                                                                                                                                                                            | 3.4     |
| `/evaluations/:id/complete`               | POST               | Run AI analysis + named-metric scoring                                                                                                                                                                                     | 3.4     |
| `/evaluations/:id/rescore`                | POST               | Re-run named-metric scoring on a completed session                                                                                                                                                                         | 7.6     |
| `/quiz-scores`                            | GET, POST          | List / save quiz scores (stored as evaluation sessions)                                                                                                                                                                    | 6       |
| `/webhooks`                               | GET, POST          | List / create webhook subscriptions                                                                                                                                                                                        | 5.1     |
| `/webhooks/:id`                           | GET, PATCH, DELETE | Get / update / delete webhook subscription                                                                                                                                                                                 | 5.1     |
| `/observability/dashboard-stats`          | GET                | Aggregated observability metrics                                                                                                                                                                                           | 5.1     |
| `/webhooks/:id/test`                      | POST               | Send test ping (requires signing secret)                                                                                                                                                                                   | 5.1     |
| `/webhooks/:id/deliveries`                | GET                | List delivery history (owner-scoped)                                                                                                                                                                                       | 5.1     |
| `/webhooks/deliveries/:id/retry`          | POST               | Retry a failed delivery (owner-scoped). 409 when its subscription was deleted, an erasure stopped it, it is being sent now, or it changed mid-retry                                                                        | 5.1     |
| `/webhooks/deliveries/:id`                | DELETE             | Discard a single delivery row from the DLQ (owner-scoped)                                                                                                                                                                  | 5.1     |
| `/webhooks/dlq`                           | GET                | Cross-subscription dead-letter list (owner-scoped, `status=exhausted`); filters: `subscriptionId?`, `eventType?`, `since?`, `until?`                                                                                       | 5.1     |
| `/webhooks/dlq/stats`                     | GET                | DLQ depth signal: `exhausted24h`, `exhaustedTotal`, `oldestExhaustedAt`                                                                                                                                                    | 5.1     |
| `/webhooks/dlq/replay`                    | POST               | Bulk re-dispatch: `{ deliveryIds[] }` (max 500) OR `{ subscriptionId, before? }`. Non-owned ids are silently skipped                                                                                                       | 5.1     |
| `/hooks/:id/deliveries`                   | GET                | Paginated delivery history for an event hook                                                                                                                                                                               | 5.1     |
| `/hooks/:id/rotate-secret`                | POST, DELETE       | Rotate or clear event hook HMAC signing secret                                                                                                                                                                             | 5.1     |
| `/webhooks/deliveries`                    | GET                | Webhook deliveries in any status across the subscriptions the admin may see, including deleted subscriptions' where the policy permits (`?status`, `?subscriptionId`, `?orphaned=true`)                                    | 5.1     |
| `/hooks/deliveries`                       | GET                | Event-hook deliveries across every hook, including those whose hook was deleted (`?status`, `?hookId`, `?orphaned=true`)                                                                                                   | 5.1     |
| `/hooks/deliveries/:id/retry`             | POST               | Retry a failed / exhausted event-hook delivery. 409 when its hook was deleted or disabled, an erasure stopped it, or it changed mid-retry                                                                                  | 5.1     |
| `/analytics/engagement`                   | GET                | Conversation volume, avg length, retention                                                                                                                                                                                 | 6       |
| `/analytics/topics`                       | GET                | Popular topics grouped by frequency                                                                                                                                                                                        | 6       |
| `/analytics/unanswered`                   | GET                | Messages with hedging phrases / low confidence                                                                                                                                                                             | 6       |
| `/analytics/content-gaps`                 | GET                | Frequently asked topics with poor coverage                                                                                                                                                                                 | 6       |
| `/analytics/feedback`                     | GET                | Thumbs up/down aggregation and trend                                                                                                                                                                                       | 6       |
| `/agents/:id/invite-tokens`               | GET, POST          | List / create invite tokens for invite_only agents                                                                                                                                                                         | 5.1     |
| `/agents/:id/invite-tokens/:tokenId`      | DELETE             | Revoke an invite token                                                                                                                                                                                                     | 5.1     |
| `/agents/:id/versions`                    | GET                | Version history (paginated snapshots)                                                                                                                                                                                      | 5.1     |
| `/agents/:id/versions/:versionId`         | GET                | Get version detail (full snapshot)                                                                                                                                                                                         | 5.1     |
| `/agents/:id/versions/:versionId/restore` | POST               | Restore agent from a version snapshot                                                                                                                                                                                      | 5.1     |
| `/agents/:id/embed-tokens`                | GET, POST          | List / create embed tokens for widget auth                                                                                                                                                                                 | 5.1     |
| `/agents/:id/embed-tokens/:tokenId`       | PATCH, DELETE      | Update / delete an embed token                                                                                                                                                                                             | 5.1     |
| `/agents/:id/widget-config`               | GET, PATCH         | Read / update per-agent widget appearance + copy                                                                                                                                                                           | 5.1     |
| `/workflows/templates`                    | GET                | Built-in templates (from code) + the org's own; `?source=`. Each of the org's own carries `copySource` `{ workflowId, definitionVersion }`, which a workflow created from it sends as `copiedFrom` (§122 t-900)            | 5.1     |
| `/workflows/:id/save-as-template`         | POST               | Save a workflow as a reusable template                                                                                                                                                                                     | 5.1     |
| `/workflows/:id/schedules`                | GET, POST          | List / create cron schedules for a workflow                                                                                                                                                                                | 5.1     |
| `/workflows/:id/schedules/:scheduleId`    | GET, PATCH, DELETE | Read / update / delete a workflow schedule; PATCH needs `If-Match` with the `version` the read returned (428 without, 412 when changed — t-899)                                                                            | 5.1     |

**Schedule constraints:** Maximum 10 schedules per workflow. Workflow must be active (`isActive: true`) to create schedules. Create, update, and delete operations are audit-logged via `logAdminAction`. Create/update accept an optional `scope` (a flat string→string map stamped onto fired runs; `null` on update clears it via `Prisma.DbNull`) — see [Scheduling — Static scope carrier](../orchestration/scheduling.md#static-scope-carrier). The `POST /triggers` + `PATCH /triggers/:id` inbound-trigger routes accept the same `scope` field.

| `/executions` | GET | List workflow executions (paginated) | 5.1 |
| `/conversations/export` | GET | Export conversations as JSON or CSV (`?format=csv`; default JSON) | 5.1 |
| `/conversations/:id/messages` | GET | List messages for a conversation | 5.1 |
| `/conversations/search` | GET | Full-text search across conversations | 5.1 |
| `/knowledge/patterns` | GET | List all design patterns | 3.3 |
| `/knowledge/documents/:id/confirm` | POST | Confirm a PDF preview and proceed with chunking | 5.1 |
| `/hooks` | GET, POST | List / create event hooks | 5.1 |
| `/hooks/:id` | GET, PATCH, DELETE | Read / update / delete an event hook | 5.1 |
| `/maintenance/tick` | POST, GET | Trigger maintenance (retention, retries, schedules); GET takes `CRON_SECRET` or an admin API key, for Vercel Cron | 5.1 |
| `/mcp/settings` | GET, PATCH | MCP server configuration | 6 |
| `/mcp/tools` | GET | List MCP-exposed tools | 6 |
| `/mcp/tools/:id` | PATCH | Toggle / configure MCP tool exposure | 6 |
| `/mcp/resources` | GET | List MCP-exposed resources | 6 |
| `/mcp/resources/:id` | PATCH | Toggle / configure MCP resource exposure | 6 |
| `/mcp/keys` | GET, POST | List / create MCP API keys | 6 |
| `/mcp/keys/:id` | GET, PATCH, DELETE | Read / update / revoke MCP API key | 6 |
| `/mcp/keys/:id/rotate` | POST | Rotate an MCP API key | 6 |
| `/mcp/audit` | GET | Query MCP audit log | 6 |
| `/audit-log` | GET | Admin action audit trail (paginated, filterable) | 8 |

Measured on 2026-09-24, with the command beside each figure so the next reader
re-derives rather than trusts: **201** admin route files
(`find app/api/v1/admin -name route.ts | wc -l`), **192** of them under
`orchestration/`, **9** consumer chat, **4** embed, **1** MCP transport, **242**
under `app/api/v1` in total. The previous sentence here claimed 120 admin and 131
overall, which had drifted by roughly seventy — it is quoted rather than quietly
replaced because a count with no provenance is how that happens. For architecture
detail see `.context/orchestration/admin-api.md`.

### Public Approval Endpoints (Token-Authenticated)

These endpoints live outside the admin base path and require no session — a signed HMAC token in the query string is the authorization.

| Endpoint                                      | Methods | Purpose                                   | Auth       |
| --------------------------------------------- | ------- | ----------------------------------------- | ---------- |
| `/api/v1/orchestration/approvals/:id/approve` | POST    | Approve via signed token                  | `?token=…` |
| `/api/v1/orchestration/approvals/:id/reject`  | POST    | Reject via signed token (reason required) | `?token=…` |

Rate limited via `apiLimiter`. See [Event Hooks — External Approval Endpoints](../orchestration/hooks.md#external-approval-endpoints) for details.

---

## Ownership scoping

These resource families are scoped to the caller. Another admin's own rows return **`404` (never `403`)** to avoid confirming existence:

- `/conversations/*`
- `/executions/*`
- `/evaluations/*`

The rest are admin-global: every admin sees the same data.

**Rows nobody owns are visible to every admin on a default install.** Schedule- and inbound-triggered runs, and the conversations inbound messages create, carry `userId = null` — the data on them belongs to a third party with no account here, not to the operator who configured the schedule or channel ([#502](https://github.com/human-centric-engineering/sunrise/issues/502)). Access to them is granted on a `'system'` basis by [`lib/orchestration/access/execution-access.ts`](../../lib/orchestration/access/execution-access.ts) and [`conversation-access.ts`](../../lib/orchestration/access/conversation-access.ts). Without it a scheduled run would be invisible in the executions list and a run paused at an approval gate could never be cleared. Conversation accesses on this basis are audit-logged.

For executions that grant is the **authorization policy's** answer, not a fixed rule: a fork registering a `canRead` that refuses `'unattributed'` reads narrows every execution read surface that goes through the helper, and its admins see only runs they started. `/approvals/history` is one of them since [#773](https://github.com/human-centric-engineering/sunrise/issues/773): it lists decisions on the runs the executions list would show. Conversations ask the same question through `conversationVisibilityWhere` and `adminCanViewConversation`, so the list, search and detail routes narrow together. **Only their ownerless arm asks** — an active share still admits its holder whatever the policy says, because a share is consent about one row rather than a rule about a class of them. See [`.context/auth/authorization.md`](../auth/authorization.md).

**One exception, and it is act-only.** `approve`, `reject` and `cancel` still admit an admin the run's own trace names in `approverUserIds` — a per-run nomination, not an answer to the ownerless question (`cancel` only while the run is `paused_for_approval`). The read surfaces have no such arm, on any install: a delegated approver who is neither the owner nor admitted by the policy can clear a gate but cannot **find** it in the queue (`GET /executions?status=paused_for_approval`), the badge (`/executions/counts`) or the detail route — the notification link the engine emits is their route, as [`orchestration-approvals.md`](../admin/orchestration-approvals.md#what-admins-cannot-do-from-the-ui-api-only) has always said. Under a narrowing policy that extends to system-owned runs, and it is settled rather than pending (t-690): the read routes keep no approver arm, and **a fork's policy must admit some principal to ownerless `execution` rows** or its scheduled workflows' approval gates wait for the 7-day reap. `checkOwnerlessReachability` in `lib/auth/orphan-reads.ts` is the test that says so before the policy ships; the operator principal that should hold that reach under a customer tier is the identity work's (§106) to define.

**The same answer decides the writes over rows nobody owns, and the two conversation write routes now agree on it.** `PATCH` / `DELETE /conversations/:id` gate an inbound thread on `adminCanViewConversation`, and `POST /conversations/clear` with `allUsers` reaches ownerless threads only where `session.unattributedReads.conversation` is `true` — the same policy answer, read directly. A narrowed caller's bulk clear leaves inbound threads in place exactly as their list omits them — and still reaches other users' owned rows, as before: only the ownerless arm is policy-gated, and `subjectScope` is the seam that would narrow the rest. A default install's is unchanged. Deleting an inbound thread is the only Art. 17 route its sender has (`eraseUser()` cannot reach someone with no account), so a policy that admits nobody to ownerless conversations has closed it for the whole install — which is the other consequence the reachability check names (t-691).

---

## Agents

### `GET /agents`

List agents (paginated). Query: `page`, `limit`, `isActive`, `provider`, `isSystem`, `kind` (`chat` | `judge`), `q`, `profileId`. `q` is a case-insensitive `OR` across `name` / `slug` / `description`. `profileId` accepts a CUID (filter to one profile) or the literal `none` (filter to `profileId IS NULL`); absence = no profile filter. The admin agents list page uses `isSystem` to back its All / App / System scope segmented control.

Ordered by `[isSystem asc, lastActiveAt desc nulls last, createdAt desc]` — bespoke agents first, then most recently active inside each bucket, with `createdAt` as the final tiebreaker for never-used agents. `lastActiveAt` is bumped by `touchAgentLastActive` whenever a conversation is created/updated for the agent or a cost log is written against it.

Each item includes enriched fields inline: `_count: { capabilities, conversations }`, `_budget: { withinBudget, spent, limit, remaining, globalCapExceeded? } | null`, and `profile: { id, name, slug, isSystem } | null` (the joined `AiAgentProfile` the agent inherits from, when one is set). Budget is batch-computed via a single `groupBy` aggregate — no per-row queries. Types: `AiAgentListItem` in `types/orchestration.ts`.

### `POST /agents`

Create agent. Body validated by `createAgentSchema`. Slug collision → `409 CONFLICT`.

### `GET / PATCH / DELETE /agents/:id`

Read / update / soft-delete. `DELETE` sets `isActive: false` (hard delete would violate FK relationships to audit tables).

`PATCH` updates each optional field conditionally. When `systemInstructions` changes, the previous value is pushed onto `systemInstructionsHistory` as `{ instructions, changedAt, changedBy }` for audit.

### `POST /agents/:id/capabilities`

Attach a capability. Body: `{ capabilityId, isEnabled?, customConfig?, customRateLimit? }`. Already-attached → `409 CONFLICT`.

### `PATCH / DELETE /agents/:id/capabilities/:capId`

`capId` is the `AiCapability.id` (not the pivot row id). Missing link → `404`.

### `GET /agents/:id/instructions-history`

Returns the full audit array. Malformed rows are logged server-side and skipped in the response.

### `POST /agents/:id/instructions-revert`

Body: `{ index: number }` — revert to a previous history entry. The current value is pushed onto history before the overwrite, so the revert itself is also recoverable. The revert also adds an agent version, as any change to versioned config does.

### `POST /agents/:id/clone`

Deep-clones an agent including all capability bindings in a single transaction. The new agent gets a fresh (empty) `systemInstructionsHistory` and the session user as `createdBy`.

Optional body: `{ name?: string, slug?: string }`. Defaults: name = `"{source.name} (Copy)"`, slug = `"{source.slug}-copy"`. On slug collision, retries with `-copy-2` through `-copy-5`. Returns `201` on success, `409` if all slug variants are taken.

### `POST /agents/bulk`

Bulk agent operations. Body: `{ action: 'activate' | 'deactivate' | 'delete', agentIds: string[] }`. System agents (`isSystem = true`) and agents deleted through `DELETE /agents/:id` (`deletedAt` set) are excluded from all mutations and get no version. Delete is a soft delete (sets `isActive = false`).

Response: `{ action, requested, affected, skipped }` — `skipped` lists the requested ids the action cannot reach: system agents, deleted agents, and ids that match no agent. `affected` counts the agents actually changed, so it is also lower than `requested` when an agent was already in the requested state. `isActive` is versioned, so each agent the action changes gets a new agent version in the same transaction; a concurrent edit that takes a version number, or a delete that lands after an agent was selected, returns a retryable `409`.

### `GET /agents/compare`

Compare two agents side-by-side. Query: `agentIds=<cuid>,<cuid>` (exactly 2 required).

Returns `{ agents: [agentA, agentB] }` where each entry includes the agent config plus aggregated stats: `totalCostUsd`, `totalInputTokens`, `totalOutputTokens`, `llmCallCount`, `conversationCount`, `capabilityCount`, `evaluations: { total, completed }`.

### `GET /agents/:id/capabilities/usage`

Returns per-capability call counts within the last 60-second sliding window. Queries `AiCostLog` where `operation = 'tool_call'`, grouped by `metadata->>'slug'`.

Response: `{ usage: { "search_knowledge_base": 12, "get_pattern_detail": 3 } }`

### `POST /agents/export` / `POST /agents/import`

Versioned bundle format. Import runs in a single transaction with `conflictMode: 'skip' | 'overwrite'`. Cross-environment relations travel by stable slug: capabilities (warn-skip on miss), and profile / knowledge tags / knowledge documents (fail-clear on miss — a missing reference fails the whole import with an actionable message). Document grants use `AiKnowledgeDocument.slug` (#338).

The export leaves out system agents (`isSystem: true`), as the backup export does: every install has its own, and their empty `provider`/`model` would fail the bundle schema on import (#721). A selection of only system agents returns `400`; a mixed one sends the number it left out in `X-Skipped-System-Agents`.

---

## Agent Profiles

Reusable library of `persona`, `brandVoiceInstructions`, and `guardrails` text that agents can inherit from. Agents pick at most one profile via `AiAgent.profileId`; per-field mode columns (`personaMode`, `voiceMode`, `guardrailsMode` — values `override` | `append`) decide whether the agent's own text replaces or extends the profile value. See [`.context/orchestration/agent-profiles.md`](../orchestration/agent-profiles.md) for the resolver and composition rules.

### `GET /agent-profiles`

Paginated list. Query: `page`, `limit`, `q` (matches name + slug). Each row carries `agentCount`, the agents attached in **every** org (profiles are global config; §107 t-731, `agentProfileUsage`), so the list view can show how many agents inherit from each profile before an operator edits it. Ordered by `updatedAt desc`.

### `POST /agent-profiles`

Create. Body validated by `agentProfileFormSchema` — `name` and `slug` required; `description`, `persona`, `brandVoiceInstructions`, `guardrails` optional (max 10 000 chars each, except for the textual fields where the schema caps apply per field). Returns `201` with `agentCount: 0`. Duplicate slug → `409`. Writes a `logAdminAction` entry with `action: 'agent_profile.create'`.

### `GET /agent-profiles/:id`

Detail. Response includes `agents: [{ id, slug, name, isActive }]`, the caller's org's agents inheriting from this profile, so the edit page can list them. It also includes `otherOrgAgentCount`: a profile is global config, so changes reach other orgs' inheriting agents too, and they are counted but not listed (§107 t-731).

### `PATCH /agent-profiles/:id`

Partial update via `updateAgentProfileSchema`. **Slug is intentionally not in the update schema** — extra keys (including `slug`) are silently dropped by Zod. Rename = create a new profile and re-point agents. Writes `agent_profile.update` audit log with computed field diff.

### `DELETE /agent-profiles/:id`

Hard delete. The FK on `ai_agent.profileId` is `ON DELETE SET NULL`, so attached agents are detached cleanly — their own override texts remain unchanged; they just stop inheriting. Response: `{ id, deleted: true, detachedAgentCount }`, counted in every org, since every org's attached agents are detached. Same number is recorded in the `agent_profile.delete` audit log entry's `metadata`.

---

## Capabilities

### `GET /capabilities`

List. Query: `page`, `limit`, `isActive`, `q`.

Each item includes `_agents: Array<{ id, name, slug, isActive }>` — the caller's org's agents currently using this capability, flattened from the `AiAgentCapability` pivot — and `_otherOrgAgentCount`, agents in other orgs (active or not, as `_agents`), counted and never named (§107 t-752; `0` at `single`; with no org entered — an admin API key — `_agents` is empty and every agent is in the count). Types: `AiCapabilityListItem` in `types/orchestration.ts`.

### `POST /capabilities`

Create. Body validated by `createCapabilitySchema` — `functionDefinition` must be a JSON Schema compatible with the LLM tool-use format, must carry `name`, `description` and `parameters`, and its `name` must equal the capability `slug` (#509 — the slug is the advertised tool name, so the two cannot diverge). Capability slugs accept underscores as well as hyphens and are capped at 64 characters. The same rules apply to `PATCH`; when a PATCH moves only one half of the pair, the route compares it against the stored row.

### `GET / PATCH / DELETE /capabilities/:id`

Standard CRUD. `DELETE` is a soft delete. Dispatcher cache is cleared on every mutation.

On an `isSystem: true` row, `PATCH` returns **403** for a _changed_ `slug`, `functionDefinition`, `executionType` or `executionHandler` — the seeds own those four and would revert (or, for `slug`, duplicate) the row on the next deploy (#598). The check compares values rather than presence, so the admin form resubmitting the whole form on every save is unaffected, and it is key-order-insensitive because `functionDefinition` is `jsonb`. Every other field, `executionConfig` included, stays editable. See [`.context/database/seeding.md`](../database/seeding.md).

### `GET /capabilities/:id/stats`

Aggregates execution metrics for a capability over a configurable period. Query: `period=7d|30d|90d` (default `30d`).

Response: `{ capabilityId, capabilitySlug, period, invocations, successRate, avgLatencyMs, p50LatencyMs, p95LatencyMs, totalCostUsd, dailyBreakdown: [{ date, invocations, successRate, costUsd }] }`.

Latency percentiles are computed from `AiEvaluationLog` entries with `executionTimeMs`. Invocation counts and cost come from `AiCostLog` where `operation = 'tool_call'`.

---

## Providers

### `GET /providers`

Returns each `AiProviderConfig` hydrated with `apiKeyPresent: boolean`. **The raw env var value is never returned, logged, or written to any response envelope.**

### `POST /providers`

Create. Body validated by `providerConfigSchema` — which runs `checkSafeProviderUrl` via a Zod `.superRefine()` to block SSRF targets (cloud metadata IPs, RFC1918, CGNAT, link-local, IPv6 unique-local, loopback unless `isLocal: true`, non-http(s) schemes).

### `GET / PATCH / DELETE /providers/:id`

Standard CRUD. `PATCH` merges the update and re-runs the SSRF guard in `buildProviderFromConfig` as defense-in-depth. `DELETE` deactivates. `DELETE ?permanent=true` removes the row, and is refused with `409` while any agent (primary or fallback) or cost row in **any** org still references the slug. The provider is global config, so the check counts every org (§107 t-731, `providerUsage`) and reports counts only.

### `POST /providers/:id/test`

Runs a live `testConnection()`. The response **strips raw SDK / fetch error messages** — success returns the reported models; failure returns a generic `connection_failed` error. The real error is logged server-side only to prevent using the endpoint as a blind-SSRF port scanner.

Org-tier (§111 t-811). An org OWNER/ADMIN who is not a platform admin may test only a provider their org is approved for. Any other provider returns `{ ok: false, models: [], error: 'provider_not_approved' }` with no vendor call.

### `POST /providers/:id/test-model`

Sends a trivial prompt to a specific provider + model combination and reports round-trip latency.

Body: `{ model: string, capability?: 'chat' | 'reasoning' | 'embedding' | 'image' | 'audio' | 'moderation' | 'unknown' }`. `capability` defaults to `'chat'` for backwards compatibility with pre-Phase B callers (the wizard smoke test and the agent-form test card). The route routes by capability:

- **`chat`** — `provider.chat([{ role: 'user', content: 'Say hello.' }], { model, maxTokens: 10, temperature: 0 })`
- **`embedding`** — `provider.embed('hello')` (cheaper than chat; exercises the same auth + base URL surface)
- **`reasoning` / `image` / `audio` / `moderation` / `unknown`** — refused without an SDK call; returns `{ ok: false, error: 'unsupported_test_capability', message: <human-readable reason> }`

Response: HTTP 200 with `{ ok: true, latencyMs: 246, model, capability }` on success. On model failure: `{ ok: false, latencyMs: null, model, capability, error: 'model_test_failed' }`. Raw SDK errors are logged server-side but never forwarded — the panel keys off the stable `error` string to distinguish failure modes from unsupported capabilities.

Org-tier (§111 t-811). For a platform admin the vendor call runs as the install org, so a provider can be tested before any org is granted it. For an org OWNER/ADMIN it runs in their own org, where the call-time provider gate applies. A provider their org is not approved for returns `{ ok: false, latencyMs: null, model, capability, error: 'provider_not_approved', message }` with no vendor call.

### `GET / POST /providers/:id/health`

Circuit breaker status for a provider. `GET` returns `{ providerId, slug, state, failureCount, openedAt, config }`. When no breaker exists yet, returns a default `closed` state.

`POST` resets the breaker to closed (useful after a provider outage is resolved). Rate-limited by `adminLimiter`.

### `GET /providers/:id/models`

Live model listing for a single provider. Behaviour:

1. **Rate-limited** by `adminLimiter` (returns 429 on excess).
2. **API key check** — non-local providers without their `apiKeyEnvVar` set return 422 `API_KEY_MISSING` (no SDK call attempted).
3. **OpenRouter refresh** — for non-local providers, `await refreshFromOpenRouter()` runs before listing so the registry's `getModel(id)` lookup returns live context + pricing instead of the static fallback's zeros. Idempotent and 24h-cached. Skipped for local providers — their models aren't in OpenRouter and the call would be wasted on fully-local setups.
4. **`provider.listModels()`** — asks the SDK what's available. Each result is enriched via `getModel(id)` against the now-refreshed registry.
5. **Matrix LEFT JOIN** — annotates each row with `inMatrix: boolean`, `matrixId: string | null`, `capabilities: string[]`, `tierRole: string | null` from `AiProviderModel`. Capabilities from the matrix take precedence; unmatched rows fall back to `inferCapability(slug, modelId)` so they still get a meaningful badge + a routed Test button.
6. **Agents LEFT JOIN** — annotates each row with `agents: Array<{ id, name, slug }>` for active `AiAgent` rows bound to `(provider, modelId)`. Powers the "agents using this model" column in the View Models panel.

Returns 503 `PROVIDER_UNAVAILABLE` if `listModels` throws — same error-sanitization guarantee as `/test` (raw SDK errors are logged server-side but never forwarded).

### `GET /providers/detect`

Scans `process.env` for known LLM provider API keys (catalogue: `lib/orchestration/llm/known-providers.ts`) and returns one row per known provider with `apiKeyPresent: boolean`, `apiKeyEnvVar: string | null`, `alreadyConfigured: boolean`, plus the suggested `defaultBaseUrl` and per-task model picks. **Env-var values never leave the server** — only the var _name_ is reported when the key is present, never its value. Used by the setup wizard's "We detected X — configure now?" cards on a fresh install. `alreadyConfigured` is keyed off the existing `slug` so the wizard can hide duplicates.

### `POST /providers/test-bulk`

Body: `{ providerIds: string[] }` (1–50 cuids). Loads every requested provider in a single `findMany`, runs `testConnection()` for each concurrently with `Promise.allSettled`, and returns `{ results: Array<{ id, ok, models, error? }> }`. Replaces the previous client-side N+1 pattern where `providers-list.tsx` fired one `POST /providers/:id/test` per provider on mount. Each row carries the same sanitised error contract as the single-id endpoint — raw SDK errors are logged server-side but never forwarded to the caller, so the route can't be used as a blind-SSRF port scanner. Provider ids that don't exist in the database are silently dropped from the response (mirrors how the single-id endpoint would 404).

### `GET /models`

Aggregated registry across all configured providers. Query: `?refresh=true` to bypass the in-process cache.

Org-tier (§111 t-812): an org OWNER/ADMIN reads it, for the costs page's pricing and the dashboard's trend chart. `?refresh=true` makes an outbound call on the install's behalf, so it returns `403` to anyone who does not administer the platform.

---

## Provider Models (Selection Matrix)

### `GET /provider-models`

Paginated list of `AiProviderModel` entries enriched with `configured: boolean` and `configuredActive: boolean` (from matching `AiProviderConfig` by `providerSlug`). Filters: `capability` (`chat` | `embedding`), `providerSlug`, `tierRole`, `isActive`, `q` (text search across name, slug, providerSlug, modelId, description).

### `POST /provider-models`

Create a model entry. Body validated by `createProviderModelSchema`. Sets `isDefault: false`. Rate-limited by `adminLimiter`. Returns 409 on slug conflict.

### `GET / PATCH / DELETE /provider-models/:id`

Standard CRUD. `GET` also returns `lifecycle` (`state`: `current` / `retiring` / `retired`, and the `replacement` row's id, name, model id, `isActive` and `retiresAt`) and `uses`: the agents and workflows using the model (the caller's org's named, each agent with `followsPlatform`; other orgs' counted for a platform admin) `settings`, the install settings that name it (a pin naming the model by id alone carries `byIdOnly`), `sharedWith`, the other providers that offer the same id, and the uses an app reports of the model in its own code and tables: `appPins` (`{ label, where }`, the caller's org's), `otherOrgAppPins` (counted) and `appPinsUnavailable` (some org's report failed) (§136 t-1065, t-1067; see [Model lifecycle](../orchestration/llm-providers.md#model-lifecycle)). `PATCH` sets `isDefault: false` on seed-managed rows (opt-out from future seed updates). It also takes the vendor retirement (§136 t-1064): `retiresAt` (`YYYY-MM-DD`, or `null` to clear, which clears the replacement too) and `replacementId` (a row id or `null`). A replacement is refused with 400 (`details.replacementId`) without a retirement day, or when it fails `checkReplacement` (another provider, inactive, itself retiring, or missing a capability the model has); the rule is re-checked when the model's provider or capabilities change. The rule is checked when the save changes the replacement or the model's provider or capabilities, so a stored replacement that has since stopped qualifying does not block an unrelated edit. Every PATCH writes a `provider_model.update` row to the admin audit log with each changed field's old and new value, and `DELETE`, `POST /provider-models` and `POST /provider-models/bulk` write `provider_model.delete`, `.create` and `.bulk_create`. A save that changes nothing writes none. `DELETE` is also refused (409, `details.settings` naming the slots) while a saved setting names the model (§136 t-1065), and while the app reports a use of it (`details.appPins`, `details.otherOrgAppPinCount`), and with `409 MODEL_USES_UNREADABLE` while the app's report failed (§136 t-1067). The list (`GET /provider-models`) gives each row `lifecycleState`, computed on the server's clock. The delete row's `metadata.replacementClearedFor` names the models that named the deleted one as their replacement, which `ON DELETE SET NULL` clears. See [Model lifecycle](../orchestration/llm-providers.md#model-lifecycle). `DELETE` removes the row, and is refused with `409 MODEL_IN_USE` while any active agent bound to the `(providerSlug, modelId)` pair, or any active workflow pinning the model in a step's `modelOverride` (draft or published; by provider and id, or by the id alone), still references it. Each workflow in `uses` carries `byIdOnly` when its steps name the model by id alone, and `uses.otherOrgWorkflowsByIdOnly` counts those among other orgs' (§136 t-1068). The model is global config, so the check counts every org (§107 t-731, `providerModelUsage`). `details.agents` and `details.workflows` name only the caller's org's rows, and `details.otherOrgAgentCount` / `details.otherOrgWorkflowCount` count the rest. Both are rate-limited.

### `POST /provider-models/:id/move-uses/preview` and `POST /provider-models/:id/move-uses`

Move every use of a model to its replacement on the same provider (§136 t-1066). Platform admin only; the move from the install org only (`writesSharedSettings`). Body `{ replacementId }` (a catalogue row id) on both. The replacement is re-checked (`checkReplacement`) and refused with 400 `VALIDATION_ERROR` (`details.replacementId`) when it is on another provider, turned off, itself retiring, or missing a capability; an unknown model is 404.

- **Preview** answers `{ model, replacement, orgs, settings, suspendedOrgs, sharedWith }`: per org (`orgId`, `name`), the counts of agents (`inactiveAgents` of them turned off) and workflows that move, `agentsFollowingPlatform` (agents left because the platform picks their model), `left`, the uses left counted by reason (`{ shared_id?: n, chat_turn_by_id?: n, published_invalid?: n }`, never another org's ids), `ownKey` when the org's own key will be tested first, and `appPins`, the uses the app reports in that org (an org with only those is listed; the app's mover moves them with the move when it registered one, else the app moves them itself); `settings.moved` (`slot`, `from`, `to`, `source`) and `settings.left` (`embedding_switch`, `shared_id`). Also `app: { pinsUnavailable, refused, mover }`: `refused` is the reason the app's check refuses the move, or `null` (§136 t-1067); the check is asked with `phase: 'preview'`; `mover` is `true` when the app registered a mover (t-1088). Changes nothing, and Sunrise calls no vendor (an app's check is its own).
- **Move** answers the same shape with each org's `status` (`moved`, `left` for an org with only uses the move leaves, `skipped`, `failed`), its `reason`, `appPins: { moved, left }` (what the app's mover did in it, zero with no mover; t-1088), and `totals` (`agents`, `workflows`, `settings`, `skipped`, `failed`, `appPins`). With a mover, an org with only the app's pins is entered and listed, and a mover that fails rolls its org back and marks it `failed`. `settings.left` may also carry `own_key_refused`: when any org's own key fails its test against the replacement, the settings are left. Own keys are tested first, then the settings are written, then the orgs. An org failing rolls back alone; the request still answers 200. The app's check is asked first: a refusal answers 409 `CONFLICT` with the app's reason (`details.refusedBy: 'app'`) before any key is tested or anything is written; a check that throws, times out or answers badly refuses too. `maxDuration` is 300 seconds.

Audit rows: `agent.model_moved` and `workflow.model_moved` per entity in its org, `app.model_pins_moved` per org the app's mover moved something in, `settings.model_moved`, and the summary `provider_model.uses_moved`. See [Model lifecycle → Moving every use](../orchestration/llm-providers.md#moving-every-use-to-the-replacement-136-t-1066).

### `GET /provider-models/recommend?intent=thinking`

Scored model recommendations for a task intent. Query params: `intent` (required — `thinking`, `doing`, `fast_looping`, `high_reliability`, `private`, `embedding`), `limit` (optional, default 5, max 20). Response includes `recommendations[]` sorted by score and a `heuristic` object with human-readable rules.

---

## Workflows

### `GET /workflows` / `POST /workflows`

CRUD. The body is a `WorkflowDefinition` — a DAG of step nodes. Stored as `Json`. Each list item includes `_count: { executions: number }`. Types: `AiWorkflowListItem` in `types/orchestration.ts`.

### `GET / PATCH / DELETE /workflows/:id`

Standard CRUD, with one rule (§122 t-900): `GET` returns `definitionVersion`,
and a `PATCH` that sends `draftDefinition` (a draft, or `null` to clear it)
must send it back as `If-Match`. Without one it is refused with 428
`PRECONDITION_REQUIRED`; when the draft or the published version has moved on
since (another admin, or an erasure), with 412 `STALE_RECORD`, nothing
written. The response carries the new `definitionVersion`. A `PATCH` of other
fields alone (name, `isActive`, cost cap) needs no `If-Match`. See
[Data erasure → The workflow builder](../privacy/data-erasure.md#the-workflow-builder-version-t-900).

### `POST /workflows/:id/validate`

Runs the pure-logic DAG validator from `lib/orchestration/workflows/validator.ts`. Checks duplicate ids, entry existence, unknown targets, reachability (BFS), cycle detection (DFS gray/black), and per-type config requirements. Returns `{ valid: true }` or `{ valid: false, errors: [{ code, message, path }] }`. Error codes are stable — render by `code`, never `message`.

### `POST /workflows/:id/dry-run`

Validates a workflow without executing it. Runs structural + semantic validation, then extracts `{{input.key}}` template variables and checks if `inputData` covers them. Body: `{ inputData: Record<string, unknown> }`.

Response: `{ ok, errors, warnings, extractedVariables }`. Warnings (uncovered template variables) are informational and do not set `ok: false`.

### `POST /workflows/:id/execute`

Runs a workflow as a live SSE `text/event-stream`. Body: `{ inputData, budgetLimitUsd?, scope? }` — `scope` is an optional flat string→string map (`CapabilityContext.scope`) for a manually-scoped run, threaded into `ExecuteOptions.scope`. See [`.context/orchestration/engine.md`](../orchestration/engine.md) for event types and lifecycle. Optional query param `?resumeFromExecutionId=<cuid>` resumes a paused execution.

### `GET /workflows/:id/cost-estimate`

Planning-grade USD cost estimate for **any** workflow. The heuristic auto-derives from the workflow's published definition (counts LLM-producing steps, detects supervisor presence) and the empirical path uses past completed runs of this workflow. Both query params are optional:

- `itemCount` (integer, 0–10_000) — caller-supplied multiplier for workflows whose cost scales with an input dimension (e.g. number of models being audited, number of documents being processed). Omit for workflows without scaling input.
- `supervisor` (`true` | `false`) — whether the supervisor step should run. Ignored when the workflow has no supervisor step.

Response: `{ midUsd, lowUsd, highUsd, basedOn: 'empirical' | 'heuristic', sampleSize, modelUsed, judgeModelUsed, workflowHasSupervisor, llmStepCount, notes }`. When `>= 3` past completed runs match the supervisor toggle, the estimator calibrates a token-shape ratio against a heuristic baseline and reprices at the **current** chat-default + judge-model rates (a past run on Sonnet still informs a future run on Haiku — token usage shape is reused, dollar amounts are not). Below 3 matching runs it falls back to step-count-based heuristic constants and widens the range (±50%).

See [`.context/orchestration/cost-estimation.md`](../orchestration/cost-estimation.md) for the full guide and integration recipe for new trigger UIs.

### `GET /workflows/:id/execute-stream`

Alternative to `POST /execute` for clients that prefer GET-based SSE (the browser `EventSource` API requires GET). Input is passed as query params: `?inputData=<json>&budgetLimitUsd=<number>&scope=<json>` (`scope` is a JSON-encoded flat string→string map, mirroring the POST body's `scope`). Events are identical to the POST variant. On client disconnect, execution continues server-side but stops streaming.

### `GET /workflows/:id/definition-history`

Returns the workflow's current `workflowDefinition` plus the `workflowDefinitionHistory` array (newest first). Each entry carries an explicit `versionIndex` field referencing the raw (oldest-to-newest) DB array position -- the value `/definition-revert` expects.

Response: `{ workflowId, slug, current, history: [{ definition, changedAt, changedBy, versionIndex }] }`.

### `POST /workflows/:id/definition-revert`

Replaces the current `workflowDefinition` with the value at `workflowDefinitionHistory[versionIndex]`. The current value is pushed onto history before the swap so the revert itself is recoverable.

Body: `{ versionIndex: number }`. Returns the updated workflow.

**Constraints:**

- `versionIndex` is bounds-checked against history length (out-of-range returns 400)
- Optimistic locking via `updatedAt` in the WHERE clause prevents concurrent reverts
- History is capped at 50 entries (oldest trimmed first)
- The target definition is validated against the current schema — old incompatible definitions may be rejected
- Audit-logged via `logAdminAction`

### `GET /executions/:id`

Returns the execution row with a parsed `ExecutionTraceEntry[]`, step-attributed `costEntries`, and `currentRunningSteps[]`. Scoped to `session.user.id` — cross-user returns 404.

`currentRunningSteps: Array<{ stepId, label, stepType, startedAt, completedAt: string | null, turnCount }>` — one entry per step that's currently in flight, ordered by `startedAt` ascending. Sourced from the `AiWorkflowRunningStep` side table rather than scalar columns on `AiWorkflowExecution`, so a `parallel` step's fan-out surfaces every branch concurrently instead of last-writer-wins. Empty array on terminal status; otherwise zero or more entries (zero before the engine enters its first step, N during a parallel fan-out). `completedAt` is set on a parallel branch that finished before its siblings — the row stays alive (carrying the timestamp) until the whole batch settles, so the detail view can render the branch as completed with a greyed "waiting for siblings" segment on its timeline bar; null on still-running branches and on sequential rows. `turnCount` is the number of multi-turn checkpoint writes recorded for that step — always 0 for single-shot step types, grows for `agent_call` / `orchestrator` / `reflect` as the model fires more iterations. The detail view renders it as a "N turns" indicator so long agent calls show forward progress rather than looking frozen.

### `GET /executions/:id/live`

Same auth/ownership/rate-limit posture as `/status`, but returns everything the execution detail page needs for fast polling in one round-trip. Designed for ~1 s cadence — the page's live-poll hook hits this endpoint while non-terminal, pauses on `document.hidden`, and exponential-backs off on `APIClientError` failures.

```jsonc
{
  "snapshot": {
    /* id, status, currentStep, errorMessage, tokens, cost, dates — same shape as /status */
  },
  "trace": [/* persisted ExecutionTraceEntry[] */],
  "costEntries": [/* per-LLM-call cost rows keyed by stepId */],
  "currentRunningSteps": [
    {
      "stepId": "analyse_chat",
      "label": "Analyse chat models",
      "stepType": "llm_call",
      "startedAt": "2026-05-19T15:11:40.573Z",
      "completedAt": null, // set when a parallel branch finishes before its siblings
      "turnCount": 0,
    },
    // During a `parallel` step's fan-out, one entry per branch — branches
    // that finished early carry a non-null `completedAt` until the batch
    // settles, so the timeline can render their wait segment.
  ],
}
```

`currentRunningSteps` follows the same shape rule as `/executions/:id`. Empty array on terminal status.

### `POST /executions/:id/approve`

Approves a `paused_for_approval` execution. Body: `{ notes?: string, approvalPayload?: object }`. The execution resumes from the approval step (status → `pending`, awaiting trace entry → `completed`). Non-paused executions return 400. Concurrent races return 409.

Scoped to `session.user.id` OR approver delegation — if the caller's ID is in the `approverUserIds` list from the trace's `awaiting_approval` output entry, access is allowed even if they don't own the execution. Non-authorized users get 404 (not 403).

Delegates to shared `executeApproval()` in `lib/orchestration/approval-actions.ts`.

### `POST /executions/:id/reject`

Rejects a `paused_for_approval` execution with a required reason. Sets status to `cancelled`, `errorMessage` to `"Rejected: <reason>"`, and `completedAt` to now. Non-paused executions return 400. Corrupted execution traces (missing `awaiting_approval` entry) return 400. Concurrent races return 409.

```jsonc
// Request
{ "reason": "Does not meet compliance requirements" }

// Response
{ "success": true, "data": { "success": true, "executionId": "<cuid>" } }
```

Same ownership + approver scoping as approve. Delegates to shared `executeRejection()` in `lib/orchestration/approval-actions.ts`.

### `POST /executions/:id/cancel`

Cancels a `running` or `paused_for_approval` execution. Sets status to `cancelled` and records `completedAt`. The engine polls execution status between steps and stops when it sees `cancelled`.

Scoped to `session.user.id` — cross-user returns 404. Non-cancellable statuses return 400. Delegated approvers (listed in the step's `approverUserIds`) can cancel `paused_for_approval` executions they are authorised for, but not `running` executions. Concurrent status changes return 409.

Response: `{ success: true, executionId }`

### `POST /executions/:id/retry-step`

Prepares a failed execution for retry from a specific step. Truncates the trace at the failed step, recalculates token/cost totals from remaining entries, and resets the execution status to `pending` (not `running` — signals "ready to resume but no engine attached yet").

```jsonc
// Request
{ "stepId": "step-3" }

// Response
{
  "success": true,
  "data": {
    "success": true,
    "executionId": "<cuid>",
    "retryStepId": "step-3",
    "workflowId": "<cuid>"
  }
}
```

After this call, the client reconnects via `POST /workflows/:workflowId/execute?resumeFromExecutionId=<executionId>` to resume streaming from the failed step.

Guards: execution must be `failed`, `stepId` must reference a failed step in the trace, and the caller must be able to see the run (`adminCanViewExecution` — their own, or system-owned).

### `POST /executions/:id/rerun`

Re-run a previously-executed workflow against either its current published version or a caller-specified version, carrying the original execution's `inputData` and `budgetLimitUsd` forward. The new execution row carries `parentExecutionId` pointing at the original, which the admin detail view renders as a "Re-run of execution X" breadcrumb.

```jsonc
// Request — every field optional
{
  "versionId": "<workflow-version-cuid>", // defaults to publishedVersionId
  "budgetLimitUsd": 5.0, // defaults to original's budget
  "resendReply": true, // let a re-run of a COMPLETED run reply to the person again (t-770)
}

// Response: SSE stream of ExecutionEvent
// (first event: workflow_started with the new executionId)
```

The response is an SSE stream — clients capture the new `executionId` from the first `workflow_started` event and navigate to `/admin/orchestration/executions/<newId>` to follow the run via the standard live-poll path. See `audit-models-dialog.tsx` for the detached-drain pattern (don't abort the fetch on close, or the engine aborts mid-run).

Guards: execution must belong to `session.user.id` (cross-user returns 404 to avoid existence leaks). `versionId`, when provided, must belong to the original workflow — cross-workflow pins return 400 with a typed `ValidationError`. `prepareWorkflowExecution` then runs structural + semantic validation on the chosen version's snapshot before the engine starts.

Side effects: every capability dispatch, notification, and external call in the workflow re-fires. The admin UI dialog (`<RerunExecutionDialog>`) surfaces this explicitly in the confirmation body.

**Replying to the person who wrote in** (t-770). An execution an inbound message started carries `replyConversationId`, the only conversation `send_message_to_channel` lets it send to. A re-run gets it only when the request sets `resendReply: true` (the dialog's "Send the reply to the person again" checkbox, offered unticked for any such run) and the original has finished (completed, failed or cancelled). Without it the re-run texts nobody, whatever the original's outcome: a run can send and then fail, or complete without sending, and Sunrise records only that a provider accepted a message, not that it arrived. A run still in flight would reply itself when it resumes, so its re-run never gets it.

### `GET /approvals/history`

Past approval decisions, flattened from `human_approval` trace entries to one row per decision. Each row carries the execution, workflow, step, decision (`approved` / `rejected`), the medium (`admin` / `token-external` / `token-chat` / `token-embed` / `unknown`), resolved approver name (when medium is `admin` and the user still exists), notes / reason, ask/decide timestamps, and the wait duration.

Query parameters: `page`, `limit`, `decision`, `medium`, `q` (text search over workflow / step / approver), `dateFrom`, `dateTo`, and `format=csv` for CSV export (otherwise JSON).

CSV mode streams `text/csv` with a date-stamped filename header — the admin UI's history table consumes it via `URL.createObjectURL` for download. Scoped by `executionVisibilityWhere`, like the executions list: decisions on the caller's own runs and, where the policy permits ownerless reads (every admin, on a default install), on scheduled and inbound runs nobody owns. Decisions on another admin's run stay out, including one the caller was named as approver on. A named approver can act on such a run but not find it on the read surfaces (see above). The query reads only runs whose trace holds a `human_approval` step, newest first, up to 1000.

---

## Chat (streaming)

### `POST /chat/stream`

Streams a single chat turn as **Server-Sent Events** (`text/event-stream`). Request body is validated by `chatStreamRequestSchema`:

```jsonc
{
  "agentSlug": "<slug>",
  "message": "User message text",
  "conversationId": "<cuid>", // optional — creates new conversation when absent
  "entityContext": {/* optional — record of string → unknown */},
}
```

Response headers:

```
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

#### Event contract

Each event is framed as:

```
event: <type>
data: <json>

```

`ChatEvent` union (from `types/orchestration.ts:191-197`):

| `type`               | `data` shape                                                                             | Meaning                                                              |
| -------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `start`              | `{ conversationId, messageId }`                                                          | First event — conversation is ready and the assistant turn has begun |
| `content`            | `{ delta: string }`                                                                      | Incremental assistant text                                           |
| `status`             | `{ message: string }`                                                                    | Human-readable progress indicator                                    |
| `capability_result`  | `{ capabilitySlug: string, result: unknown }`                                            | A single tool call completed — mid-stream                            |
| `capability_results` | `{ results: { capabilitySlug: string, result: unknown }[] }`                             | Batch of parallel tool calls completed — mid-stream                  |
| `warning`            | `{ code, message }`                                                                      | Non-terminal warning (e.g. budget at 80%) — stream continues         |
| `content_reset`      | `{}`                                                                                     | Provider fallback — client must clear buffered content and restart   |
| `done`               | `{ tokenUsage: { inputTokens, outputTokens, totalTokens }, costUsd, provider?, model? }` | Terminal success frame                                               |
| `error`              | `{ code, message }`                                                                      | Terminal error frame                                                 |

Plus periodic keepalive comment frames (`: keepalive\n\n`) every 15 000 ms — comments are ignored by `EventSource` and standard SSE clients.

#### Error sanitization

The chat handler's catch-all emits `{ type: 'error', code: 'internal_error', message: 'An unexpected error occurred' }`. **Raw `err.message` is never forwarded.** Detailed errors are logged server-side via `logger.error`. The SSE bridge layer (`lib/api/sse.ts`) sanitizes again as defense-in-depth: if the source iterable throws, the bridge emits `{ code: 'stream_error', message: 'Stream terminated unexpectedly' }` instead of the raw error.

For the richer error taxonomy (`agent_not_found`, `conversation_not_found`, `budget_exceeded`, `tool_loop_cap`), the handler yields a typed `error` event rather than throwing — those pass through verbatim because they are data, not exceptions.

#### Reconnection

**There is no `Last-Event-ID` support.** If the connection drops, clients re-`POST` to start a new stream. The `conversationId` in the `start` frame is stable, so reconnecting against the same conversation is well-defined.

#### Cancellation

The bridge honours `AbortSignal` — clients that close the `ReadableStream` trigger cancellation of the upstream iterable and stop the keepalive timer. `fetch` + `AbortController` works as expected.

#### curl

```bash
curl -N -X POST /api/v1/admin/orchestration/chat/stream \
  -H 'Content-Type: application/json' \
  -d '{"agentSlug":"<slug>","message":"Hello"}'
```

`-N` disables buffering so frames arrive live.

#### JavaScript client (`ReadableStream`)

```ts
const res = await fetch('/api/v1/admin/orchestration/chat/stream', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ agentSlug, message }),
  signal: controller.signal,
});

const reader = res.body!.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });

  // Split on `\n\n` — one event per frame.
  let idx: number;
  while ((idx = buffer.indexOf('\n\n')) !== -1) {
    const raw = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 2);
    if (raw.startsWith(': ')) continue; // keepalive comment

    const typeLine = raw.match(/^event: (.+)$/m);
    const dataLine = raw.match(/^data: (.+)$/m);
    if (!typeLine || !dataLine) continue;

    const type = typeLine[1];
    const data = JSON.parse(dataLine[1]);
    handleEvent(type, data);
  }
}
```

`EventSource` is not usable here because `EventSource` cannot send a `POST` body.

### `POST /chat/transcribe`

Speech-to-text upload. Accepts a multipart/form-data body, returns the transcribed text plus the audio duration so the chat surface can populate its input field.

**Auth:** Admin session.
**Rate limit:** `audioLimiter` (10 req/min, keyed by `audio:user:${userId}`).
**Runtime:** `nodejs` with `maxDuration = 60`.

**Form fields:**

| Field      | Type     | Required | Notes                                                                               |
| ---------- | -------- | -------- | ----------------------------------------------------------------------------------- |
| `audio`    | `File`   | yes      | Audio bytes. Max 25 MB. MIME must start with one of `audio/{webm,mp4,mpeg,wav,ogg}` |
| `agentId`  | `string` | yes      | Agent the transcript is destined for (gates the per-agent voice toggle)             |
| `language` | `string` | no       | ISO 639-1 hint (e.g. `en`, `es`); helps Whisper short-circuit auto-detect           |

**Success:** `200 { success: true, data: { text, durationMs, language? } }`.

**Error envelope codes:**

- `MISSING_AUDIO` (400) — no `audio` field in the body.
- `AUDIO_EMPTY` (400) — zero-byte audio.
- `AUDIO_TOO_LARGE` (413) — exceeds the 25 MB cap. Fires either pre-parse from the `Content-Length` header (heap protection) or post-parse from the file size check.
- `AUDIO_INVALID_TYPE` (415) — MIME not in the allowlist.
- `MISSING_AGENT_ID` (400) — `agentId` field absent.
- `INVALID_LANGUAGE` (400) — language hint doesn't match the ISO 639-1 pattern.
- `VOICE_DISABLED` (403) — per-agent toggle off, or org-wide kill switch off.
- `NOT_FOUND` (404) — agent doesn't exist or is inactive.
- `NO_AUDIO_PROVIDER` (503) — no `AiProviderModel` row with the `'audio'` capability.
- `TRANSCRIPTION_FAILED` (502) — provider raised. Sanitised; check server logs.

**Behaviour:** writes a `CostOperation = 'transcription'` row to `AiCostLog` tagged to the agent (per-minute pricing via `WHISPER_USD_PER_MINUTE * durationMs / 60_000`; `metadata.durationMs` set). Audio bytes are not persisted — the route handler is asserted by `tests/integration/api/v1/admin/orchestration/chat.transcribe.test.ts` to never call any AiMessage / AiConversation / AiKnowledge write.

**Platform body-size caveat:** the 25 MB cap is Sunrise's server-side limit. Vercel deployments (Hobby and default Pro) reject bodies over **4.5 MB** at the edge before the route runs. Self-hosted Node / Docker get the full 25 MB. See `.context/orchestration/embed.md#platform-body-size-limits` for the platform comparison.

```bash
curl -X POST /api/v1/admin/orchestration/chat/transcribe \
  -H "Cookie: session=..." \
  -F "audio=@voice.webm;type=audio/webm" \
  -F "agentId=cmjbv4i3x0..."
```

### Image and PDF attachments on `POST /chat/stream`

Image and PDF inputs share the streaming-chat endpoint rather than getting their own route. Attachments ride in the request body as `chatAttachmentsArraySchema` entries (`{ name, mediaType, data }`, base64-encoded). Three error codes specific to attachments can surface; magic-byte and rate-limit failures arrive as regular HTTP errors before SSE begins, while capability and toggle failures arrive as SSE `error` events.

**Pre-stream HTTP errors** (returned via `errorResponse`):

- `IMAGE_INVALID_TYPE` (415) — magic-byte validation rejected an `image/*` or `application/pdf` attachment. Body claims a MIME the bytes don't match. Both admin and consumer routes check this in front of `streamChat`.
- 429 with rate-limit headers — `imageLimiter` exceeded (20 attachment-bearing requests / minute / user, keyed `image:user:${userId}`).

**SSE error events** (terminal — emitted by `streaming-handler.ts`):

- `IMAGE_DISABLED` — `agent.enableImageInput=false`, or `AiOrchestrationSettings.imageInputGloballyEnabled=false`.
- `PDF_DISABLED` — `agent.enableDocumentInput=false`, or `AiOrchestrationSettings.documentInputGloballyEnabled=false`, and the turn carries an attachment that is not an image: a PDF, or a text, CSV, markdown or DOCX file.
- `IMAGE_NOT_SUPPORTED` — resolved chat model lacks the `'vision'` capability. Map: switch model.
- `PDF_NOT_SUPPORTED` — resolved chat model lacks the `'documents'` capability. Map: switch to a model that carries `'documents'` (check the provider-models matrix).

**Behaviour:** when at least one image or PDF passes the gates, a single `CostOperation = 'vision'` row is written to `AiCostLog` tagged to the agent with `metadata.imageCount` / `metadata.pdfCount`. Per-token chat cost rolls up under separate `chat` rows. Attachment bytes are not persisted — the chat handler only stores the user's text plus the assistant's response.

---

## Knowledge Base

### `POST /knowledge/search`

Hybrid vector + keyword search via pgvector. Body: `{ query: string, filters?: { documentId?, chunkType? }, limit?, threshold? }` (`knowledgeSearchSchema`). **POST, not GET** — the filter payload can contain arbitrary text and we avoid query bodies in URL logs.

### `GET /knowledge/patterns/:number`

Returns every chunk tagged with the given design pattern number, in source order. `404` when no chunks exist.

### `GET /knowledge/documents`

Paginated document list. Query: `page`, `limit`, `status`, `scope` (`system` | `app` | `agent`), `q` (`listDocumentsQuerySchema`). `q` is a case-insensitive `OR` across `name` and `fileName`. The Knowledge manage tab drives all four query params from its toolbar (search box, status select, pagination, parent scope segmented control).

Each row carries `tags: Array<{ id, slug, name }>` (the document's applied taxonomy), `distinctKeywordCount` (BM25 keyword count rolled up across chunks), and `agentCount` — the count of active agents that can search this document. `agentCount` is computed via a single raw-SQL `UNION` over the four access paths (full-mode agents, restricted-mode + direct grant, restricted-mode + shared-tag grant, restricted-mode + `scope = 'system'`) and matches the per-document agent list at `/knowledge/documents/:id/agents`.

### `GET /knowledge/documents/:id/agents`

List active agents that can search a specific document, with the path granting access. Mirrors the runtime resolver in `lib/orchestration/knowledge/resolveAgentDocumentAccess.ts`:

| Path                                       | When                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------- |
| `{ kind: 'full' }`                         | Agent has `knowledgeAccessMode = 'full'` (sees every document)        |
| `{ kind: 'direct' }`                       | Restricted agent with a direct doc grant (`AiAgentKnowledgeDocument`) |
| `{ kind: 'tag', tagId, tagName, tagSlug }` | Restricted agent granted a tag that this document also carries        |
| `{ kind: 'system' }`                       | Restricted agent + `document.scope = 'system'`                        |

One agent can have multiple paths; the response surfaces all of them so the operator can spot redundant grants. Inactive / soft-deleted agents are excluded. Sorted alphabetically by agent name. Response: `{ agents: DocumentAgentRow[], documentScope: string }`. Used by the Knowledge → Manage tab's "Uses" column modal (`DocumentAgentsModal`).

### `POST /knowledge/documents`

**Multipart upload.** Critical contract:

| Field        | Value                                                                               |
| ------------ | ----------------------------------------------------------------------------------- |
| Content-Type | `multipart/form-data`                                                               |
| Form field   | `file` (required)                                                                   |
| Form field   | `category` (optional — overrides any in-document `<!-- metadata: category=... -->`) |
| Max size     | **50 MB** (`MAX_UPLOAD_BYTES` in the route)                                         |
| Extensions   | **`.md`, `.markdown`, `.txt`, `.pdf`, `.docx`, `.epub`** (case-insensitive)         |
| MIME type    | Advisory only — the extension is the load-bearing check                             |

PDF uploads go through a preview flow (`requiresConfirmation: true`) where extracted text is returned for user confirmation before chunking. EPUB and DOCX are parsed via dedicated parsers. Do not `POST` with `application/json`; the route only accepts multipart.

Returns `201` with the created `AiKnowledgeDocument`. Files over 50 MB → `413 FILE_TOO_LARGE`. Disallowed extension → `400 INVALID_FILE_TYPE`.

### `GET / DELETE /knowledge/documents/:id`

Read / delete. Chunks cascade via the FK relation.

### `GET /knowledge/documents/:id/download`

Returns the document's text as a `text/markdown` attachment named after its
slug. Which text exists depends on lifecycle stage:

| Status           | `cleaned`          | `original`         | `chunks`                |
| ---------------- | ------------------ | ------------------ | ----------------------- |
| `pending_review` | —                  | extracted PDF text | —                       |
| `cleaning`       | `processedContent` | `originalContent`  | —                       |
| `ready`          | —                  | —                  | rebuilt from chunk rows |

`originalContent` and `processedContent` are **both cleared on finalise** to
reclaim storage — a cleanup document otherwise holds two full copies of itself
forever — so for a finished document the chunk rows are the only surviving copy
of the text. `rebuildTextFromChunks`
(`lib/orchestration/knowledge/document-text.ts`) orders them by
`AiKnowledgeChunk.position`, each chunk's place in the document, written when
the chunks are (t-1106). Neither `chunkKey` order works for a whole document:
the lexicographic sort used everywhere else puts `-10` before `-2`, and the
numeric `-N` suffix restarts in each section. A document whose rows predate
`position` falls back to `sortByKeySections`: each section's chunks together in
numeric order, sections in slug order, since their true order was never stored.
Re-chunking writes every row's position: in true order when the document still
holds `metadata.rawContent`, otherwise in the order a download of the old rows
shows.

The rebuild is the **ingested** text, not the source file — the chunker can
drop a fragment that fits no chunk, which is what the Coverage column reports.
The UI labels it "Download text (from chunks)" for that reason.

Omitting `variant` takes the best available (cleaned → original → chunks). The
variant actually served comes back in `X-Document-Variant`. A variant with no
text 404s with `NO_TEXT_AVAILABLE` and reports both the variant and the
document's status, since the two together explain the emptiness.

### `POST /knowledge/documents/:id/rechunk`

Re-runs the chunker + embedder. Blocked with `409 CONFLICT` when the document is already in `status: 'processing'` to prevent races.

### `POST /knowledge/seed`

**Phase 1** of the two-phase seeder. Inserts all chunks from the canonical `chunks.json` with `embedding = null` and sets the document status to `ready`. The Learning Patterns UI works immediately because it reads chunks directly — no embeddings needed. Returns `{ seeded: true }`. Idempotent: skips if the document already exists. If a previous attempt left a `failed` record, it is cleaned up and re-seeded. Safe to call on every deploy.

Knowledge documents are **global, not per-user**. `uploadedBy` is recorded for audit but is not a scope boundary.

### `POST /knowledge/embed`

**Phase 2** of the two-phase seeder. Finds all chunks where `embedding IS NULL`, batches them through the configured embedding provider, and writes vectors back. Returns `{ processed, total, alreadyEmbedded }`. Can be called repeatedly — only processes chunks that still need embeddings. Requires an active embedding provider (OpenAI API key or local provider like Ollama).

### `POST /knowledge/documents/:id/retry`

Retries a failed document ingestion. Only works on documents with `status: 'failed'`. Resets the document to `pending`, clears the error, and re-runs the chunker pipeline via `rechunkDocument()`.

Non-failed documents return `409 CONFLICT`.

### `GET /knowledge/graph`

Builds a hierarchical node/link graph for the knowledge base: central KB node, document nodes, and chunk nodes (if total chunks < 500). Query: `scope=system|app` (optional), `view=structure|embedded` (default: `structure`).

Response: `{ nodes, links, categories, stats: { documentCount, completedCount, chunkCount, totalTokens } }`. Each node has `id`, `name`, `type`, `value`, `category`, `metadata`. The `embedded` view filters to documents/chunks with embeddings.

### `GET /knowledge/embeddings`

Returns chunk metadata plus a 2D UMAP projection of each chunk's 1,536-dimension embedding vector. Drives the **Embedding space** view in the admin Visualize tab — points cluster by semantic similarity (UMAP preserves local-neighbour structure during the dimensionality reduction).

**Why server-side UMAP, not client-side.** Each chunk's raw embedding is a 1,536-dim Float64; shipping 1,000 chunks would push ~12 MB of JSON to the browser. Running UMAP server-side and returning two floats per chunk drops the payload by ~99 % while still letting the browser render the scatter plot.

**Stability.** UMAP is non-deterministic by default. The route passes a seeded PRNG (mulberry32) to the algorithm so successive requests against the same dataset produce the same coordinates — without that, every refresh would shuffle the cluster positions and break the user's spatial memory.

**Query params:**

- `scope` (optional): `system` | `app`
- `limit` (optional, default `2000`, max `5000`): cap on returned chunks. When the embedded chunk count exceeds this, the route samples uniformly (every `ceil(totalEmbedded / limit)`-th chunk by id ordering) and sets `stats.truncated: true`.
- `nNeighbors` (optional, default `15`): UMAP's `nNeighbors` parameter. Clamped to `(totalPoints - 1)` if too high for the dataset size.

**Response:**

```jsonc
{
  "success": true,
  "data": {
    "chunks": [
      {
        "id": "chunk-...",
        "documentId": "doc-...",
        "documentName": "HCE Studio Whitepaper",
        "documentStatus": "ready",
        "chunkType": "text",
        "patternName": null,
        "section": "A Human-Centric Venture Studio Entity Exploring …",
        "estimatedTokens": 794,
        "contentPreview": "A Human-Centric …", // first 240 chars
        "embeddingModel": "voyage-3",
        "embeddingProvider": "voyage",
        "embeddedAt": "2026-05-10T22:00:00.000Z",
        "x": 1.234, // UMAP-projected
        "y": -0.567, // UMAP-projected
      },
    ],
    "stats": {
      "totalEmbedded": 38,
      "returned": 38,
      "truncated": false,
      "droppedMalformed": 0, // rows whose pgvector text couldn't be parsed
      "projectable": true, // false if `returned < minUsefulPoints`
      "maxChunks": 2000,
      "minUsefulPoints": 10, // below this, UMAP can't produce a meaningful layout
    },
  },
}
```

**Edge cases.** Below `minUsefulPoints` (10) chunks, the route returns the chunks with `x: 0, y: 0` and `stats.projectable: false` — UMAP is skipped because the percentile of one or two adjacent-distance pairs is meaningless. Reads the pgvector column via raw SQL (the `Unsupported("vector")` Prisma type can't be selected via the typed client). The column holds vectors of any width (§132 t-1251), and UMAP cannot compare vectors of different lengths, so only the most common width in scope is projected: `stats.dimension` names it and `stats.otherWidthsOmitted` counts the embedded chunks left out. Malformed vector rows are dropped defensively, logged with `logger.warn`, and counted in `stats.droppedMalformed` — one bad row never blocks the rest of the projection.

**Auth:** `withAdminAuth` + `adminLimiter` (UMAP compute is non-trivial — a request per few seconds is fine, hammering it isn't).

### `GET /knowledge/embedding-status`

Lightweight status endpoint returning `{ total, embedded, pending, hasActiveProvider, providerState, providerIsLocal, providerSetupMessage }`. Used by the Knowledge Base, Advisor, and Quiz UI to show an embedding coverage banner when search is partially available.

---

## Embedding Models

### `GET /embedding-models`

Returns a curated, static list of embedding models from the registry at `lib/orchestration/llm/embedding-models.ts`. No database queries — purely informational.

**Query params (all optional boolean):**

| Param                  | Effect                                                |
| ---------------------- | ----------------------------------------------------- |
| `schemaCompatibleOnly` | Only models that can output 1536-dim vectors          |
| `hasFreeTier`          | Only models with a free tier                          |
| `local`                | `true` = local only, `false` = cloud only, omit = all |

**Response:** `{ success: true, data: EmbeddingModelInfo[] }` — each entry has `id`, `name`, `provider`, `model`, `dimensions`, `schemaCompatible`, `costPerMillionTokens`, `hasFreeTier`, `local`, `quality`, `strengths`, `setup`.

Used by the "Compare embedding providers" modal on the Knowledge Base page.

---

## Conversations

**Conversation endpoints are consent-gated.** Read access (list / detail / messages / provenance / provenance.md) is granted on one of three bases: the caller owns the conversation (`'owner'`), the owner has created an active `AiConversationShare` (`'shared'` — see the [consumer share endpoints](#consumer-chat-share-routes) below), or nobody owns it (`'system'` — an inbound thread). Anything else → 404 (never 403 — we don't confirm existence). Mutations (PATCH / DELETE) accept `'owner'` and `'system'` but never `'shared'`: a share grants view consent, not write-or-destroy consent, while a system-owned thread has no owner whose consent could be violated — and deleting it is the only erasure path open to the person who sent the messages. The bulk export endpoint remains `'owner'`-only; bulk-sharing is a privacy footgun, and the per-conversation provenance route covers the cross-user audit-export case with per-access logging.

The shared authorization helper is `adminCanViewConversation` at [`lib/orchestration/access/conversation-access.ts`](../../lib/orchestration/access/conversation-access.ts). Every access that isn't `'owner'` writes an `AiAdminAuditLog` row via `logConversationAccess` with `accessBasis` + `conversationOwnerId` so compliance can query "which conversations that weren't theirs did admin X view this month?".

### `GET /conversations`

Paginated list of the caller's conversations **plus conversations actively shared with admins and system-owned inbound threads**. Query: `page`, `limit`, `agentId`, `isActive`, `q`, `messageSearch` (`listConversationsQuerySchema`). The visibility clause comes from `conversationVisibilityWhere(session)` — `OR: [{userId: caller}, {userId: null}, {share: active}]`, with the middle arm present only where the authorization policy permits an unattributed read; filters are AND'd alongside. The detail route derives the same three arms from the same answer, so the list and the rows it links to cannot disagree.

### `DELETE /conversations/:id`

Owner or system-owned. Gated by `adminCanViewConversation`; a `'shared'` basis is refused, so missing, another admin's, or merely-shared → `404`. Messages cascade. PATCH follows the same posture. Deleting a system-owned thread writes a `conversation.deleted` audit row. **Note this is a read predicate gating a write**, deliberately — there is no separate write question for ownerless rows (`lib/auth/orphan-reads.ts` says why). A fork whose policy refuses a caller unattributed reads refuses them this route too, so the policy must admit _some_ principal to ownerless conversations or the per-thread erasure route — the only one a data subject with no account has — is closed to everyone; `checkOwnerlessReachability` reports exactly that.

### `GET /conversations/:id/messages`

Paginated. Consent-gated via `adminCanViewConversation` — owner OR active share. Shared-basis reads write an audit row with `action: 'conversation.messages_viewed'` + `accessBasis: 'shared'` + `conversationOwnerId`.

### `GET /conversations/:id/provenance`

Returns the typed `MessageProvenance` bundle for every message in the conversation, alongside the five scalar version pins per message (`agentVersionId`, `workflowExecutionId`, `workflowVersionId`, `modelId`, `providerSlug`) and conversation-level metadata. Admin-only, rate-limited (`adminLimiter`), ownership-scoped. Persisted provenance JSON is validated via `messageProvenanceSchema.safeParse` before returning; malformed rows surface as `provenance: null` so the caller's UI degrades gracefully.

Response shape:

```jsonc
{
  "success": true,
  "data": {
    "conversation": {
      "id": "...",
      "title": "...",
      "userId": "...",
      "agentId": "...",
      "agentSlug": "...",
      "agentName": "...",
      "isActive": true,
      "createdAt": "...",
      "updatedAt": "..."
    },
    "messages": [
      {
        "id": "...",
        "role": "assistant",
        "content": "...",
        "capabilitySlug": null,
        "toolCallId": null,
        "createdAt": "...",
        "agentVersionId": null,
        "workflowExecutionId": null,
        "workflowVersionId": null,
        "modelId": "claude-sonnet-4-6",
        "providerSlug": "anthropic",
        "provenance": {
          "citations": [...],          // KB chunks with contentHash
          "workflowSources": [...],    // from run_workflow terminal step
          "capabilityCalls": [...]     // every dispatch (always-on)
        }
      }
    ]
  }
}
```

### `GET /conversations/:id/provenance.md`

Deterministic Markdown rendering of the same bundle, served as `Content-Type: text/markdown; charset=utf-8` with `Content-Disposition: attachment; filename="conversation-<id>-provenance.md"` and `Cache-Control: no-store`. The renderer (`renderConversationMarkdown` at [`lib/orchestration/trace/render-conversation-markdown.ts`](../../lib/orchestration/trace/render-conversation-markdown.ts)) emits HTML-ready GitHub-flavoured Markdown — same conversation produces byte-identical output modulo the footer timestamp.

Reserved: `/conversations/:id/provenance.pdf` — not built. The renderer's HTML-ready output lets a future Gotenberg adapter slot in as a thin downstream wrapper once that infrastructure is provisioned.

See [`provenance.md`](../orchestration/provenance.md#message-level-provenance) for the message-level audit substrate this serves.

### `POST /conversations/clear`

Bulk delete by filter. Body validated by `clearConversationsBodySchema`:

```jsonc
{ "olderThan": "2025-01-01T00:00:00Z" }                      // caller's own
{ "agentId": "<cuid>" }                                       // caller's own
{ "agentId": "<cuid>", "userId": "<cuid>" }                  // target that user
{ "olderThan": "2025-01-01T00:00:00Z", "allUsers": true }    // all users, narrowed by date
```

**At least one of `olderThan` or `agentId` is required** — a Zod `.refine()` rejects empty bodies and `allUsers: true` alone. This is deliberate: an empty-body or unscoped "delete everything" call is a common tooling mistake; the schema makes it impossible.

Scope:

- default → caller's own conversations (`userId = session.user.id`)
- `userId` → a specific user
- `allUsers: true` → across all users (mutually exclusive with `userId`), **plus the threads nobody owns** — inbound SMS / email / Slack conversations, `userId = null` — where the authorization policy permits this caller an unattributed read of conversations. A default install does; a fork's narrowing policy may not, in which case those rows are left in place (`where.userId = { not: null }`) exactly as they are absent from that caller's list — other users' owned rows stay in `allUsers` whatever the policy says, as before; only the ownerless arm is policy-gated — and both the route log and the `conversation.bulk_clear` audit row carry `ownerlessExcluded: true`. That is the same rule `DELETE /conversations/:id` applies to one thread; the two used to disagree (t-691).

Cross-user deletions emit an `AiAdminAuditLog` entry (`conversation.bulk_clear`). Returns `{ deletedCount }`.

---

## Consumer chat — share routes

End-user mechanism for granting cross-user conversation access to admins. The owner controls the share / revoke lifecycle on their own conversations; without an active share, admins see only their own conversations.

These endpoints exist on the consumer chat namespace (`/api/v1/chat/conversations/...`) — `withAuth` (not admin-only), rate-limited via `apiLimiter`. Downstream apps that consume Sunrise build the "Share with support" UI against these routes; Sunrise itself ships only the API.

### `POST /api/v1/chat/conversations/:id/share`

Grant cross-user admin access to a conversation owned by the caller. Body (`shareConversationSchema`):

```jsonc
{
  "reason": "Customer complaint about refund #4421", // optional, ≤500 chars
  "expiresInDays": 7, // optional, 1–90, defaults to 7
}
```

POST with an empty body is permitted and creates a default 7-day share.

Behaviour:

- **Owner-only.** `findFirst({ id, userId: session.user.id })` — cross-user → 404.
- **Upsert.** One row per conversation. Re-sharing a previously-revoked conversation refreshes the existing row (clear `revokedAt`, set new `expiresAt`).
- Returns `{ shareId, conversationId, expiresAt }`.

### `DELETE /api/v1/chat/conversations/:id/share`

Revoke the conversation's active share. Owner-only. **Idempotent**: revoking a missing share or already-revoked share returns 200 with `{ revoked: false }`. Active revocation returns `{ revoked: true }`. Callers don't need to track share existence before calling.

### Future: compliance officer role

A separate `COMPLIANCE_OFFICER` role (deferred) will bypass the consent gate for documented legal-basis access. Every such access writes an audit row with a mandatory justification and triggers a user-facing notification. The current consent-gated model is the routine path; the compliance path is the named exception with stricter accountability.

---

## Costs

**Admin-global — not scoped to the caller.** `AiCostLog` has no user relation.

### `GET /costs`

Breakdown over a date range. Query (`costBreakdownQuerySchema`):

| Param      | Type                    | Required | Notes                    |
| ---------- | ----------------------- | -------- | ------------------------ |
| `agentId`  | CUID                    | no       | Restrict to one agent    |
| `dateFrom` | ISO date                | yes      | Inclusive, UTC midnight  |
| `dateTo`   | ISO date                | yes      | Inclusive, whole UTC day |
| `groupBy`  | `day \| agent \| model` | yes      |                          |

- `dateTo < dateFrom` → `400`
- Span > **366 days** → `400`

Response: `{ groupBy, rows: [{ key, label?, totalCostUsd, ownKeyCostUsd, inputTokens, outputTokens, count }], totals: { totalCostUsd, ownKeyCostUsd, inputTokens, outputTokens, count } }`. `ownKeyCostUsd` is the part of `totalCostUsd` on orgs' own AI keys (§137), billed to the org by the vendor.

### `GET /costs/summary`

Dashboard summary. Returns `{ totals: { today, week, month }, ownKey: { today, week, month }, byAgent: [...], byModel: [...], trend: [...30 UTC days], localSavings }`. `ownKey` is the part of each total on orgs' own AI keys (§137); the trend's `{ date, totalCostUsd, ownKeyCostUsd }` points split it the same way. `byModel` rows are `{ model, provider, monthSpend, ownKeyMonthSpend }` — the provider is required to resolve a model id that exists under more than one provider. Per-agent rows include `utilisation = monthSpend / monthlyBudgetUsd` (null when no budget is set).

`localSavings` is `{ usd, methodology, sampleSize, dateFrom, dateTo } | null`. `methodology` is currently always `tier_fallback` (the only reachable mode — local rows have local model ids, so there is never a direct hosted equivalent). The field is kept as a union to allow additional modes without a response-shape break. The whole value is `null` when `calculateLocalSavings()` errored — the rest of the summary still renders. See [`../admin/orchestration-costs.md` § Local savings methodology](../admin/orchestration-costs.md#local-savings-methodology) for the algorithm.

### `GET /costs/alerts`

Returns every agent with a `monthlyBudgetUsd` at or above 80% utilisation. Severity:

| Utilisation | Severity   |
| ----------- | ---------- |
| `< 0.8`     | _omitted_  |
| `0.8..<1.0` | `warning`  |
| `>= 1.0`    | `critical` |

Agents without a budget, or with `monthlyBudgetUsd <= 0`, are filtered out.

Also returns `globalCap: { cap, spent, exceeded }`, the install-wide monthly cap. `spent` is every org's spend, so it is `null` outside the install org. Org-tier (§111 t-812): an org OWNER/ADMIN gets their own org's agents and, of the cap, only `exceeded`; `cap` is `null` for them too, since it is the platform's budget setting.

### `GET /costs/orgs`

Each org's AI usage for one UTC calendar month (§110 t-790). Query: `period?` (`YYYY-MM`, year 1000 or later, defaults to the current month; any other shape → `400`) and `orgId?` (narrow to one org).

Returns `{ period, periodStart, periodEnd, orgs: [{ orgId, name, slug, status, totalCostUsd, inputTokens, outputTokens, count, monthlyBudgetUsd, utilisation }], detached, totals }`. `orgs` lists every org, highest spend first, zero-spend orgs included. `monthlyBudgetUsd` is the org's `quotas.monthlyBudgetUsd` (`null` when unset). `utilisation` is spend / cap, `null` with no cap or a cap of `0`. `detached` is `{ totalCostUsd, inputTokens, outputTokens, count }` for rows with no org, or `null` at `single` and when `orgId` is given. `totals` is every row in the month.

At `TENANCY_MODE=multi` only the install org, or an unbound admin API key, may call it: anyone else gets `403` with `details.reason: shared_settings_install_org_only`, because the answer is every tenant's spend. At `single` it returns one install-org row. See [`../admin/orchestration-costs.md` § Per-org usage](../admin/orchestration-costs.md#per-org-usage).

### `GET /agents/:id/budget`

Read-only budget status for a single agent: `{ withinBudget, spent, limit, remaining }`. Missing agent → `404`. Malformed id → `400`.

**There is no `PATCH /agents/:id/budget`.** Budget mutations go through `PATCH /agents/:id` via `updateAgentSchema.monthlyBudgetUsd`. A second mutation path would fork the audit trail.

### `GET /settings` / `PATCH /settings`

Singleton orchestration settings (`slug: 'global'`). Lazily upserted on first read. Admin-only, PATCH is rate-limited.

Body for PATCH (`updateOrchestrationSettingsSchema`):

```jsonc
{
  "defaultModels": {
    // Model pins: `provider::model` (§136 t-1068). A bare id is still accepted
    // and resolves to the registry's provider for it; embeddings take a bare id.
    "routing": "anthropic::claude-haiku-4-5",
    "chat": "anthropic::claude-sonnet-4-6",
    "reasoning": "anthropic::claude-opus-4-6",
    "embeddings": "text-embedding-3-small",
  },
  "globalMonthlyBudgetUsd": 500,
  "voiceInputGloballyEnabled": true,
}
```

**A save of `escalationConfig` is versioned** (§122 t-899). `GET` returns `escalationVersion`; a `PATCH` whose body carries `escalationConfig` must send it back as `If-Match` (not the response's `ETag` header, which covers the whole body and never matches), or it is refused with `428 PRECONDITION_REQUIRED`, and is refused with `412 STALE_RECORD` (nothing written) when the list changed since that read, an erasure included. A `PATCH` that does not write `escalationConfig` needs no `If-Match`. See [Saves of a record that moved on](../privacy/data-erasure.md#saves-of-a-record-that-moved-on-version-t-899).

**`orgProviderKeysEnabled`** is the switch for [organisations' own AI keys](../orchestration/llm-providers.md#organisations-own-keys) (§137 t-1044, default `false`). A `PATCH` turning it on (from off) while no sealed-secret master key is configured is refused with `400 VALIDATION_ERROR` (`details.field: 'orgProviderKeysEnabled'`); resending `true` when it is already on, and setting it to `false`, always succeed. `GET` also returns `orgsWithProviderKeys` (how many orgs hold a saved key, install-wide: what turning it off would refuse; `null` when it could not be counted, which never fails the read) and `sealedSecretKeyConfigured` (presence only).

At least one top-level field must be present. Every model id is validated against the in-memory registry — unknown ids return `400`. `defaultModels.embeddings` naming another model than the picked embedding model returns `409 EMBEDDING_MODEL_PICKED`, and nothing in that `PATCH` is saved. `globalMonthlyBudgetUsd` must be `null`, `0`, or a positive number ≤ 1,000,000.

`voiceInputGloballyEnabled` is the org-wide kill switch for the voice-input feature (default `true`). When `false`, every agent's `enableVoiceInput` flag is treated as off regardless of its own value: the mic surface disappears from admin chat / embed widgets and the transcribe endpoints reject with `VOICE_DISABLED`. Use this for incident response or compliance pause without editing each agent.

See [`../orchestration/admin-api.md` § Orchestration settings](../orchestration/admin-api.md#orchestration-settings-singleton) for enforcement semantics and [`../admin/orchestration-costs.md`](../admin/orchestration-costs.md) for the UI.

---

## Evaluations

**Scoped to `session.user.id`. Cross-user → 404.**

### `GET /evaluations`

Paginated list. Query (`listEvaluationsQuerySchema`): `page`, `limit`, `agentId`, `status` (`draft | in_progress | completed | archived`), `q` (title contains, case-insensitive).

### `POST /evaluations`

Create. Body (`createEvaluationSchema`):

```jsonc
{
  "agentId": "<cuid>",
  "title": "Support bot tone review",
  "description": "Sample of Q1 conversations",
  "metadata": { "sampleSize": 50 },
}
```

Returns `201` with the session in `status: 'draft'`. Agents are shared admin-wide, so any admin can create a session against any agent.

### `GET / PATCH /evaluations/:id`

Ownership-checked. Cross-user → `404`.

`PATCH` (`updateEvaluationSchema`) allows updating `title`, `description`, `status`, `metadata`. **`status: 'completed'` is explicitly rejected by the Zod schema** — completion must go through `/complete` for atomicity with the AI analysis. Empty update bodies are rejected by a `.refine()`.

### `GET /evaluations/:id/logs`

Cursor pagination. Query (`evaluationLogsQuerySchema`): `limit` (1..500, default 100), `before` (a positive integer `sequenceNumber` — rows with strictly smaller sequence numbers are returned). Ordered by `sequenceNumber` ascending. Ownership on the parent session; cross-user → `404`.

### `POST /evaluations/:id/complete`

**Synchronous POST**, not SSE. Runs an AI analysis of the session logs, scores every `ai_response` log against three named metrics (faithfulness, groundedness, relevance), updates the session to `completed`, and logs cost rows with `operation: 'evaluation'`.

- Logs are capped at **50** events for the analysis prompt and the scoring loop.
- Summary call: bounded at `temperature: 0.2`, `maxTokens: 1500`, `10 000 ms` timeout.
- Scoring call: independent judge model, configured via `EVALUATION_JUDGE_PROVIDER` / `EVALUATION_JUDGE_MODEL` (default to `EVALUATION_DEFAULT_PROVIDER` / `EVALUATION_DEFAULT_MODEL`, which default to `anthropic` / `claude-sonnet-4-6`).
- Deleted agent (`agentId: null`) → summary call falls back to `EVALUATION_DEFAULT_*`.
- Malformed JSON from the summary or judge → one retry with a stricter prompt. Second failure on the summary → sanitized `500`; second failure on the judge for a single log → that log is skipped (logged at warn) and the loop continues. **Raw LLM output is never forwarded.**
- Per-log judge errors are swallowed at warn — `metricSummary.scoredLogCount` reflects the successful subset.
- Wholesale scoring failure (e.g. judge provider unavailable) leaves the session `completed` with `metricSummary: null`.
- Two `AiCostLog` rows per completion: `metadata: { phase: 'summary' }` and `metadata: { phase: 'scoring', logsScored: N }`.
- See [`../orchestration/evaluation-metrics.md`](../orchestration/evaluation-metrics.md) for the rubric, persistence shape, and noisy-scores caveat below ~20 messages.

Response:

```jsonc
{
  "success": true,
  "data": {
    "session": {
      "sessionId": "cmj...",
      "status": "completed",
      "summary": "...",
      "improvementSuggestions": ["..."],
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
        "totalScoringCostUsd": 0.012,
      },
    },
  },
}
```

`metricSummary` is `null` when scoring failed wholesale or the session had no `ai_response` logs.

Error mapping:

| Status | When                                        |
| ------ | ------------------------------------------- |
| 404    | Session missing or cross-user               |
| 409    | Session already `completed`                 |
| 400    | Session has no logs                         |
| 500    | Sanitized — raw provider/LLM errors dropped |
| 429    | Rate limit (`adminLimiter`)                 |

### `POST /evaluations/:id/rescore`

Re-runs the named-metric scorer over an already-completed session. Useful after a knowledge-base update, prompt tweak, or judge-model swap.

- Gated on `status === 'completed'` — non-completed → `409 ConflictError`.
- Per-log scores overwrite in place; `metricSummary.scoredAt` advances; `totalScoringCostUsd` accumulates across runs.
- Same per-log error swallowing as `/complete` — one bad turn doesn't void the pass.
- Synchronous POST. Response shape: `{ session: { sessionId, metricSummary } }` — no summary regeneration.
- Rate-limited (`adminLimiter`).

Error mapping mirrors `/complete` except `409` here means "not completed yet" (rather than "already completed"):

| Status | When                                                                  |
| ------ | --------------------------------------------------------------------- |
| 404    | Session missing or cross-user                                         |
| 409    | Session is not `completed` (only completed sessions can be re-scored) |
| 400    | Session has no logs                                                   |
| 500    | Sanitized — raw provider/LLM errors dropped                           |
| 429    | Rate limit (`adminLimiter`)                                           |

### `GET /agents/:id/evaluation-trend`

Returns one trend point per completed evaluation session for the agent, scoped to the caller's user, sorted by `completedAt` ascending. Powers the per-agent quality chart on `/admin/orchestration/agents/[id]`.

```jsonc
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
        "scoredLogCount": 5,
      },
    ],
  },
}
```

Sessions whose `metricSummary` is `null` (scoring failed wholesale) are excluded. Returns an empty `points` array when the agent has no completed scored sessions.

| Status | When          |
| ------ | ------------- |
| 404    | Agent missing |
| 400    | Invalid CUID  |

---

## Quiz Scores

### `GET /quiz-scores`

Returns the caller's quiz scores (most recent first, max 50). Scores are stored as `AiEvaluationSession` records with `metadata.quizScore`.

Response: `{ success: true, data: [{ id, correct, total, completedAt }] }`

### `POST /quiz-scores`

Saves a quiz score. Body: `{ correct: number, total: number }`. Creates an `AiEvaluationSession` linked to the `quiz-master` agent with `status: 'completed'`.

Response (201): `{ success: true, data: { id, correct, total } }`

| Status | When                   |
| ------ | ---------------------- |
| 400    | Validation failure     |
| 401    | Unauthenticated        |
| 403    | Not admin              |
| 429    | Rate limit (POST only) |

---

## Webhooks

**Scoped to `session.user.id`.** Admins manage their own webhook subscriptions.

### `GET /webhooks`

Paginated list of the caller's webhook subscriptions. Query: `page`, `limit`, `isActive`.

### `POST /webhooks`

Create an event subscription. Channel-discriminated body:

- **Webhook channel** (default if `channel` is omitted):
  `{ channel?: "webhook", url: string, secret: string, events: string[], description?, isActive?, maxAttempts?, retryBackoffMs? }`.
  Secret is required (min 16 chars).
- **Email channel**:
  `{ channel: "email", emailAddress: string, events: string[], description?, isActive?, maxAttempts?, retryBackoffMs? }`.

`maxAttempts` 1–10 (default 3) and `retryBackoffMs` (each entry 1s–24h, length ≥ `maxAttempts - 1`) configure per-subscription retry behaviour for either channel. Returns `201` with the created subscription (secret is never returned in responses).

### `GET / PATCH / DELETE /webhooks/:id`

Standard CRUD for a single event subscription. Scoped to `session.user.id` — cross-user returns 404. `PATCH` body: `{ channel?, url?, secret?, emailAddress?, events?, description?, isActive?, maxAttempts?, retryBackoffMs? }`. Channel coherence is enforced: if the patch flips the row's channel, the destination field for the new channel must be present (either in the patch or already on the row). **`PATCH` is versioned** (§122 t-899): `GET` (and each row of `GET /webhooks`) carries `version` as a field (there is no `ETag` header); send it as `If-Match`. No `If-Match` → `428 PRECONDITION_REQUIRED`; a subscription changed since that read, an erasure included → `412 STALE_RECORD`, nothing written. `POST /webhooks` is not checked. See [Saves of a record that moved on](../privacy/data-erasure.md#saves-of-a-record-that-moved-on-version-t-899). `DELETE` is a hard delete of the subscription; its deliveries are kept, with `subscriptionId` set to null, as the record of where its events went (see [Where a delivery went](../admin/orchestration-webhooks.md#where-a-delivery-went)).

### `DELETE /webhooks/deliveries/:id`

Permanently delete a single webhook delivery row (typically used from the DLQ to discard a reviewed failure). Verifies the calling admin owns the parent subscription, or — when the subscription was deleted — that the authorization policy permits them an unattributed read (`webhookDelivery` kind; platform admins by default). Audit-logged as `webhook_delivery.delete`, naming the delivery's origin; an email-channel delivery's address is not written to the audit log.

### `GET /webhooks/dlq`

List exhausted deliveries across all subscriptions the calling admin owns, plus deliveries whose subscription was deleted where the authorization policy permits an unattributed read. Query: `page`, `pageSize`, `subscriptionId?`, `eventType?`, `since?` (ISO date), `until?` (ISO date). Always filtered to `status=exhausted` + that scope. Each row carries `destination` and `destinationFingerprint`; `subscription` is `{ id, description }`, or null for an orphan (it no longer includes the subscription's `url`, which can carry a credential).

### `GET /webhooks/dlq/stats`

Lightweight depth signal for the health dashboard. Returns `{ exhausted24h, exhaustedTotal, oldestExhaustedAt }` scoped to the caller's subscriptions and orphaned deliveries. Improvement #41 (health dashboard) will surface this.

### `POST /webhooks/dlq/replay`

Bulk re-dispatch of exhausted deliveries. Body is either `{ deliveryIds: string[] }` (max 500 entries) or `{ subscriptionId, before?: ISO date }` (replay all exhausted rows for a single subscription, optionally capped by `createdAt < before`). Loops the per-row `retryDelivery()` with concurrency cap 5. Rows not owned by the caller are silently skipped (a partial selection doesn't 403 the batch), and so are orphaned rows, which have nowhere to be sent, and rows an erasure stopped (t-793). Returns `{ replayed, skipped, deliveryIds }`. Audit-logged as `webhook_delivery.replay_batch`.

---

## Observability

### `GET /observability/dashboard-stats`

Aggregated metrics for the observability dashboard. Returns in a single batched query:

- `activeConversations` — count of active conversations for the caller
- `todayRequests` — cost log entries since UTC midnight
- `errorRate` — failed / total executions in last 24h (caller-scoped)
- `recentErrors` — last 5 failed executions with `id`, `errorMessage`, `workflowId`, `createdAt`
- `topCapabilities` — top 10 capabilities by invocation count: `[{ slug, count }]`

Supports `ETag` / `If-None-Match` for conditional GET (returns 304 when unchanged).

---

## Embed Endpoints

Public (non-admin) routes for the embeddable chat widget. Base path: `/api/v1/embed`.

### GET `/embed/widget.js`

Serves a self-contained JavaScript snippet that renders a Shadow DOM chat bubble. Configured via data attributes (`data-token`, `data-position`, `data-theme`). No authentication required — the token is validated when the user sends a message.

**Response:** `application/javascript`, `Cache-Control: public, max-age=300`, `Access-Control-Allow-Origin: *`. The script calls back to the install's public URL (`getPublicUrl()`, `BETTER_AUTH_URL`), never the request's address; see [Embed widget → Where the widget calls back to](../orchestration/embed.md#widget-loader).

**Key file:** `app/api/v1/embed/widget.js/route.ts`

### POST `/embed/chat/stream`

SSE streaming chat for the embed widget. Authenticates via `X-Embed-Token` header (not session). CORS headers are set dynamically from the token's `allowedOrigins`.

**Request headers:** `X-Embed-Token: <token>` (required), `Content-Type: application/json`.

**Request body:**

```jsonc
{
  "message": "string (1–10000 chars, required)",
  "conversationId": "string (optional — continue existing conversation)",
}
```

**Response:** `text/event-stream` (SSE) — same event types as admin chat stream (see `ChatEvent` in `types/orchestration.ts`).

**Rate limiting:** `embedChatLimiter` per IP.

**Key files:** `app/api/v1/embed/chat/stream/route.ts`, `lib/embed/auth.ts`

---

## Related

- [`.context/orchestration/admin-api.md`](../orchestration/admin-api.md) — Architecture + design rationale
- [`.context/orchestration/chat.md`](../orchestration/chat.md) — Streaming chat handler internals
- [`.context/orchestration/knowledge.md`](../orchestration/knowledge.md) — Knowledge base library API
- [`.context/orchestration/workflows.md`](../orchestration/workflows.md) — DAG validator + Phase 5.2 roadmap
- [`.context/api/sse.md`](./sse.md) — The `sseResponse` bridge helper consumed by `/chat/stream`
- `lib/validations/orchestration.ts` — All Zod schemas referenced above
- `types/orchestration.ts` — `ChatEvent`, `CostSummary`, `EvaluationStatus`, etc.
