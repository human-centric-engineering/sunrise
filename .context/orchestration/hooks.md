# Event Hooks

In-process event dispatch for orchestration lifecycle events. Admins configure hooks that fire on events like `workflow.completed` or `message.created`, routing them to an outbound webhook URL.

> **Source of truth:** `lib/orchestration/hooks/`. Update this doc when those files change.

## Hooks vs. Webhook Subscriptions

These are two different subsystems — don't confuse them:

| System                     | Model                                         | Purpose                                                      | Signing                             | Retry                                      |
| -------------------------- | --------------------------------------------- | ------------------------------------------------------------ | ----------------------------------- | ------------------------------------------ |
| **Event Hooks** (this doc) | `AiEventHook` / `AiEventHookDelivery`         | Lightweight fire-and-forget dispatch on lifecycle events     | Optional HMAC-SHA256 (`secret` set) | 3 attempts (10s/60s/300s)                  |
| Webhook Subscriptions      | `AiWebhookSubscription` / `AiWebhookDelivery` | Durable outbound notifications with per-delivery audit trail | HMAC-SHA256 via `secret` field      | Per-subscription (default 3: 10s/60s/300s) |

Both subsystems can sign outbound payloads. Pick the subsystem based on delivery semantics (lightweight in-process dispatch vs. durable per-delivery audit); for signing setup and headers, see the table above.

## Module Layout

```
lib/orchestration/hooks/
├── registry.ts    # emitHookEvent, invalidateHookCache
├── serialize.ts   # toSafeHook (strips secret, redacts header values, adds hasSecret)
├── signing.ts     # generateHookSecret, signHookPayload, verifyHookSignature
└── types.ts       # HOOK_EVENT_TYPES, HookAction, HookFilter, HookEventPayload
```

## Data Model

`AiEventHook` — stored in `ai_event_hook`:

| Field       | Type         | Notes                                                                                       |
| ----------- | ------------ | ------------------------------------------------------------------------------------------- |
| `id`        | CUID         | Primary key                                                                                 |
| `name`      | String       | Human label (max 200)                                                                       |
| `eventType` | VarChar(100) | One of `HOOK_EVENT_TYPES` (indexed)                                                         |
| `action`    | JSON         | `{ type: 'webhook', url, headers? }`                                                        |
| `filter`    | JSON?        | Optional — equality-match keys on `payload.data`                                            |
| `isEnabled` | Boolean      | Indexed. Only enabled hooks load into the cache.                                            |
| `secret`    | String?      | Optional HMAC-SHA256 signing key (hex). When set, outbound dispatches carry signed headers. |
| `createdBy` | FK → User    |                                                                                             |

## Event Types

Defined in `HOOK_EVENT_TYPES` in `lib/orchestration/hooks/types.ts`:

| Event Type                          | Currently Emitted By                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow.started`                  | `lib/orchestration/engine/orchestration-engine.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `workflow.completed`                | `lib/orchestration/engine/orchestration-engine.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `workflow.failed`                   | `lib/orchestration/engine/orchestration-engine.ts` (webhook payload: `{ error, failedStepId, executionId, workflowId, workflowSlug, workflowName, actorUserId, actorUserName, totalCostUsd, totalTokensUsed }` — workflow + actor display names resolved lazily, missing fields are absent rather than null when context wasn't in scope at the call site)                                                                                                                                                    |
| `workflow.execution.failed`         | `lib/orchestration/scheduling/scheduler.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `workflow.paused_for_approval`      | `lib/orchestration/engine/orchestration-engine.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `message.created`                   | `lib/orchestration/chat/streaming-handler.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `conversation.started`              | `lib/orchestration/chat/streaming-handler.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `agent.updated`                     | `app/api/v1/admin/orchestration/agents/[id]/route.ts` (also dual-dispatched as `agent_updated` to webhook subscriptions; payload: `{ agentId, agentSlug, agentName, actorUserId, actorUserName, agentVersion, changes: { field: { from, to } } }` — slug + name are post-update; `agentVersion` is the new snapshot number when this PATCH bumped the version (most cases) or null when it only touched unversioned fields; values >500 chars truncated; suppressed when the PATCH produced no actual change) |
| `execution.force_failed`            | `app/api/v1/admin/orchestration/executions/[id]/force-fail/route.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `workflow_budget_exceeded`          | `lib/orchestration/engine/events.ts` (improvement #39 — webhook system only)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `capability.refused_not_advertised` | `lib/orchestration/chat/streaming-handler.ts` (#488) and `lib/orchestration/engine/executors/agent-call.ts` (#559) — the model asked for a tool the agent was never offered this turn; payload: `{ agentId, agentSlug, userId, toolName, advertised }` plus `conversationId` (chat) or `executionId` + `stepId` (workflow)                                                                                                                                                                                    |
| `chat_budget_exceeded_per_turn`     | `lib/orchestration/chat/streaming-handler.ts` (improvement #39 — webhook system only)                                                                                                                                                                                                                                                                                                                                                                                                                         |

**A widget visitor is not a user** (#705, t-765). On `message.created`, `conversation.started` and `capability.refused_not_advertised` from an embed widget turn, `userId` is `null` and the anonymous visitor id arrives as `embedVisitorId`. A subscriber that looks `userId` up as a `User` never gets a visitor id. See [`embed.md`](./embed.md#a-visitor-is-not-a-user).

`capability.refused_not_advertised` fires when the model emits a tool name that
was not in the set advertised to it for that turn. The caller refuses the call
— it never reaches the dispatcher — and this event is how a fork notices.

**Both model-driven surfaces emit it:** the chat handler and the workflow
`agent_call` executor. A subscriber keying on `conversationId` sees only the
chat half and is silently blind to the workflow one. Treat neither surface as
the riskier: both take a tool name from a model, and both read content an
attacker may have planted (a knowledge document, a tool result, an upstream
step's output), while chat additionally takes end-user text straight into the
model context. Key on `toolName` + `agentId` and treat the correlation id as
surface-specific. `agent_call` had no guard at all until #559, so this event
did not exist for workflows before then. It is
a security signal rather than an operational one: a name outside the advertised
set is either a hallucination or an injected tool call, and it fires whether or
not the capability exists elsewhere in the registry. `advertised` carries the
tool set the model actually had, so a reviewer can see what it invented the name
from. The repeated-failure circuit breaker (`tool_unavailable`) deliberately
does **not** emit this event — that one is the breaker doing its job, and it is
already in the logs. Both refusals do emit a `warning` SSE frame carrying the
same code.

`execution.force_failed` fires from the admin force-fail route (live-engine surface) **in addition to** `workflow.failed`, not in place of it. Existing Slack / PagerDuty integrations subscribed to `workflow.failed` keep firing unchanged; subscribers that want to distinguish admin-driven termination from a natural engine failure should also subscribe to `execution.force_failed`. The dual emit is intentional — see `.context/admin/orchestration-executions-live-engine.md`. Payload: `{ executionId, workflowId, userId, actorUserId, reason, previousStatus }`, where `userId` is the run's owner (`null` for a system-owned run) and `actorUserId` the admin who force-failed it. The `workflow.failed` payload emitted alongside includes `source: 'admin-force-fail'` so a single subscriber can detect the case from either event, and carries the owner's `userId` too.

`workflow.failed` and `workflow.execution.failed` are not the same event:

- `workflow.failed` fires from the engine's `finalize()` when a step errors, the budget is exceeded, or the DAG deadlocks — i.e. the engine reached its terminal block with `WorkflowStatus.FAILED`.
- `workflow.execution.failed` fires from `drainEngine` when the engine itself throws an uncaught error, so `finalize()` never ran. The execution row would otherwise zombify until the reaper picks it up — `drainEngine` updates the row to `failed` in the same catch block before emitting, so subscribers and `/executions/:id/status` see consistent state immediately.

Use `workflow.execution.failed` for "background workflow crashed entirely" alerts; use `workflow.failed` for normal step-level failure handling.

**Cost-cap events (improvement #39 runaway-loop guard).** `workflow_budget_exceeded` and `chat_budget_exceeded_per_turn` are dispatched through the [Webhook Subscriptions](../admin/orchestration-webhooks.md) subsystem only — they do NOT appear in the in-process `HookEventType` union. Ordering for the per-execution case: `workflow_budget_exceeded` fires BEFORE the engine's terminal `workflow.failed` so subscribers wanting only one notification can listen to the specific event and ignore the generic one (the generic still fires for trace-consumer compatibility). The per-turn variant fires from the chat handler alongside the SSE `budget_exceeded_per_turn` event, with no companion terminal event since chat turns don't have a workflow-level lifecycle. Payloads include `usedUsd`, `limitUsd`, and (for the per-execution case) `failedStepId` + `executionId`. Both name the person whose turn or run it was: the per-execution case carries the run owner's `userId` (`null` for a system-owned run); the per-turn case carries `userId`, or `userId: null` plus `embedVisitorId` for an embed visitor, as the chat hook events do. That lets erasure and subject access find the delivery after the conversation or run is gone (t-792).

The `error` field in the `workflow.execution.failed` payload is sanitised before dispatch — absolute filesystem paths (POSIX and Windows) are replaced with `<path>` and the message is truncated to 200 characters. Webhook receivers are admin-trusted but may forward to broader-audience destinations; the unsanitised message is still persisted to `AiWorkflowExecution.errorMessage` and visible to admins via `/executions/:id` and `/executions/:id/status`. See `sanitiseHookErrorMessage` in `lib/orchestration/scheduling/scheduler.ts`.

**Dual dispatch on engine crash.** The same engine-crash event is mirrored into the [Webhook Subscriptions](../admin/orchestration-webhooks.md) subsystem as `execution_crashed` so admins who configure outbound notifications via the webhook UI (rather than the API-only event hooks) receive the alert. The webhook payload is the in-process payload plus `workflowName`, `actorUserId`, and `actorUserName` — the in-process subsystem keeps its leaner shape since it predates the webhook UI. Subscribe via either system depending on your delivery requirements: event hooks for in-process filterable dispatch, webhook subscriptions for durable per-delivery audit + admin-UI configuration.

### Two event-type vocabularies

Event hooks and webhook subscriptions use **different naming conventions** for the same logical event:

| Subsystem                                 | Vocabulary            | Convention                      | Source of truth                                             |
| ----------------------------------------- | --------------------- | ------------------------------- | ----------------------------------------------------------- |
| Event hooks (in-process, API-only)        | `HOOK_EVENT_TYPES`    | dot-separated (`agent.updated`) | `lib/orchestration/hooks/types.ts`                          |
| Webhook subscriptions (durable, admin-UI) | `WEBHOOK_EVENT_TYPES` | snake_case (`agent_updated`)    | `WEBHOOK_EVENT_TYPES` in `lib/validations/orchestration.ts` |

Dual-dispatched events (agent updates, engine crashes, paused-for-approval) fire **both** — the in-process name with its dot-separated form and the webhook name with its snake-case form — so subscribers configured via either subsystem receive the alert.

### Wired vs. disabled webhook event types

`WEBHOOK_EVENT_TYPES` lists every event type the schema accepts. The subset that actually has a `dispatchWebhookEvent` call site lives in `WIRED_WEBHOOK_EVENT_TYPES` (same file). The Subscription form **disables** the rest in the picklist so admins can't subscribe to events that will never fire:

- **Wired (admins can subscribe):** `budget_exceeded`, `workflow_failed`, `approval_required`, `circuit_breaker_opened`, `agent_updated`, `execution_crashed`.
- **Defined but disabled:** `conversation_started`, `conversation_completed`, `message_created`, `budget_threshold_reached`, `execution_completed`, `execution_failed` — reserved for future emit sites; the form greys them out with an explanatory tooltip.

When you wire a new event, move it from the disabled set to `WIRED_WEBHOOK_EVENT_TYPES` and update the emit-site table above. `isWiredWebhookEvent()` is the runtime check used by the schema and form.

### Granularity convention

Every wired webhook payload follows the same display-identity contract — opaque IDs are always paired with the human-readable slug + name, plus actor display info where the call site has it. This keeps receivers from needing a second round-trip to resolve IDs and makes Slack-style notification templates simple to author. The unified set of identity fields is:

- `agentId` + `agentSlug` + `agentName` (for agent-scoped events)
- `workflowId` + `workflowSlug` + `workflowName` (for workflow-scoped events)
- `actorUserId` + `actorUserName` (whenever a human triggered the dispatch)
- `executionId` (for workflow runs)

Display names are resolved lazily via `resolveUserDisplayName` / `resolveWorkflowDisplay` / `resolveAgentDisplay` in `lib/orchestration/webhooks/payload-context.ts`. A DB lookup failure leaves the field absent rather than blocking dispatch.

## Event Payload

```ts
interface HookEventPayload {
  eventType: HookEventType;
  timestamp: string; // ISO-8601
  data: Record<string, unknown>; // event-specific shape
}
```

The `data` shape is not validated or typed per event — callers of `emitHookEvent()` decide what to include.

### `workflow.paused_for_approval` Payload

Emitted when a `human_approval` step pauses execution. The payload includes pre-signed approval/rejection URLs that external systems (Slack, email, WhatsApp) can use to complete the approval flow without requiring an admin session.

```ts
{
  eventType: 'workflow.paused_for_approval',
  timestamp: string,
  data: {
    executionId: string,
    workflowId: string,
    userId: string,
    stepId: string,
    prompt: string,              // reviewer-facing instructions
    notificationChannel?: {      // from step config — tells consumers where to route
      type: string,
      target?: string,           // e.g., channel ID, email address
      metadata?: Record<string, string>,
    },
    timeoutMinutes?: number,
    approverUserIds?: string[],  // delegated approvers (CUIDs)
    approveUrl: string,          // pre-signed URL for approve action
    rejectUrl: string,           // pre-signed URL for reject action
    tokenExpiresAt: string,      // ISO-8601 expiry of the signed tokens
  }
}
```

The `approveUrl` / `rejectUrl` point to the public token-authenticated endpoints (see [External Approval Endpoints](#external-approval-endpoints)). Tokens are HMAC-SHA256 signed with `BETTER_AUTH_SECRET` — no database state, no cleanup needed. The same event is also dispatched as an `approval_required` webhook via `dispatchWebhookEvent`.

## Filter Syntax

`HookFilter` is a flat object of equality checks against `payload.data`:

```json
{ "agentSlug": "support-bot" }
```

Semantics (see `matchesFilter` in `registry.ts`):

- `null`/absent filter → match everything
- Each key must match `payload.data[key]` exactly (`===`)
- `undefined` / `null` filter values are skipped (treated as wildcards)
- No operators, globs, nested paths, or arrays — just strict equality on top-level keys

## Emitting Events

```ts
import { emitHookEvent } from '@/lib/orchestration/hooks/registry';

emitHookEvent('workflow.completed', {
  workflowId: wf.id,
  executionId: exec.id,
  agentSlug: agent.slug,
});
```

`emitHookEvent` is **fire-and-forget**. It returns `void` immediately and swallows all dispatch errors with a `logger.warn`. Callers never await hook dispatch. The dispatch, and each hook's first delivery attempt, is still held past the response by Next's `after()` (`keepRunningAfterResponse`, t-903), so on a serverless host it is not frozen part-way. Outside a request it runs on the process as before.

### Waiting until the event is queued

`emitHookEventDurably(eventType, data)` dispatches the same way and returns a promise that resolves once every matching hook's `AiEventHookDelivery` row has been written (#834). Use it when the caller has to know the event is queued before it moves on. The case it was built for is an **outbox drainer**: a fork writes its event to its own table in the same transaction as the change, then hands each row to the hook system. Mark the outbox row sent only after the promise resolves:

```ts
// One row of a fork's outbox, inside the org it belongs to.
await runAsOrg(row.orgId, () =>
  emitHookEventDurably('app.lead.captured', { outboxId: row.id, leadId })
);
await prisma.appLeadGenEvent.update({ where: { id: row.id }, data: { dispatchedAt: new Date() } });
```

- **Resolves** when every matching hook's row is written, or when no hook matches. It does not wait on any delivery attempt.
- **Rejects** when the event was not queued for every matching hook: the hooks could not be loaded, a row could not be written, or the call ran outside an org scope (a tick job must enter each row's org with `runAsOrg`). Leave the outbox row for the next pass.
- **"Every matching hook" is as this instance last read them.** Hooks are cached per org for 60 seconds, so a hook created or re-enabled on another instance in that window does not get the event, as it would not from `emitHookEvent`.
- **No timeout of its own.** It settles when the hook read and the row writes do. A drainer that must bound a pass races its own timer and leaves the row on a timeout; a write that lands afterwards makes one more repeat, which the receiver's de-duplication absorbs.
- **Delivery is at least once.** A pass that retries after a rejection sends again to any hook whose row was written the first time. Put an id in `data`, such as the outbox row's, so a receiver can drop a repeat.

`emitHookEvent` stays `void` and logs a failure instead: returning the promise from it would trip `no-floating-promises` at every bare call, in core and in forks.

### A row is never left unsent

Every row awaiting a send carries a `nextRetryAt`, a new one included. A row is written `pending` holding a claim lease (`RETRY_CLAIM_LEASE_MS`, 5 minutes), which its first attempt claims before it posts. If the process ends first (a serverless instance frozen or recycled, a restart), the lease runs out and `processPendingHookRetries` on the maintenance tick claims and sends it. If the first attempt wakes after the tick has claimed the row, its claim misses and it does not send. A manual retry's reset takes a lease the same way. Before #834 a new row had no `nextRetryAt`, and one whose first attempt never ran was never sent: the tick only read rows that had failed once. Rows written before then are not swept up, since an event sent weeks late is worse than one not sent.

A recovered row goes out within the lease plus however long the tick's idle gate is skipping, at most `MAINTENANCE_IDLE_MAX_SKIP_MS` (30 minutes by default), the same bound a retry whose process died has always had.

## Webhook Action

```ts
// Action JSON on the hook row
{
  "type": "webhook",
  "url": "https://example.com/hook",
  "headers": { "X-Custom": "value" }
}
```

Dispatch behaviour (`dispatchToHooks` → `createDeliveryRow` → `attemptFirstDelivery` in `registry.ts`):

- Creates an `AiEventHookDelivery` record per matching hook (status `pending` → `delivered` / `failed` / `exhausted`), holding a claim lease, then claims it and makes the first attempt. Each hook's attempt follows its own row; none waits on another hook's write
- A hook deleted on another instance since this one cached it fails its row's foreign key; that hook is skipped and the cache dropped, and it does not count as a failed write
- `POST` with `Content-Type: application/json`, `X-Hook-Event: <eventType>`, plus any user-supplied headers
- Body is the full `HookEventPayload`
- 10-second timeout (`DISPATCH_TIMEOUT_MS.hook` in `lib/orchestration/webhooks/not-retried.ts`, kept below the retry claim lease by a test, t-808)
- **Optional HMAC-SHA256 signing** when the hook has a `secret` — see [Signing](#signing) below
- On non-2xx / network error: updates the delivery row with `lastResponseCode` / `lastError` and schedules an in-process retry (up to 3 attempts at 10s / 60s / 300s). If the process restarts mid-backoff, `processPendingHookRetries()` picks stale rows up on the next maintenance tick, as it does a first attempt that never ran ([A row is never left unsent](#a-row-is-never-left-unsent)).
- URLs are SSRF-validated via `isSafeProviderUrl` in the Zod schema on create/update (blocks RFC1918, metadata endpoints, etc.)

## Signing

When `AiEventHook.secret` is set, the registry signs each outbound body with HMAC-SHA256 and sends two extra headers. The scheme follows the Stripe/GitHub pattern so standard verifier code works unmodified.

**Outbound headers** (only when `secret` is set):

| Header                | Value                                                                          |
| --------------------- | ------------------------------------------------------------------------------ |
| `X-Sunrise-Timestamp` | Unix epoch second (as a string) used to compute the signature                  |
| `X-Sunrise-Signature` | `sha256=<hex>` where `<hex>` = `HMAC_SHA256(secret, "<timestamp>.<raw body>")` |

The timestamp is refreshed on every attempt — retries do **not** re-send the original signature, so receivers that enforce a max-age tolerance still accept the retry. Unsigned hooks (no secret) carry the normal `Content-Type` / `X-Hook-Event` / user-custom headers and nothing else.

`X-Sunrise-Signature` and `X-Sunrise-Timestamp` are reserved: the create/update routes reject `action.headers` whose keys collide (case-insensitive) with either name, and the dispatcher spreads custom headers before the computed signing headers so signing always wins as defense-in-depth.

### Receiver verification

`verifyHookSignature` in `lib/orchestration/hooks/signing.ts` is the reference implementation — receivers inside this codebase can import it directly, and external receivers should mirror it:

```ts
import { verifyHookSignature } from '@/lib/orchestration/hooks/signing';

const rawBody = await request.text(); // MUST be the raw body — do not re-serialize parsed JSON
const result = verifyHookSignature(
  secret,
  rawBody,
  request.headers.get('x-sunrise-timestamp'),
  request.headers.get('x-sunrise-signature')
);
if (!result.valid) return new Response('unauthorized', { status: 401 });
```

Behaviour:

- Returns `{ valid: true }` only when the timestamp is an integer, the signature has the `sha256=<hex>` shape, the timestamp is within `±DEFAULT_MAX_AGE_SEC` (5 minutes) of `now`, and a constant-time byte comparison matches. Otherwise `{ valid: false, reason }` with one of `bad_format`, `stale_timestamp`, or `bad_signature` for internal logging — don't surface the reason to the sender.
- Uses `crypto.timingSafeEqual` after an up-front length check so hex-length mismatches don't throw.
- Accepts an options argument `{ maxAgeSec?, nowSec? }` for custom tolerances or deterministic test clocks.

### Secret management

Secrets are stored in plaintext on the `AiEventHook.secret` column (it _is_ the signing key — there is nothing meaningful to hash into). They are never returned from the read endpoints:

- `GET /hooks` and `GET /hooks/:id` strip `secret` and expose `hasSecret: boolean` instead. Custom header values in `action.headers` are also replaced with `'••••••••'` — only header names are visible in API responses.
- `POST /hooks` and `PATCH /hooks/:id` silently ignore any `secret` field in the request body — secrets only arrive via the rotate endpoint.
- The rotate endpoint returns the new plaintext **once**. Admins must capture it immediately and configure their receiver; there is no re-read path.

Rotate / clear:

| Method   | Path                                                  | Behaviour                                                                                                                                                                                                                                |
| -------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/admin/orchestration/hooks/:id/rotate-secret` | Generates a 256-bit hex secret, persists it atomically, invalidates the cache, returns `{ secret, rotatedAt }` once. Audit-logged as `hook.secret.rotated` with `metadata.hadPrevious` indicating whether the hook already had a secret. |
| `DELETE` | `/api/v1/admin/orchestration/hooks/:id/rotate-secret` | Clears the stored secret so subsequent dispatches go out unsigned. Idempotent (returns `cleared: false` when already empty). Audit-logged as `hook.secret.cleared` only on a non-op.                                                     |

**Rotation workflow:**

1. `POST` the rotate endpoint and capture the `secret` from the response.
2. Configure the receiver with the new secret _before_ relying on it — during the window between step 1 and step 3, newly-dispatched events carry a signature only the new secret can verify.
3. If the receiver needs a zero-gap cutover, deploy it to accept _both_ the old and the new secret for one max-age window (5 minutes by default), then remove the old one.

Dispatch uses the cached secret — in multi-instance deployments, each instance reloads the secret within `CACHE_TTL_MS` (60s). During that window different instances may sign with the previous value.

## Cache Behaviour

- Enabled hooks load from the DB into a module-level `Map<orgId, { byType, loadedAt }>` — **per org**, because `AiEventHook` is tenant-owned and `eventType` is a label two orgs both use (§108 t-712; before it, whichever org refreshed the cache had its hooks dispatched for every org for the next minute)
- **TTL:** 60 seconds (`CACHE_TTL_MS`), per org partition
- Any hook CRUD operation (POST, PATCH, DELETE) calls `invalidateHookCache()`, which clears **every** org's partition so admin changes take effect immediately
- The load runs in the emitting call stack's tenant context. Two stacks are refused, both logging `Hook dispatch error` and dispatching nothing rather than reading wide — an event that cannot say whose it is cannot say whose hooks to fire: one that entered no org (`TENANCY_MODE=multi` only; at `single` the context is the install org, so there is one partition and nothing changes), and one running under `runAsSystem`, where the RLS bypass would otherwise fan a single event out to **every** org's webhook URL, each signed with that org's secret
- The read names the org as well as the cache keying by it (#1404): `where: { isEnabled: true, orgId }`. Row isolation filters it when it is enabled; on an install where it is not, keying alone did nothing, because each org's entry held every org's hooks. A row with no org matches nothing, as under the policy
- The retries are the caller's org's alone, for the same reason (#1404). `processPendingHookRetries` (a per-org tick job) reads only its org's due rows, and `retryHookDelivery` refuses another org's row (the retry route answers `404`, as for a missing one). Both refuse `runAsSystem`. It matters beyond which org is sent: a send follows the caller's outbound rule, so the install org's pass would otherwise have sent a customer org's URL without the checked-address pin (Sunrise Issue #1371)
- Partitions past their TTL are dropped on the next refresh, so the map does not accumulate one entry per org that has ever emitted — each holds every enabled hook's action, filter and secret
- The cache is per-process — in a multi-instance deployment each instance independently reloads within 60s of a change

## Admin API

All routes require admin auth (`withAdminAuth`). Mutations are rate-limited via `adminLimiter`.

| Method   | Path                                                     | Description                                                                            |
| -------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/admin/orchestration/hooks`                      | Paginated list (`?page`, `?limit`, `?eventType`). Returns `hasSecret` flag.            |
| `POST`   | `/api/v1/admin/orchestration/hooks`                      | Create a hook (any `secret` field in the body is silently dropped)                     |
| `GET`    | `/api/v1/admin/orchestration/hooks/:id`                  | Fetch one hook. Returns `hasSecret` flag; never the secret itself.                     |
| `PATCH`  | `/api/v1/admin/orchestration/hooks/:id`                  | Update (all fields optional; `secret` field is silently dropped)                       |
| `DELETE` | `/api/v1/admin/orchestration/hooks/:id`                  | Hard delete                                                                            |
| `GET`    | `/api/v1/admin/orchestration/hooks/:id/deliveries`       | Paginated delivery history (`?page`, `?pageSize`, `?status`)                           |
| `GET`    | `/api/v1/admin/orchestration/hooks/deliveries`           | Deliveries across every hook, incl. deleted hooks' (`?status`, `?hookId`, `?orphaned`) |
| `POST`   | `/api/v1/admin/orchestration/hooks/deliveries/:id/retry` | Manually re-dispatch a `failed` / `exhausted` delivery                                 |
| `POST`   | `/api/v1/admin/orchestration/hooks/:id/rotate-secret`    | Generate a fresh HMAC secret; returns the plaintext once. See [Signing](#signing).     |
| `DELETE` | `/api/v1/admin/orchestration/hooks/:id/rotate-secret`    | Clear the stored secret so dispatches go out unsigned                                  |

Validation: `createHookSchema` / `updateHookSchema` in the route files enforce `action.type === 'webhook'`. Webhook URLs pass through `isSafeProviderUrl`; the `id` path param must be a CUID.

Event hooks currently have no dedicated admin UI — manage them via the API above. The audit-log admin page already exposes `webhook` as a filter value and will now surface `hook.secret.rotated` / `hook.secret.cleared` entries under that bucket.

### Deliveries

Every dispatch attempt creates an `AiEventHookDelivery` row (see [Webhook Action](#webhook-action) above for the lifecycle). The two delivery routes make that history queryable:

- **List** (`GET /hooks/:id/deliveries`) — ordered by `createdAt desc`. The `?status` filter accepts `pending`, `delivered`, `failed`, or `exhausted`. Returns 404 if the parent hook doesn't exist.
- **List across hooks** (`GET /hooks/deliveries`) — the same rows for every hook, and the only route that reaches a delivery whose hook was deleted: `?orphaned=true` selects those, `?hookId` narrows to one hook, `?status` as above. Hooks are admin-global, so there is no owner clause.
- **Retry** (`POST /hooks/deliveries/:id/retry`) — calls `retryHookDelivery()`, which resets `attempts` to 0 and re-dispatches. A `pending` row still holding its lease is being sent now and answers `409`; once its lease has run out (the process sending it ended), a retry sends it, as the tick would. A deleted hook, a disabled one, or a row an erasure stopped also answers `409`.

## Retention

Each row records where it was sent (`destination`, the URL's origin, and `destinationFingerprint`, a keyed HMAC of the full URL), and outlives its hook: deleting a hook sets `hookId` to null rather than deleting its history. A retry follows the hook's current URL and keeps the previous destination in `previousDestinations`; a retry of a delivery whose hook was deleted, or that an erasure stopped (t-793), is refused (the retry route answers `409`) and the maintenance tick marks it `exhausted`, appending `(not retried: hook deleted)` to its last real error. The rules are the webhook subscriptions' — see [Where a delivery went](../admin/orchestration-webhooks.md#where-a-delivery-went). Every attempt, first or retry, first asks — under erasure's locks, before it posts — whether anyone its payload names was erased since its copy was taken (the event, or the run it names): one about an erased person's activity is stopped the same way and never posted, one naming them only as an admin who acted is posted without who acted (t-886, see [Deliveries and emails sent from a copy](../privacy/data-erasure.md#deliveries-and-emails-sent-from-a-copy-taken-at-t-886)).

Delivery rows persist across process restarts so admins can audit failures and manually retry. They are pruned by `pruneHookDeliveries()` in `lib/orchestration/retention.ts`, invoked from the unified maintenance tick alongside the other retention sweeps.

- **Setting**: shares the `webhookRetentionDays` column on `AiOrchestrationSettings` with outbound webhook subscriptions — event-hook deliveries and subscription deliveries are the same class of dispatch-audit data.
- **Null setting → skip**: if `webhookRetentionDays` is unset the sweep is a no-op and rows accumulate indefinitely.
- **Target table**: `AiEventHookDelivery`. Deletes rows whose `createdAt` is older than `now - webhookRetentionDays`.
- **DLQ split** (webhook subscriptions only, not event hooks): `pruneWebhookDeliveries` uses `webhookRetentionDays` for `pending`/`delivered`/`failed` rows and `webhookDlqRetentionDays` for `exhausted` rows. When `webhookDlqRetentionDays` is null the prune falls back to the base value so the pre-DLQ unified retention behaviour is preserved.

See [Retention Pruning](./scheduling.md#retention-pruning) for the full list of prune sweeps.

## External Approval Endpoints

Public endpoints for approving/rejecting executions via HMAC-signed tokens. No session required — the token is the authorization.

| Method | Path                                          | Body                            | Auth       |
| ------ | --------------------------------------------- | ------------------------------- | ---------- |
| `POST` | `/api/v1/orchestration/approvals/:id/approve` | `{ notes?: string }`            | `?token=…` |
| `POST` | `/api/v1/orchestration/approvals/:id/reject`  | `{ reason: string }` (required) | `?token=…` |

Rate limited via `apiLimiter`. Tokens embed `executionId`, `action`, and `expiresAt`; endpoint verifies the HMAC signature and confirms the action matches. Calls the same `executeApproval()` / `executeRejection()` shared logic as the admin endpoints.

Token generation: `lib/orchestration/approval-tokens.ts` — `generateApprovalToken()`, `verifyApprovalToken()`, `buildApprovalUrls()`.

## Notification Dispatcher

`lib/orchestration/notifications/dispatcher.ts` — called from the engine's `pauseForApproval()` method after the DB update. Routes approval notifications to external channels by including channel metadata in hook/webhook payloads.

The dispatcher normalizes `notificationChannel` from the step config (strings like `'slack'` become `{ type: 'slack' }`), logs the dispatch, and includes the normalized channel in the event payload. Actual delivery (posting to Slack, sending email, etc.) is handled by external webhook consumers — the dispatcher does not integrate with any channel SDKs.

## Approver Scoping

Workflow steps can specify `approverUserIds` (array of CUIDs) in the `human_approval` step config. This enables delegated approval:

- **Admin endpoints** (`/admin/orchestration/executions/:id/approve|reject|cancel`): Allow access if the caller owns the execution OR their user ID is in the `approverUserIds` list from the trace's `awaiting_approval` output entry. Delegated approvers can only cancel `paused_for_approval` executions, not `running` ones. Non-authorized users get 404 (not 403).
- **Token endpoints** (`/orchestration/approvals/:id/approve|reject`): Token is the authorization — no ownership check needed. Anyone with a valid, unexpired token can act.
- **Event payloads**: `approverUserIds` is included in hook/webhook payloads so external routing systems can target specific approvers.

## Webhook Payload Conventions

Outbound events follow a consistent shape so receivers can write one
template that covers any update event:

- **Opaque IDs come paired with display names** — `agentId` /
  `agentSlug` / `agentName`, `workflowId` / `workflowSlug` /
  `workflowName`, `actorUserId` / `actorUserName`. Slug + name are
  post-update; when a rename is the event itself, the top-level fields
  show the new values and `changes.{slug,name}` carries the from/to.
- **Actor info is best-effort.** `actorUserName` comes from a fresh
  DB lookup (`resolveUserDisplayName` in
  `lib/orchestration/webhooks/payload-context.ts`); a DB failure is
  swallowed and the field is omitted rather than blocking the event.
  `actorUserId` is always present when the call site has it in scope.
- **`changes` is `{ field: { from, to } }`.** Mirrors GitHub `changes`
  and Stripe `previous_attributes`. String values over 500 chars are
  truncated to `<first 500>… [truncated]` to keep receivers under
  their body-size limits. Used today by `agent_updated`; planned
  rollout for other update events.
- **`circuit_breaker_opened`** dispatches once per closed→open or
  half_open→open transition. The dispatch is guarded against
  duplicates while the breaker stays open; receivers don't get a new
  event from a flapping provider until the breaker actually cycles.
  Payload: `{ providerSlug, perCredential, failures, threshold, windowMs, cooldownMs, openedAt }`.
  Breakers are per credential (§120 t-744): `perCredential` is `true` when
  the breaker that opened belongs to one org's credential from a fork's
  credential resolver rather than the install's shared one. `providerSlug` is
  always the plain slug, and the credential's identity is not sent.

## Entity-Scoped Subscriptions

`AiWebhookSubscription` rows carry two optional filter arrays —
`agentIds` and `workflowIds` — that let admins narrow a subscription
to specific entities. Empty array means "no constraint on that
dimension" (backward compatible).

**Rules** (centralised in
`lib/orchestration/webhooks/event-entity-keys.ts`):

- **Dimension-specific.** Each filter only constrains events that
  carry an ID in its dimension. A sub with `agentIds=['x']` still
  receives every `workflow_failed` event — the agent filter doesn't
  apply to workflow-typed events. Use the workflow filter to scope
  those.
- **Unscopable events** (like `circuit_breaker_opened`) fire for
  every matching sub regardless of filters — there's no entity
  dimension to filter on.
- **Fail-closed.** If a mapped event's payload is missing the
  expected ID (an enrichment bug at the dispatch site), a scoped
  sub with a non-empty filter on that dimension does NOT match.
  Prevents leaks; the event still reaches unscoped subs.

The `EVENT_ENTITY_KEYS` map is the single source of truth for
which payload field carries each entity ID. Adding a new wired
event type requires adding a row there (or an explicit `{}` to
declare "no scopable entity"); the `EVENT_ENTITY_KEYS map coverage`
test fails otherwise.

## Related Docs

- [Webhook Management UI](../admin/orchestration-webhooks.md) — the separate HMAC-signed outbound webhook subsystem
- [Resilience](./resilience.md) — error-handling patterns across orchestration
- [Orchestration Admin API](./admin-api.md) — full admin HTTP surface
