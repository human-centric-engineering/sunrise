# Scheduling & Webhooks

Cron-based scheduling and webhook triggers for automated workflow execution. Lives in `lib/orchestration/scheduling/`.

## Module Layout

```
lib/orchestration/scheduling/
├── scheduler.ts   # getNextRunAt(), isValidCron(), processDueSchedules()
└── index.ts       # barrel exports
```

## Data Model

`AiWorkflowSchedule` — stored in `ai_workflow_schedule`:

| Field            | Type      | Notes                                                       |
| ---------------- | --------- | ----------------------------------------------------------- |
| `id`             | CUID      | Primary key                                                 |
| `workflowId`     | FK        | Links to `AiWorkflow`                                       |
| `name`           | String    | Human label                                                 |
| `cronExpression` | String    | 5-field cron (`0 9 * * 1-5`)                                |
| `inputTemplate`  | JSON      | Passed as `inputData` on execution                          |
| `scope`          | JSON?     | Static `CapabilityContext.scope` for fired runs (see below) |
| `isEnabled`      | Boolean   | Must be `true` and `nextRunAt <= now`                       |
| `lastRunAt`      | DateTime? | Set after each trigger                                      |
| `nextRunAt`      | DateTime? | Precomputed next fire time (indexed)                        |
| `createdBy`      | FK        | User who created the schedule                               |

Index: `(isEnabled, nextRunAt)` for efficient due-schedule queries.

### Static scope carrier

`AiWorkflowSchedule.scope` and `AiWorkflowTrigger.scope` are optional flat
string→string maps mirroring [`CapabilityContext.scope`](./capabilities.md). When
set, the scope is stamped onto the created `AiWorkflowExecution.scope` (validated
on read via `resolvePersistedScope` in `lib/orchestration/scope.ts` — a malformed
row is dropped to unscoped, never wedging a fire), so capabilities inside the run
can refuse to run outside it. Core names no keys; a fork maps them to its own
domain (e.g. `{ projectId }`). `NULL`/unset = unscoped (unchanged behaviour).

The generic webhook trigger (`POST /api/v1/webhooks/trigger/:slug`) has no
per-trigger config row and is deliberately left unscoped — a scoped event trigger
is expressed through the [inbound-adapter seam](./inbound-triggers.md) instead
(`AiWorkflowTrigger.scope` for static scope, plus an adapter-derived
payload-dependent scope from `normalise()`, static winning on key conflicts).

## Scheduler Service

### `getNextRunAt(cronExpression, from?)`

Computes the next fire time using `cron-parser` v5 (`CronExpressionParser.parse`). Returns `null` for invalid expressions. A saved expression that a newer `cron-parser` rejects runs once more when due, then has no next run: the tick logs an error naming the schedule, which stays enabled but does not fire until its expression is edited. A `PATCH` that would leave such a schedule enabled is refused with `400` on `cronExpression`; switching it off is allowed.

### `isValidCron(cronExpression)`

Returns `true` if the expression parses without error.

### `processDueSchedules()`

Called every ~60 seconds by an external cron job hitting `POST /api/v1/admin/orchestration/schedules/tick`.

1. Queries enabled schedules where `nextRunAt <= now` (max 50 per tick)
2. Skips schedules whose workflow is inactive
3. Skips, as a failure, a workflow with no published version, claiming the firing so it is not retried every tick
4. In one transaction (t-839): tries the locks erasure takes for the addresses in `inputTemplate` and the recipients and approvers in the published version — if one is held (an erasure or a backup import in progress), the schedule is left unclaimed for the next tick, with a warning (still counted as processed, so the maintenance tick does not read the sweep as idle); otherwise checks them against the receipts of erasures since the tick read the schedule (§122 t-901; since t-899 an address typed into a freshly loaded schedule form is saved, so it can reach a template on purpose); creates `AiWorkflowExecution` with status `pending`, `inputTemplate` as `inputData` (an erased address blanked), `triggerSource: 'schedule'`, and **`userId: null`** — see [Attribution](#attribution) below; then claims the schedule via **optimistic lock**: `updateMany WHERE id = :id AND nextRunAt = :originalNextRunAt`. If `count === 0`, another tick already claimed it (prevents double-fire in multi-instance deployments), and the run is rolled back. The tick read its schedules at step 1, and an erasure can commit in between; see [`privacy/data-erasure.md`](../privacy/data-erasure.md). A run that cannot be created for any other reason still claims the firing, on its own, so a broken schedule fails once per firing rather than every tick; if another tick had already claimed it, no failure is counted. The claim comes after the insert so a concurrent workflow delete cannot deadlock with it. The claim can wait for an erasure rewriting the schedule, bounded by Postgres's `lock_timeout` inside the transaction's 70 s (`WRITER_TRANSACTION_OPTIONS`)
5. Validates the workflow definition via `workflowDefinitionSchema.safeParse()` — marks execution as `failed` if invalid. An erased person found in step 4 is left out of the definition the engine runs
6. **Invokes the orchestration engine** via `drainEngine()`, in the background and kept alive past the response (below), with `resumeFromExecutionId` so the engine picks up the `pending` row and transitions it through `running` to `completed`/`failed`

Returns `{ processed, succeeded, failed, errors }`.

### Attribution

A scheduled run is **system-owned**: the execution row and the engine context
both carry `userId: null`. A cron tick is not a person doing something, and
`AiWorkflowExecution.userId` is `onDelete: Cascade` — while the row named the
schedule's author, erasing that one account took the organisation's whole
scheduled-run history with it ([#502](https://github.com/human-centric-engineering/sunrise/issues/502)).

`AiWorkflowSchedule.createdBy` still records who set the schedule up, and
`triggerSource: 'schedule'` marks the runs it produced.

Two things follow:

- **Admin visibility comes from the system basis.** Every admin can see and act
  on system-owned runs via `lib/orchestration/access/execution-access.ts` — on a
  default install; the helper reads the authorization policy's answer, so a fork
  can narrow it. A new surface that compares `userId` to the session id directly
  will show no scheduled runs at all, and will not follow that policy either.
- **`judge_call` cannot run on a schedule.** It needs a real account to file the
  judge transcript against and throws `judge_call_requires_user_context`
  instead of borrowing the schedule author's. Grade through the evaluations
  surface, or start the workflow from an admin session.

Runs created before this change kept their author — the scheduler set no
`triggerSource` back then, so they cannot be told apart from runs an admin
started by hand. See the `20260801090000_system_owned_inbound_runs` migration.

**Engine-crash handling.** If the engine throws an uncaught error inside `drainEngine`, `finalize()` never runs — so the engine's normal `workflow.failed` hook is not emitted. To prevent silent zombification, the catch block updates the execution row to `failed` (with `errorMessage`, `completedAt`, AND `leaseToken: null` + `leaseExpiresAt: null` to clear the lease so it doesn't pin a terminal row) and dispatches the crash to **both** notification subsystems: the `workflow.execution.failed` event hook (for code-configured filterable dispatch) and the `execution_crashed` webhook subscription event (for admin-UI-configured durable delivery). Both payloads carry the same sanitised error. Subscribers and `GET /executions/:id/status` see consistent state immediately rather than waiting for the next reaper sweep. The lease-clear is also enforced structurally by the SQL CHECK constraint `ai_workflow_execution_lease_pair_coherent` — see [`engine.md` — Recovery model](./engine.md#recovery-model). See [Hooks — Event Types](./hooks.md#event-types) for the distinction between `workflow.failed` and `workflow.execution.failed`, and the [Webhook UI](../admin/orchestration-webhooks.md) for admin-driven subscription management.

### `processPendingExecutions(staleThresholdMs?)`

Recovery sweep that picks up `AiWorkflowExecution` rows stuck in `pending` status — e.g. due to a crash between row creation and engine invocation.

1. Queries executions where `status = 'pending' AND createdAt < (now - staleThresholdMs)` (default: 2 minutes, max 20 per sweep)
2. Marks `failed` if the linked workflow is inactive or has an invalid definition
3. Otherwise invokes `drainEngine()` in the background, kept alive past the response

Called automatically by the unified maintenance tick.

### `processOrphanedExecutions()`

Lease-aware recovery sweep that picks up `AiWorkflowExecution` rows stuck in `running` status whose host died mid-step. See [`engine.md` — Recovery model](./engine.md#recovery-model) for the lease semantics.

1. Queries executions where `status = 'running' AND leaseExpiresAt < now()` (max 20 per sweep)
2. Marks `failed` with `errorMessage = "Recovery exhausted after N attempts"` if `recoveryAttempts >= MAX_RECOVERY_ATTEMPTS` (= 3); also emits `workflow.execution.failed` hook + `execution_crashed` webhook
3. Marks `failed` if the workflow has been deactivated, has no published version, or has an invalid definition
4. Otherwise invokes `drainEngine()` in the background, kept alive past the response; the engine's `initRun` claims the lease atomically via `claimLease(executionId, 'orphan-resume')` (the `'orphan-resume'` reason increments `recoveryAttempts` in the same UPDATE — `'fresh-resume'` is the approval-pause variant that does NOT consume a recovery slot) and resumes from `row.currentStep`

Detection latency is `LEASE_DURATION_MS + tick cadence` — typically under 4 minutes after a crash. Returns `{ recovered, exhausted, errors }`.

Called automatically by the unified maintenance tick **before** `reapZombieExecutions`, so any recoverable orphan is re-driven before the 30-minute zombie reaper would mark it failed.

## API Endpoints

### Schedule CRUD (admin-auth required)

| Method   | Path                                                              | Description                 |
| -------- | ----------------------------------------------------------------- | --------------------------- |
| `GET`    | `/api/v1/admin/orchestration/workflows/:id/schedules`             | List schedules for workflow |
| `POST`   | `/api/v1/admin/orchestration/workflows/:id/schedules`             | Create schedule             |
| `GET`    | `/api/v1/admin/orchestration/workflows/:id/schedules/:scheduleId` | Get single schedule         |
| `PATCH`  | `/api/v1/admin/orchestration/workflows/:id/schedules/:scheduleId` | Update schedule             |
| `DELETE` | `/api/v1/admin/orchestration/workflows/:id/schedules/:scheduleId` | Delete schedule             |

**A `PATCH` is versioned** (§122 t-899). The list and the single `GET` return each schedule's `version` as a field (not as an `ETag` header); a `PATCH` sends it as `If-Match`. Without one it is refused with `428`; when the schedule changed since that read (another admin, or an erasure blanking an address in its template) it is refused with `412 STALE_RECORD` and nothing is written. The version covers the fields a save writes, not `nextRunAt` or `lastRunAt`, so a firing does not refuse an open edit. A create is not checked. See [Saves of a record that moved on](../privacy/data-erasure.md#saves-of-a-record-that-moved-on-version-t-899).

**Constraints:** Maximum 10 schedules per workflow. Workflow must be active (`isActive: true`) to create schedules. Create, update, and delete operations are audit-logged via `logAdminAction`.

### Scheduler Tick (admin-auth required)

`POST /api/v1/admin/orchestration/schedules/tick` — runs `processDueSchedules()` through the same per-org runner as the unified tick (§108), so its response is the sweep's counters at `single` and the fold across orgs at `multi`. Legacy single-purpose endpoint.

### Unified Maintenance Tick (admin auth or cron secret, **preferred**)

`POST /api/v1/admin/orchestration/maintenance/tick` — runs all periodic maintenance tasks in one call. **Returns `202 Accepted`** as soon as `processDueSchedules()` has claimed and fired any due schedules; the remaining ten tasks run as a background chain inside the same overlap guard and log per-task results when they settle. Each background task also has a minimum interval, so most ticks run only a subset — see the table below.

`GET` on the same path does the same for a cron. It accepts `Authorization: Bearer $CRON_SECRET`, checked against the `CRON_SECRET` environment variable with no database call (#1130), or an admin API key, and refuses a browser session with `403`. It exists for Vercel Cron, which can send nothing but a `GET` with `Authorization: Bearer $CRON_SECRET`, and any other cron can use it the same way. A session is refused because a session cookie travels with a cross-site link, so a `GET` that accepted one would let any page make a signed-in admin's browser fire a tick.

**Set `CRON_SECRET` to a random value** (`openssl rand -base64 32`), at least 32 characters. A shorter one, or one with leading or trailing whitespace (a trailing newline from a piped `vercel env add` counts), is ignored: the request falls through to the admin-key check and gets a `401`, and the tick logs `CRON_SECRET is set but ignored` once per process, saying why. It is read from `process.env`, not the core env schema, so a fork that already declares `CRON_SECRET` in `lib/app/env.ts` keeps working. **On a fork that already sets `CRON_SECRET` for its own cron routes, that value now also runs this tick**; on Vercel the variable is project-wide anyway.

An `sk_` API key is never matched as the secret, even when `CRON_SECRET` holds one, which was the setup before #1130. It goes through the admin-key check instead, so revoking the key or demoting its owner still stops it (#746). That check queries: the proxy's rate limiter looks up any `Bearer sk_…` on `/api/v1/admin/orchestration/` and caches the answer for only 60 seconds, and `resolveApiKey` reads the key and writes `lastUsedAt`. So an idle tick is not free with an `sk_` key, in `CRON_SECRET` or anywhere else.

The secret is checked before `withAdminAuth`, so the authorization policy's `canAdminister` is not asked about a request that carries it. That is by design: the tick is system work, and safe mode must not stop it. A fork that wants its policy to decide sets `CRON_SECRET` to an admin `sk_` key instead, which goes through the guard. See [Outside the seam by design](../auth/authorization.md#outside-the-seam-by-design-the-maintenance-cron).

**The background chain runs under `after()` (t-844).** On a serverless host the invocation can be frozen as soon as the response is sent, which would silently stop every task below. `runMaintenanceTick()` returns the chain as `background`, and the route passes it to Next's `after()`, which keeps the invocation alive until it settles (Vercel runs it under `waitUntil`). The route sets `maxDuration = 300` (Vercel's Fluid default and the Hobby ceiling). That is the whole invocation's budget, sweep and chain together, whereas the watchdog gives each of them five minutes, so on a host that enforces `maxDuration` a slow sweep shortens the chain. `HEAD` answers `405`, because Next would otherwise run the `GET` handler for it. `after()` is not called inside `run-tick.ts` because the dev ticker in `instrumentation.ts` runs outside any request, where `after()` throws; there the chain runs on the long-lived process. A caller of `runMaintenanceTick()` from a request handler must hand `background` to `after()` the same way. The chain never rejects.

**Every engine drain is kept alive the same way (t-846).** `drainEngine` hands its own run to `keepRunningAfterResponse` (`lib/api/after-response.ts`), which passes it to `after()`. So the runs the tick starts (a fired schedule, a recovered `pending` row, a re-driven orphan) and the inbound trigger's run are held past the response, and a caller may still write `void drainEngine(...)`. `resumeApprovedExecution` awaits its drain, and the approve routes that resume a run hand that whole promise to the helper. Next allows nested `after()` calls, so a drain registered from inside the background chain is held too. Where there is no request scope (the dev ticker, scripts, unit tests), `after()` throws and the drain runs on the long-lived process as before. The schedules tick, inbound and resuming approve routes set `maxDuration = 300`, as the maintenance tick does. A run still going when the budget ends is cut off and recovered by a later tick: a `pending` row by the pending sweep, a `running` one by the orphan sweep once its lease lapses. Each orphan re-drive uses one of `MAX_RECOVERY_ATTEMPTS`, so a step that needs longer than the budget ends as recovery exhausted.

**What a run detaches is held too (t-903).** The engine and the scheduler start some work without awaiting it. `dispatchWebhookEvent`, `emitHookEvent`, `logCost` and the lease-event writes (`recordReleaseEvent` and the rest in `engine/lease.ts`) each register their own work with `keepRunningAfterResponse`. So a caller that does not await them is covered wherever it is, provided it calls them while a request, or an enclosing `after()` task such as a drain, is still open. A call made from a timer after everything has settled is not held, because there is nothing left to hold it open. `emitHookEvent`'s dispatch settles once each hook's first attempt has, so its one hold covers the deliveries. The `approval_required` and `execution_crashed` dispatches, which read display names first, are wrapped where they are started. In-process retry timers are not held: a frozen process loses them, and the tick's retry sweeps (`processPendingRetries`, `processPendingHookRetries`) send them instead.

#### Every production host needs an external cron

The in-process ticker in `instrumentation.ts` runs **only in development**. In production nothing calls the tick unless something outside the app does, on every host: Vercel, a container, or a VPS. Without it the app serves traffic and `/api/health` reports OK, but schedules never fire, retries never drain, stuck runs are never reaped and retention never runs.

Call the `GET` every minute with `CRON_SECRET` (see above):

```bash
# crontab on a VPS or container host. cron runs with almost no environment,
# so set the secret in the crontab itself (or source it in a wrapper script):
CRON_SECRET=your-random-secret
* * * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  https://yourdomain/api/v1/admin/orchestration/maintenance/tick
```

An admin API key (`admin` scope, minted by a platform admin; see [API Keys](./api-keys.md)) works too, on the `GET` or the `POST`, but each call then queries the database before the idle gate can answer.

On Vercel, set `CRON_SECRET` and add the cron to `vercel.json` — see [Vercel: Maintenance tick cron](../deployment/platforms/vercel.md#maintenance-tick-cron), which also covers the Hobby plan's once-a-day limit. Per-platform notes are in [hosting requirements](./meta/hosting-requirements.md).

1. `processDueSchedules()` — workflow cron schedules **(awaited synchronously)**
2. `processPendingRetries()` — webhook subscription delivery retry queue _(background)_
3. `processPendingHookRetries()` — event-hook delivery retry queue _(background)_
4. `processOrphanedExecutions()` — re-drive `running` executions whose lease has expired (lease-aware crash recovery) _(background)_
5. `reapZombieExecutions()` — mark stale `running` executions as `failed`, 30 min threshold (absolute backstop) _(background)_
6. `backfillMissingEmbeddings()` — re-embed messages that failed initial embedding _(background)_
7. `enforceRetentionPolicies()` — delete conversations past per-agent retention window, prune old webhook deliveries, cost log rows, execution and evaluation history _(background)_
8. `processPendingExecutions()` — recover orphaned `pending` workflow executions _(background)_
9. `processPendingEvaluationRuns()` — drive one time-slice of the queued dataset-evaluation runs _(background)_
10. `enforceSystemRetentionPolicies()` — prune the admin and MCP audit logs (system tables, no org) _(background)_
11. `reconcilePlatformAgentsIfStale()` — bring an org's platform agents in line with the running code, when its stored registry digest is behind ([platform agents](./platform-agents.md)) _(background)_

**Per-task minimum intervals (#442) and tenant scope (§108).** The background tasks do **not** all run on every tick. Each declares the shortest gap at which running it can still find work, and whose rows it acts on, in `lib/orchestration/maintenance/platform-jobs.ts`:

| Task                       | Interval   | Scope   | Why                                                                       |
| -------------------------- | ---------- | ------- | ------------------------------------------------------------------------- |
| `webhookRetries`           | every tick | per-org | backoff starts at 10s — a throttle would miss the first retry             |
| `hookRetries`              | every tick | per-org | same 10s / 60s / 300s backoff                                             |
| `orphanSweep`              | 2 min      | per-org | the lease is 3 min, so a faster sweep provably finds nothing              |
| `zombieReaper`             | 5 min      | per-org | its own stale threshold is 30 min                                         |
| `embeddingBackfill`        | 15 min     | per-org | best-effort re-embed of a failed write; the anti-join is unindexed        |
| `retention`                | 1 hour     | per-org | windows are measured in days                                              |
| `pendingExecutionRecovery` | 2 min      | per-org | its own stale-pending threshold is 2 min                                  |
| `evaluationRuns`           | every tick | per-org | the worker drives one time-slice per tick, so cadence is throughput       |
| `auditLogRetention`        | 1 hour     | system  | the two audit tables have no org column — once, not once per org          |
| `platformAgents`           | 15 min     | per-org | catches up an org behind the running code or missing a declared row       |
| `pendingErasures`          | every tick | system  | a throttled run reports no work, and the idle gate must not skip it       |
| `waitlistRetention`        | 1 hour     | per-org | windows are days and months (§125); one read for an org with no entries   |
| `orgCreatedHooks`          | 15 min     | system  | retries a failed org-created hook (t-1061); no read if none registered    |
| `abandonedSignupOrgs`      | 1 hour     | system  | deletes orgs a failed signup left (t-1062); one is abandoned after 1 h    |
| `signupPlans`              | 15 min     | system  | applies a free plan a signup chose once its setup is done (t-1096)        |
| `usageReports`             | 5 min      | system  | counts and sends each closed billing period's usage (t-1097)              |
| `usageNotices`             | 15 min     | system  | tells an org near or at a warn item's allowance (t-1097)                  |
| `aiChargeSweep`            | every tick | per-org | charges a cost row the inline charge missed (§144 t-1216)                 |
| `balanceExpiry`            | 1 hour     | per-org | lapses lots past their date; a period's plan allowance (t-1216)           |
| `financialRecordRetention` | 1 day      | system  | deletes an erased org's lots, ledger and payments after 7 years (t-1216)  |
| `balanceTopUps`            | every tick | per-org | charges a marked account's top-up; follows one in flight (t-1218)         |
| `aiChargeSettle`           | every tick | system  | decides and charges AI use made while billing setup was broken (t-1240)   |
| `embeddingSwitch`          | every tick | system  | re-embeds every org's chunks for a running embedding switch (§132 t-1252) |
| `problemLogRetention`      | 1 hour     | system  | deletes every org's expired problem log entries, once (t-1269)            |

**Tick duration grows with the org count, and the overlap guard does not.**
`forEachOrg` is sequential, so at `multi` a per-org task costs roughly its
single-org cost × the number of active orgs, and the awaited schedules sweep
does the same before the route returns its 202. The background chain's
watchdog is a fixed five minutes (`BACKGROUND_TASK_MAX_MS` in `run-tick.ts`),
applied twice — once to the awaited schedules sweep and again, re-armed, to
the background chain, so the two phases do not share one allowance. If either
runs past it the watchdog releases the overlap guard, and the next tick starts
its sweeps alongside the still-running ones. Every task is
idempotent and the schedule claim is an optimistic lock, so that overlap is
safe rather than corrupting — but it is wasted work, and at a few hundred
active orgs it becomes the normal case rather than an incident. The design
record's revisit trigger is that scale: the fix is to stop iterating every org
every tick (a per-tick org budget with rotation, or a system-scoped scan that
enters `runAsOrg` per row), and the `scope` field is where that change lands.
A deployment approaching it should watch the `totalDurationMs` in the
completion log line against its cron interval.

**Scope.** A `per-org` task runs once per active org through `forEachOrg`, each run inside that org's tenant context (`source: 'job'`): its creates are stamped with the org and, at `TENANCY_MODE=multi`, the `org_isolation` policies confine its reads and writes to that org — so a `take: 50` in the task body is a per-org cap. A `{ system: reason }` task runs once under `runAsSystem`, the audited bypass, and the reason is logged on every entry. Every task that touches a tenant-owned table is per-org, including the ones that look like global queue drains: the reaper writes lease events, recovery and the scheduler start the engine, the evaluation worker writes cases, and under the system scope nothing is stamped, so each would have written a `NULL`-org row. The schedules sweep runs per org the same way (a due schedule's execution, and everything the engine writes for it, carries the schedule's org — the background drain keeps the scope it was started in), and the idle gate's horizon read (`getNextScheduleRunAt`, the earliest next run across every org) is the one system-scoped read in the tick. At `single` the one org is the install org, every per-org task runs exactly once, and the completion line keeps the shape it always had; at `multi` a per-org task's entry in that line is the fold across orgs — numeric fields summed, arrays concatenated, plus `orgs` (how many ran) and `orgErrors` (which failed, each contained so the next org still runs). A tick fired from an admin's browser session does not run inside that admin's org: every task enters its own scope. The runner is `lib/orchestration/maintenance/job-scope.ts`; see [`tenancy/context.md`](../tenancy/context.md).

A task held back by its interval reports the string `'skipped'` under its own key in the completion log line — reported rather than omitted, so "did the sweep run?" is answerable from the logs. Intervals are **start-to-start** and held **in process memory**: persisting them would cost a DB round-trip per task per tick, which is the cost the throttle exists to remove. Consequences, both benign because every throttled task is idempotent: each instance in a multi-instance deployment keeps its own clock (so a task runs roughly once per instance per interval), and a restart re-arms everything immediately.

The same table also gives each task an **in-flight latch** — a task still running from an earlier tick is never started a second time, even after the liveness watchdog below releases the overlap guard.

Forks add their own recurring work through `registerAppJob`, which shares the throttle mechanism (`job-clock.ts`) but keeps a separate registry and clock, so a fork job named `retention` cannot throttle Sunrise's sweep — see [App jobs](#app-jobs--the-fork-seam-on-the-tick) below.

**Response shape:**

```jsonc
{
  "success": true,
  "data": {
    "schedules": { "processed": 2, "succeeded": 2, "failed": 0, "errors": [] },
    "backgroundTasks": [
      "webhookRetries",
      "hookRetries",
      "orphanSweep",
      "zombieReaper",
      "embeddingBackfill",
      "retention",
      "pendingExecutionRecovery",
      "evaluationRuns",
      "auditLogRetention",
      "platformAgents",
      "pendingErasures",
      "waitlistRetention",
      "orgCreatedHooks",
      "abandonedSignupOrgs",
      "signupPlans",
      "usageReports",
      "usageNotices",
      "aiChargeSweep",
      "balanceExpiry",
      "financialRecordRetention",
      "balanceTopUps",
      "aiChargeSettle",
      "embeddingSwitch",
      "problemLogRetention",
    ],
    "durationMs": 47,
  },
}
```

A tick the idle gate skipped returns **200** with `{ skipped: true, reason: 'idle' | 'previous tick still running' }` instead — see below.

At `TENANCY_MODE=multi` with more than one active org, `schedules` is the fold across orgs rather than one sweep's counters — `{ "orgs": 2, "processed": 4, "succeeded": 3, "failed": 1, "errors": [...] }`, plus `orgErrors: [{ orgId, error }]` for any org whose sweep threw. A `single` install (one org) sees the shape above unchanged.

The schedules result is concretely reported. Per-task background results are NOT in the response — they are written to the application logger as `Maintenance tick background tasks completed` once the chain settles. This decouples HTTP duration from retention-sweep / embedding-backfill runtime so external cron callers can use a short HTTP timeout (e.g. 30s) without ever cutting off mid-task. Engine work inside `processDueSchedules` runs in the background (each drain handed to `after()`), so the synchronous portion only includes DB-claim work.

### The idle gate — a tick that does no database work at all

Per-task intervals cut how much a tick does; they cannot make it do **nothing**, and nothing is what a scale-to-zero Postgres (Neon, Aurora Serverless v2) needs before it will autosuspend. One query a minute defeats a 5-minute autosuspend timer exactly as effectively as twenty do.

So a sweep that finds nothing arms the **idle gate** (`lib/orchestration/maintenance/idle-gate.ts`), and subsequent ticks return before any Prisma call:

```jsonc
// 200 OK — no database round-trips were made
{
  "success": true,
  "data": { "skipped": true, "reason": "idle", "resumesAt": "2026-07-30T12:30:00.000Z" },
}
```

**Why skipping is sound.** Every latency-critical task's future work is announced by a timestamp column only a _request_ can write — `nextRetryAt` on the two delivery tables (written by the dispatch paths, which also arm the in-process `setTimeout` that does the actual retry; the tick's drain is a crash backstop), `AiWorkflowSchedule.nextRunAt`, a queued evaluation run, a `pending` execution, an embedding switch's `state`. On a genuinely idle deployment there is no writer, so the state cannot change between ticks.

Three things keep that argument honest:

| Mechanism                   | What it prevents                                                                                                                                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The horizon**             | Arming takes the earliest known future work — the next `nextRunAt` (one indexed lookup via `getNextScheduleRunAt`) and the shortest registered app-job interval. A schedule due in 40s still fires in 40s.                                                |
| **The cap**                 | `MAINTENANCE_IDLE_MAX_SKIP_MS` (default 30 min) bounds how long the gate may skip without re-checking, so a write this process could not observe is picked up within that window rather than never.                                                       |
| **`noteMaintenanceWork()`** | Request paths that create tick-owned work — delivery retry scheduled, schedule created/edited, evaluation run queued, execution enqueued by a trigger, embedding switch started or cut over — disarm the gate immediately instead of waiting for the cap. |

An embedding switch waiting for a provider that does not answer, is overloaded or limits the rate counts as work, so the tick keeps trying until it is back; one stopped by a spend cap, a refused key or a provider switched off does not ([which, and why](./embedding-switch.md#when-the-provider-fails)).

The gate refuses to arm at all unless the sweep proved there was nothing to do: any task that found something, any task that **failed**, a fired schedule, an errored schedules sweep, a failed horizon probe, or work a request noted while the sweep ran all leave it disarmed. Not knowing the state is precisely the case where skipping is unsafe.

**Tuning.** Lowering the cap does not make schedules more punctual — the horizon already handles that — it only shortens how long an unobservable write can go unnoticed:

- **Single instance on scale-to-zero Postgres:** leave the default, or raise it above your autosuspend timer so the compute can actually idle. This is the setting the feature exists for.
- **Multiple instances:** lower it (5 min is a reasonable choice). Each instance keeps its own gate, so instance A can be armed while instance B takes the write.
- **`MAINTENANCE_IDLE_MAX_SKIP_MS=0`:** gate disabled, every tick sweeps — the pre-#442 behaviour.

State is per-process by necessity (and on `globalThis`, because `next dev` gives the in-process ticker and the route handlers separate copies of the module): persisting a `lastTickAt` would cost exactly the query per tick the gate exists to remove, and a DB-backed "should I skip?" switch is self-defeating for the same reason. A fresh instance starts **disarmed**, so a cold start always sweeps.

**Forcing a sweep:** `POST …/maintenance/tick?force=1` ignores the gate. It does not bypass the overlap guard, which protects against concurrency rather than repetition. A forced sweep that finds nothing re-arms the gate as usual.

**Overlap protection:** A module-level `tickRunning` flag wraps the **entire** chain — synchronous schedules plus background tasks. If a tick is still running (synchronous _or_ background) when the next cron fires, the endpoint returns `{ skipped: true }` immediately. The guard releases when the background chain settles. A 5-minute liveness watchdog force-releases the guard if the background chain hangs (logs `Maintenance tick: background chain exceeded max duration` as the operational signal), and a per-tick monotonic token prevents a late-settling old chain from accidentally releasing a newer tick's guard. See [Resilience — Maintenance Tick Overlap Protection](./resilience.md#maintenance-tick-overlap-protection) for the full discussion.

**Deployment:** Configure one external cron to call this endpoint every 60 seconds:

```bash
* * * * * curl -s -H "Authorization: Bearer $CRON_SECRET" https://your-app/api/v1/admin/orchestration/maintenance/tick
```

#### Cadence on a scale-to-zero database

If your Postgres autosuspends when idle (Neon, Aurora Serverless v2, paused Supabase), the tick used to bill you for a database that was never allowed to sleep: it did a fixed amount of work every 60 seconds whether or not there was anything to do, and autosuspend keys off compute idle time, so **one** query a minute defeats a 5-minute timer exactly as effectively as twenty. A deployment with near-zero traffic was billed as if it ran continuously — ~730 h/month.

The idle gate above is the fix, and it works at the documented 60s cadence: the ticks still fire, they just cost nothing, **provided the cron authenticates with a random `CRON_SECRET`**. An `sk_` key, as `CRON_SECRET` or in a `POST`, queries the database on the way in and keeps it awake (#1130). Keep `* * * * *` with a random secret and you get punctual workflow schedules **and** an idle database.

Slow the cron down only for the _other_ cost — one serverless invocation per minute:

```bash
*/5 * * * * curl -s -H "Authorization: Bearer $CRON_SECRET" https://your-app/api/v1/admin/orchestration/maintenance/tick
```

State the price plainly before choosing this: **a workflow schedule can only be as punctual as the cron that drives it.** At `*/5`, a schedule set to run every minute fires every five, and any schedule fires up to 5 minutes late. Nothing is lost — the sweeps are idempotent and catch up on the next fire — but "why did my 9:00 report arrive at 9:04?" has this as its answer.

Checklist for a scale-to-zero deployment:

| Setting                        | Value                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| Cron cadence                   | `* * * * *` — the gate makes idle ticks free                                                       |
| Cron credential                | a random `CRON_SECRET` on the `GET`, never an `sk_` key                                            |
| `MAINTENANCE_IDLE_MAX_SKIP_MS` | default (30 min), or above your autosuspend timer                                                  |
| Instances                      | one, or lower the cap — each instance keeps its own gate, and a fresh one sweeps on its first tick |
| Admin tabs left open           | fine — `useHealthCheck` pauses `SELECT 1` polling when hidden                                      |

Verify it works the way any query-count claim should be verified — enable Prisma query logging and watch an idle deployment. After the first sweep arms the gate you should see **no** queries until the horizon, then one short burst.

**Dev-only in-process ticker.** `instrumentation.ts` arms a 60s `setInterval` that calls `runMaintenanceTick()` directly when `NODE_ENV === 'development'` (first fire ~3s after server startup, after the dev compile warm-up). This is dev-only because production deploys an external cron that is authoritative and survives serverless cold starts; the dev ticker just prevents the "I queued an eval run, why didn't it move?" friction. Opt out with `SUNRISE_DISABLE_DEV_TICK=1` when you want to test the manual flow. The HTTP route and the dev ticker share the same body (`lib/orchestration/maintenance/run-tick.ts`) so the overlap guard, watchdog, and task chain stay identical across both callers.

**Operational note — log message change.** The previous synchronous tick wrote a single `Maintenance tick completed` log line containing all per-task results. With background execution, the per-task results are now written from the background chain's `.then()` as `Maintenance tick background tasks completed` once the chain settles. Any log-based dashboard or alert keyed on the old `Maintenance tick completed` string needs to be updated to match the new message before relying on it. The synchronous response itself only carries the `schedules` result and the `backgroundTasks` name list — see the response shape above.

### Webhook Trigger (API key auth required)

`POST /api/v1/webhooks/trigger/:slug` — starts a workflow execution using the request body as input. Requires a bearer token with the `webhook` scope (or `admin`). Only active workflows can be triggered.

The `:slug` parameter is validated against `slugSchema` (lowercase alphanumeric + hyphens, max 100 chars). Malformed slugs return `400 VALIDATION_ERROR` before reaching the database.

Authentication: `Authorization: Bearer sk_...` header. Create keys with `scopes: ["webhook"]` via `POST /api/v1/user/api-keys`. Per-key rate limiting is supported via the `rateLimitRpm` field on `AiApiKey` — when set, it overrides the global rate limit for that key.

Returns `{ executionId, workflowId, workflowSlug, status: 'pending' }` with status 201.

### Inbound Triggers (channel-specific signature auth)

For senders that can't issue an `Authorization: Bearer sk_…` API-key header — Slack, Postmark inbound parse, generic-HMAC senders — use the inbound-triggers route family at `POST /api/v1/inbound/:channel/:slug` instead. Each channel ships with a verified signature scheme (Slack signing-secret HMAC, Postmark Basic auth, generic HMAC over body) and a normalised payload shape so workflow templates reference fields like `{{ trigger.event.text }}` (Slack) or `{{ trigger.from.email }}` (Postmark).

The webhook-trigger endpoint above stays appropriate when YOU control the sender (internal services, Zapier/n8n/Make, your own automation): one bearer token, opaque body. The inbound-triggers route is for **named third-party systems** where the signature scheme is dictated by the vendor and per-channel payload normalisation matters.

See [Inbound triggers](./inbound-triggers.md) for the full guide — quick-start per channel, normalised payload tables, replay-protection model, and the adapter authoring contract.

## Validation Schemas

- `createScheduleSchema` — `name` (required), `cronExpression` (required), `inputTemplate` (optional JSON), `isEnabled` (optional boolean), `scope` (optional flat string→string map)
- `updateScheduleSchema` — all fields optional; `scope` accepts `null` to clear (persisted via the `Prisma.DbNull` sentinel)

Both defined in `lib/validations/orchestration.ts`.

## Cron Expression Format

Standard 5-field cron: `minute hour day-of-month month day-of-week`

Examples:

- `0 9 * * *` — daily at 9:00
- `*/5 * * * *` — every 5 minutes
- `0 9 * * 1-5` — weekdays at 9:00
- `0 0 1 * *` — first of each month at midnight

Parsed by `cron-parser` v5 (`CronExpressionParser`).

**Timezone:** All cron expressions are evaluated in the server's system timezone (typically UTC in production). There is no per-schedule timezone override. If the server timezone changes (e.g., during a migration), existing schedules will shift accordingly. Plan cron expressions in UTC to avoid ambiguity.

## Webhook SSRF Protection

Webhook subscription URLs are validated via Zod schema refinements that call `checkSafeProviderUrl()` from `lib/security/safe-url.ts`. This prevents admins from pointing webhooks at internal services (RFC1918 ranges, cloud metadata endpoints like `169.254.169.254`, etc.). Validation runs on both `POST /webhooks` (create) and `PATCH /webhooks/:id` (update, if URL is present).

## Webhook Management UI

Full CRUD for webhooks is available at `/admin/orchestration/event-subscriptions` (page label: "Event Subscriptions"). See [Webhook Management UI](../admin/orchestration-webhooks.md).

## App jobs — the fork seam on the tick

Forks that need their own periodic work register it on the existing maintenance
tick rather than standing up a second scheduler.

`lib/orchestration/maintenance/app-jobs.ts` holds the registry;
`lib/app/jobs.ts` is the fork-owned scaffold that fills it (ships empty, so
vanilla Sunrise pays nothing — `runDueAppJobs()` short-circuits on an empty
registry).

```typescript
// lib/app/jobs.ts
import { registerAppJob } from '@/lib/orchestration/maintenance/app-jobs';

export function initAppJobs(): void {
  registerAppJob({
    name: 'app:prune-draft-invoices',
    intervalMs: 6 * 60 * 60 * 1000,
    run: async () => ({ pruned: await pruneDrafts() }),
    // Optional. Omitted = 'per-org': the job runs once per active org, inside
    // that org's tenant context. `{ system: 'why' }` runs it once under the
    // audited bypass — for a table with no `orgId` only.
    scope: 'per-org',
  });
}
```

| Export                  | Purpose                                                         |
| ----------------------- | --------------------------------------------------------------- |
| `registerAppJob(job)`   | Register. Idempotent by `name` — re-registering replaces.       |
| `getAppJobs()`          | Registered jobs in first-registration order (admin surface).    |
| `runDueAppJobs(now?)`   | Called by the tick. Returns a per-job summary for its log line. |
| `JobScope` (type)       | `'per-org' \| { system: string }` — the `scope` field's values. |
| `DEFAULT_APP_JOB_SCOPE` | `'per-org'`: what a registration with no `scope` gets.          |

Semantics — the first three are shared with the platform's own tasks, which use
the same `job-clock.ts` mechanism (#442):

- **`intervalMs` is a minimum gap, not a guarantee.** Last-run times are
  in-process, so a multi-instance deployment runs each job about once per
  instance per interval and a restart re-arms everything. Jobs must be
  idempotent. Exactly-once cluster-wide needs a lease — see `execution-reaper`.
- **The clock is start-to-start.** `lastRunAt` is stamped before `run()`, not
  after.
- **A job still in flight is skipped**, however long ago it became due, so a job
  slower than its own interval cannot stack up concurrent runs.
- **`intervalMs` that is non-positive or `NaN` is refused at registration** and
  logged, rather than defaulted to something that would run every tick.
- **Failures are contained.** Jobs run in parallel and one failing never affects
  the tick or another job. Where the failure is reported depends on the scope:
  a per-org job on an install with several orgs has each org's throw contained
  by the runner and listed under `orgErrors` in that job's own summary; with a
  single org — and for a system-scoped job — the throw reaches the registry,
  which logs `app job failed` and folds `{ error }` into the summary.
- **Every job runs inside a tenant scope (§108).** `scope` defaults to
  `'per-org'`: `runDueAppJobs` runs the job once per active org through
  `forEachOrg`, each run inside that org's context, so its Prisma calls see and
  stamp that org's rows only. At `TENANCY_MODE=single` that is the install org
  and the job behaves exactly as it did before the field existed. At `multi`
  the summary entry becomes the fold across orgs (`{ orgs, ...counters,
orgErrors? }`; a failing org is contained and the next one still runs).
  `{ system: 'reason' }` runs the job once under the audited bypass with the
  reason logged — for work on a table with **no** `orgId` only, because nothing
  is stamped in that scope and a tenant-owned create there lands with no org.
  See [`tenancy/context.md`](../tenancy/context.md).
- **`initAppJobs()` runs once, lazily, latched before it runs** — a throwing init
  degrades to "no app jobs" instead of retrying every tick, and jobs registered
  **before** the throw are rolled back. Without that, a job registered before the
  throw ran on every tick forever from a config its author believed had not
  loaded, and held the idle gate open at its own interval — a permanent cost, not
  a one-off. See [Fork Init Seams](../architecture/fork-init-seams.md).

Jobs not yet due are reported as `skipped: <count>` in the summary, so the
cadence is visible in the tick log rather than inferred from silence.

See [`CUSTOMIZATION.md` §4](../../CUSTOMIZATION.md#4-configuration--environment--the-libapp-surface).

## Retention Pruning

`enforceRetentionPolicies()` in `lib/orchestration/retention.ts` is the tenant sweep — it runs per org (the `retention` task above) and handles these types of cleanup; the two system audit tables are pruned once, by `enforceSystemRetentionPolicies()` (the `auditLogRetention` task):

1. **Conversation retention** — per-agent `retentionDays` field. Conversations last changed before the window, with no message inside it, are cascade-deleted (messages, embeddings, cost logs).
2. **Webhook subscription delivery pruning** — `pruneWebhookDeliveries()` reads `webhookRetentionDays` from the global `AiOrchestrationSettings` singleton. Skips if null.
3. **Event-hook delivery pruning** — `pruneHookDeliveries()` shares the same `webhookRetentionDays` setting — event-hook deliveries are the same class of dispatch-audit data as subscription deliveries. Skips if null.
4. **Cost log pruning** — `pruneCostLogs()` reads `costLogRetentionDays` from the same settings row. Skips if null.
5. **Admin audit log pruning** (system sweep) — `pruneAuditLogs()` reads `auditLogRetentionDays` from the same settings row. Skips if null (the default — the audit trail is immutable unless operators opt in). `AiAdminAuditLog` has no org, so this runs once under the system scope, not once per org.

All the prune functions accept an optional `maxAgeDays` parameter to override the settings lookup. Configure retention via the admin settings API (`PATCH /api/v1/admin/orchestration/settings`).
