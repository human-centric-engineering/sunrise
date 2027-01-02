/**
 * Sunrise's own recurring maintenance tasks, with a minimum interval each.
 *
 * Before #442 all eight of the tasks that existed then ran on **every** tick. At the documented 60s cadence
 * that meant the retention sweep (whose windows are measured in days) ran 1,440
 * times a day and the embedding backfill full-scanned the message table just as
 * often. On a scale-to-zero Postgres (Neon, Aurora Serverless v2) the compute
 * never idles, so a deployment with no traffic bills as if it ran flat out.
 *
 * Each task now declares the shortest gap at which running it can still find
 * work. The intervals below are derived from each task's own thresholds, not
 * picked for taste — see the table in
 * `.context/orchestration/scheduling.md`.
 *
 * ## Every task declares whose rows it acts on (§108 t-711)
 *
 * A task's `scope` says which tenant context it runs in — see `job-scope.ts`
 * for the two values and why the default is per-org. Every task that touches
 * a tenant-owned table is `'per-org'`: it runs once per org inside that org's
 * scope, so its creates are stamped and, at `multi`, its reads and writes are
 * confined by the policies — the `take: 50` in a task body is a per-org cap.
 * Only the prune of the two system audit tables runs under the audited
 * `{ system }` scope. Before this, at `multi`, every task threw `No tenant
 * context` on its first query and nothing ran.
 *
 * ## Why not `registerAppJob`?
 *
 * The fork seam is keyed by name and documented as replace-on-re-register, so a
 * fork registering `retention` would silently disable Sunrise's own sweep. It
 * would also change what the already-shipped `getAppJobs()` returns. Platform
 * tasks therefore get their own table and their own clock.
 *
 * @see lib/orchestration/maintenance/run-tick.ts — the consumer
 * @see lib/orchestration/maintenance/job-clock.ts — the throttle mechanism
 * @see lib/orchestration/maintenance/app-jobs.ts — the fork-owned equivalent
 */

import { logger } from '@/lib/logging';
import { createJobClock } from '@/lib/orchestration/maintenance/job-clock';
import { runScopedJob, type JobScope } from '@/lib/orchestration/maintenance/job-scope';
import {
  processOrphanedExecutions,
  processPendingExecutions,
} from '@/lib/orchestration/scheduling';
import { processPendingRetries } from '@/lib/orchestration/webhooks/dispatcher';
import { processPendingHookRetries } from '@/lib/orchestration/hooks/registry';
import { reapZombieExecutions } from '@/lib/orchestration/engine/execution-reaper';
import {
  backfillMissingEmbeddings,
  removeSwitchedOutMessageEmbeddings,
} from '@/lib/orchestration/chat/message-embedder';
import {
  enforceRetentionPolicies,
  enforceSystemRetentionPolicies,
} from '@/lib/orchestration/retention';
import { processPendingEvaluationRuns } from '@/lib/orchestration/evaluations/run-worker';
import { reconcilePlatformAgentsIfStale } from '@/lib/orchestration/agents/reconcile-platform-agents';
import { createPlatformAgentCatalogue } from '@/lib/orchestration/agents/platform-agents';
import { requireOrgId } from '@/lib/tenancy/context';
import { processPendingErasures } from '@/lib/privacy/erasure-requests';
import { runWaitlistRetention } from '@/lib/waitlist/retention';
import { retryOwedOrgCreatedHooks } from '@/lib/tenancy/org-created-hooks';
import { sweepAbandonedSignupOrgs } from '@/lib/tenancy/signup-org';
import { applyWaitingFreeSignupPlans } from '@/lib/billing/signup-plan';
import { runUsageReports } from '@/lib/billing/usage-report';
import { runUsageNotices } from '@/lib/billing/usage-notices';
import { aiChargeSweep } from '@/lib/billing/balance/charge';
import { settleUnknownCharges } from '@/lib/billing/balance/settle-unknown';
import { balanceExpiry, pruneDetachedFinancialRecords } from '@/lib/billing/balance/expiry';
import { balanceTopUps } from '@/lib/billing/balance/top-up-job';
import { pruneProblems } from '@/lib/problem-log/retention';
import { runEmbeddingSwitchJob } from '@/lib/orchestration/knowledge/embedding-switch/reembed';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** What one task run reports back: its own summary value, plus "did it find anything". */
export interface PlatformJobOutcome {
  /** The task's return value, folded into the tick's completion log line. */
  result: unknown;
  /**
   * Did this run find anything? The idle gate (#442) refuses to arm when any
   * task says yes, because "found something" means either the deployment is
   * active or a batch cap left more behind.
   */
  foundWork: boolean;
}

/** A platform maintenance task and the shortest gap worth running it at. */
export interface PlatformJob {
  /** Stable name — appears in the tick's log line and in the route's `backgroundTasks`. */
  name: string;
  /** Minimum gap between starts, in ms. `0` means every tick. */
  intervalMs: number;
  /**
   * Whose rows the task acts on: once per org inside each org's scope, or once
   * under the audited system scope with the stated reason. Required — a
   * platform task with no declared scope is the state §108 removed.
   */
  scope: JobScope;
  /** Run the task inside its scope and classify its outcome. */
  run: (orgIds?: readonly string[]) => Promise<PlatformJobOutcome>;
}

/**
 * Build a job entry. The generic keeps each `foundWork` predicate checked
 * against its own task's result type; `runScopedJob` evaluates it per org on
 * that type and ORs the answers, which is what lets `PlatformJob` erase the
 * type without a cast.
 */
function job<T, R = undefined>(spec: {
  name: string;
  intervalMs: number;
  scope: JobScope;
  /**
   * State for one run of the job, shared by every org that run visits — made
   * when the job starts, dropped when it ends. For reads that are the same
   * for every org (t-816).
   */
  perRun?: () => R;
  run: (shared: R | undefined) => Promise<T>;
  foundWork: (result: T) => boolean;
}): PlatformJob {
  return {
    name: spec.name,
    intervalMs: spec.intervalMs,
    scope: spec.scope,
    run: (orgIds) => {
      const shared = spec.perRun?.();
      return runScopedJob({
        name: spec.name,
        scope: spec.scope,
        run: () => spec.run(shared),
        foundWork: spec.foundWork,
        orgIds,
      });
    },
  };
}

/**
 * Order is contract: the route publishes it as `backgroundTasks` and the
 * documented response shape lists it. Append, don't reorder.
 *
 * Intervals and scopes:
 *
 * | Task                      | Interval | Scope   | Why                                                                |
 * | ------------------------- | -------- | ------- | ------------------------------------------------------------------ |
 * | `webhookRetries`          | every    | per-org | backoff starts at 10s — throttling would miss the first retry       |
 * | `hookRetries`             | every    | per-org | same 10s/60s/300s backoff                                          |
 * | `orphanSweep`             | 2 min    | per-org | lease is 3 min, so a faster sweep provably finds nothing            |
 * | `zombieReaper`            | 5 min    | per-org | its own stale threshold is 30 min                                   |
 * | `embeddingBackfill`       | 15 min   | per-org | best-effort re-embed of a failed write; unindexed anti-join         |
 * | `retention`               | 1 hour   | per-org | windows are measured in days                                        |
 * | `pendingExecutionRecovery`| 2 min    | per-org | its own stale-pending threshold is 2 min                            |
 * | `evaluationRuns`          | every    | per-org | the worker drives one time-slice per tick, so cadence is throughput |
 * | `auditLogRetention`       | 1 hour   | system  | the two audit tables have no org; once, not once per org            |
 * | `platformAgents`          | 15 min   | per-org | catches up an org behind the running code or what it can reach      |
 * | `pendingErasures`         | every    | system  | a throttled tick would report no work and let the idle gate skip it |
 * | `waitlistRetention`       | 1 hour   | per-org | windows are days and months; entries are tenant-owned (§125)        |
 * | `orgCreatedHooks`         | 15 min   | system  | retries an app's org-created hook that failed at the create (t-1061) |
 * | `abandonedSignupOrgs`     | 1 hour   | system  | deletes orgs a failed signup left; one is abandoned after an hour  |
 * | `signupPlans`             | 15 min   | system  | applies a free signup plan once its org's setup hooks are done      |
 * | `usageReports`            | 5 min    | system  | a closed period settles for 5 min; running totals in a last period  |
 * | `usageNotices`            | 15 min   | system  | tells an org near or at a warn item's allowance, once per window    |
 * | `aiChargeSweep`           | every    | per-org | charges a cost row the inline charge missed within a tick or two   |
 * | `balanceExpiry`           | 1 hour   | per-org | lapses lots past their date; makes a period's plan allowance once  |
 * | `financialRecordRetention`| 1 day    | system  | deletes an erased org's financial records after the app's period   |
 * | `balanceTopUps`           | every    | per-org | charges a marked account's top-up; follows one in flight to its end |
 * | `aiChargeSettle`          | every    | system  | decides and charges AI use made while billing setup was broken      |
 * | `embeddingSwitch`         | every    | system  | a running switch's re-embedding; then what its cut-over left   |
 *
 * `platformAgents` does real work only after a deploy changes the platform
 * agents' definitions, when an org's creation-time reconcile failed, or when
 * a binding the platform picked is no longer its pick (t-798). An org whose
 * definitions name a capability or tag with no row yet is reconciled (reads,
 * and a warning) on every run until the row exists. Every other run is one
 * `Org` read per org, plus the pick's reads where an agent picks its own
 * binding. Fifteen minutes bounds how long a new org can be without its
 * judges and clean-up assistant after a failure, and how long a binding
 * stays behind what the org can reach.
 */
export const PLATFORM_JOBS: readonly PlatformJob[] = [
  job({
    name: 'webhookRetries',
    scope: 'per-org',
    intervalMs: 0,
    run: () => processPendingRetries(),
    foundWork: (retried) => retried > 0,
  }),
  job({
    name: 'hookRetries',
    scope: 'per-org',
    intervalMs: 0,
    run: () => processPendingHookRetries(),
    foundWork: (retried) => retried > 0,
  }),
  job({
    name: 'orphanSweep',
    scope: 'per-org',
    intervalMs: 2 * MINUTE,
    run: () => processOrphanedExecutions(),
    foundWork: (r) => r.recovered > 0 || r.exhausted > 0 || r.errors.length > 0,
  }),
  job({
    name: 'zombieReaper',
    scope: 'per-org',
    intervalMs: 5 * MINUTE,
    run: () => reapZombieExecutions(),
    foundWork: (r) => r.reaped > 0 || r.stalePending > 0 || r.abandonedApprovals > 0,
  }),
  job({
    name: 'embeddingBackfill',
    scope: 'per-org',
    intervalMs: 15 * MINUTE,
    // First, after an embedding switch's cut-over, a batch of the old model's
    // message vectors goes (§132 t-1253); the backfill then re-embeds those
    // messages with the model in use.
    run: async () => {
      const removedOld = await removeSwitchedOutMessageEmbeddings();
      return { ...(await backfillMissingEmbeddings()), removedOld };
    },
    // Something embedded or removed, or a full batch, which may mean more
    // behind it. A failed or refused reply waits for its retry time (t-1016),
    // so a run of only those that did not fill the batch left nothing behind:
    // counting it would keep the idle gate open on an install where nothing
    // can ever be embedded, and a scale-to-zero database awake.
    foundWork: (r) => r.processed > 0 || r.filledBatch || r.removedOld > 0,
  }),
  job({
    name: 'retention',
    scope: 'per-org',
    intervalMs: HOUR,
    run: () => enforceRetentionPolicies(),
    // Every prune is batch-capped too — a non-empty sweep is a reason to look
    // again rather than to go to sleep. `agentsProcessed` is excluded on
    // purpose: it counts agents *examined*, so any deployment with an agent
    // would report work forever and the gate could never arm.
    foundWork: (r) =>
      Object.entries(r).some(
        ([key, value]) => key !== 'agentsProcessed' && typeof value === 'number' && value > 0
      ),
  }),
  job({
    name: 'pendingExecutionRecovery',
    scope: 'per-org',
    intervalMs: 2 * MINUTE,
    run: () => processPendingExecutions(),
    foundWork: (r) => r.recovered > 0 || r.failed > 0 || r.errors.length > 0,
  }),
  job({
    name: 'evaluationRuns',
    scope: 'per-org',
    intervalMs: 0,
    // `claimed` means a run is mid-flight and needs the next tick's time-slice,
    // so this is the predicate that keeps the gate from stalling a batch eval.
    run: () => processPendingEvaluationRuns(),
    foundWork: (r) => r.claimed > 0,
  }),
  job({
    name: 'auditLogRetention',
    intervalMs: HOUR,
    // `AiAdminAuditLog` and `McpAuditLog` are system models — no org column, no
    // policy — so per org this would prune the same rows N times.
    scope: { system: 'auditLogRetention: prune the admin and MCP audit logs (system tables)' },
    run: () => enforceSystemRetentionPolicies(),
    foundWork: (r) => r.auditLogsDeleted > 0 || r.mcpAuditLogsDeleted > 0,
  }),
  job({
    name: 'platformAgents',
    scope: 'per-org',
    intervalMs: 15 * MINUTE,
    // One provider and model catalogue for every org in the run: the tables
    // are global, and only the pick's filters differ by org (t-816).
    perRun: createPlatformAgentCatalogue,
    run: (catalogue) => reconcilePlatformAgentsIfStale(requireOrgId(), { catalogue }),
    // A run that wrote nothing is not work: an org held back by a missing
    // capability or tag is re-read every run until it appears, and counting
    // that would keep the idle gate from ever arming. Writing an org's copy of
    // the patterns knowledge is work — after a deploy it may be all a run did.
    foundWork: (r) =>
      r.result !== undefined &&
      (r.result.created.length + r.result.updated.length + r.result.deactivated.length > 0 ||
        r.result.knowledge === 'created'),
  }),
  job({
    name: 'pendingErasures',
    // Every tick: a tick that throttled it would report it as no work, and
    // the idle gate could then sleep past a pending erasure's next attempt.
    // Two indexed reads when nothing is pending.
    intervalMs: 0,
    // A person's erasure spans every org they belong to, and `eraseUser()`
    // enters the system scope itself at `multi`; per org it would erase the
    // same person once per org.
    scope: { system: 'pendingErasures: finish account deletions a request left pending (t-842)' },
    run: () => processPendingErasures(),
    // Any pending erasure counts, due or not: one waiting out its backoff must
    // keep the idle gate from skipping past its next attempt.
    foundWork: (r) => r.claimed > 0 || r.pending > 0,
  }),
  job({
    name: 'waitlistRetention',
    scope: 'per-org',
    intervalMs: HOUR,
    // With no waitlist config it still prunes rows a dropped config left
    // behind, on the default windows; an org with no entries costs one read.
    run: () => runWaitlistRetention(),
    // Batch-capped: a deletion may mean more behind it.
    foundWork: (r) => r.unconfirmedDeleted > 0 || r.removedDeleted > 0 || r.closedListDeleted > 0,
  }),
  job({
    name: 'orgCreatedHooks',
    // Once, not once per org: it selects only the orgs that still owe hooks
    // and enters each one's scope itself, so an install with many orgs and
    // none owing pays one read, not one per org (t-1061). With no
    // hook registered it makes no query at all.
    scope: { system: 'orgCreatedHooks: run the org-created hooks new orgs still owe (t-1061)' },
    intervalMs: 15 * MINUTE,
    run: () => retryOwedOrgCreatedHooks(),
    // A hook that keeps failing is not work: counting it would hold the idle
    // gate open, and a scale-to-zero database awake, for as long as it fails.
    foundWork: (r) => r.succeeded > 0,
  }),
  job({
    name: 'abandonedSignupOrgs',
    // Once, not once per org: one DELETE over the org table, which has no
    // row policy, for the orgs a failed self-serve signup left with no
    // member (t-1062). At `single` it makes no query.
    scope: {
      system: 'abandonedSignupOrgs: delete orgs a failed self-serve signup left behind (t-1062)',
    },
    intervalMs: HOUR,
    run: () => sweepAbandonedSignupOrgs(),
    // Batch-capped: a deletion may mean more behind it.
    foundWork: (r) => r.deleted > 0,
  }),
  job({
    name: 'signupPlans',
    // Once, not once per org: it selects only the orgs with a free plan from
    // their signup waiting on a finished setup (§139 t-1096). With billing off
    // or no free plan registered it makes no query.
    scope: {
      system: 'signupPlans: apply the free plans signups chose once their setup is done (t-1096)',
    },
    // The orgCreatedHooks job's own gap: a plan waits on a hook it retries.
    intervalMs: 15 * MINUTE,
    run: () => applyWaitingFreeSignupPlans(),
    // A plan whose assignment keeps failing is not work: counting it would
    // hold the idle gate open, as for orgCreatedHooks.
    foundWork: (r) => r.applied > 0,
  }),
  job({
    name: 'usageReports',
    // Once, not once per org: it selects only the records and reports with
    // something to do, then acts as each org (§139 t-1097). With no payment
    // provider, or no plan with a soft cap, it makes no query.
    scope: {
      system: 'usageReports: count and send each closed billing period’s usage (t-1097)',
    },
    // A closed period is counted once it has settled for five minutes
    // (USAGE_SETTLE_MS), and a last period's running total is sent each run,
    // so the gap bounds how much of its final minutes goes unbilled.
    intervalMs: 5 * MINUTE,
    run: () => runUsageReports(),
    // A send that keeps failing is not work, as for orgCreatedHooks; what was
    // closed, counted or sent may mean more behind a batch.
    foundWork: (r) => r.closed + r.running + r.counted + r.sent > 0,
  }),
  job({
    name: 'usageNotices',
    // Once, not once per org: it selects the orgs on a plan with a warn item
    // and acts as each (§139 t-1097). With no such plan it makes no query.
    scope: {
      system: 'usageNotices: tell orgs near or at a warn item’s allowance (t-1097)',
    },
    // A notice is a heads-up, not a charge: fifteen minutes late is fine, and
    // each run counts every warn item of every org on such a plan.
    intervalMs: 15 * MINUTE,
    run: () => runUsageNotices(),
    // Counting is not work, or the gate could never arm while any org is on
    // such a plan; a notice sent is.
    foundWork: (r) => r.notified > 0,
  }),
  job({
    name: 'aiChargeSweep',
    // §144 t-1216: per org, as the org, so it reads the org's cost rows and
    // ledger through the row policy. At rest (no AI charging) and
    // for an exempt org it makes no query.
    scope: 'per-org',
    intervalMs: 0,
    run: () => aiChargeSweep(),
    // A row that keeps failing is not work, as for orgCreatedHooks; a row
    // charged may mean more behind a batch.
    foundWork: (r) => r.charged > 0,
  }),
  job({
    name: 'balanceExpiry',
    // §144 t-1216: the backstop for an org with no activity (every writer
    // lapses what is due before it draws), and a period's plan allowance.
    scope: 'per-org',
    intervalMs: HOUR,
    run: () => balanceExpiry(),
    foundWork: (r) => r.lapsed + r.allowances > 0,
  }),
  job({
    name: 'financialRecordRetention',
    // Once, not once per org: a detached record (an erased org's) has no
    // org, so no org's scope can see it (§144 t-1216). The period is the
    // app's (`setFinancialRecordRetention()`, seven years by default, t-1230);
    // a run after a failed billing init deletes nothing.
    scope: {
      system:
        'financialRecordRetention: delete erased orgs’ billing lots, ledger entries, payments and top-up consents past retention (t-1216, t-1217, t-1236)',
    },
    intervalMs: 24 * HOUR,
    run: () => pruneDetachedFinancialRecords(),
    foundWork: (r) =>
      r.entriesDeleted +
        r.lotsDeleted +
        r.paymentsDeleted +
        r.reversalsDeleted +
        r.consentsDeleted >
      0,
  }),
  job({
    name: 'balanceTopUps',
    // §144 t-1218: per org, as the org, so it reads the org's account and
    // payments through the row policy. Every tick: a balance below its
    // threshold may refuse new work until it is topped up. At rest (no AI
    // charging) it makes no query; an org with no account, one read; any
    // other with top-up on, four (its account, any top-up in flight, and its
    // spendable balance's two).
    scope: 'per-org',
    intervalMs: 0,
    run: () => balanceTopUps(),
    // A top-up waiting on its provider is not work; one charged, asked
    // again, fetched or failed is.
    foundWork: (r) => r.charged + r.askedAgain + r.fetched + r.failed > 0,
  }),
  job({
    name: 'aiChargeSettle',
    // §144 t-1240: once, not once per org. It reads the cost rows written
    // while a process's billing init had failed (chargeability not known)
    // through their partial index, and acts as each org it decides for. At
    // rest (no AI charging) it makes no query; with none, one read of an
    // empty index for the whole install. Every tick, so a long fault's rows
    // drain at its batch a tick.
    scope: {
      system:
        'aiChargeSettle: decide and charge AI use made while billing setup was broken (t-1240)',
    },
    intervalMs: 0,
    run: () => settleUnknownCharges(),
    // A failed charge is decided too (recorded and marked), and a batch of
    // them may have more behind it (review round 3).
    foundWork: (r) => r.exempt + r.charged + r.settled + r.failed > 0,
  }),
  job({
    name: 'embeddingSwitch',
    // §132 t-1252: once, not once per org. It reads the one switch that is
    // re-embedding, holds its lease, and then runs each active org in its own
    // scope through `forEachOrg` itself, and the documents of no org under
    // this scope; per org, every org would race for the one lease. At rest
    // (no switch re-embedding) it makes one indexed read.
    scope: {
      system:
        'embeddingSwitch: re-embed every org’s chunks beside the old vectors for a running embedding switch (t-1252)',
    },
    // Every tick: a switch is an admin waiting on a progress bar, and each
    // run embeds a bounded batch per org.
    intervalMs: 0,
    // And after the switch (t-1253): resumes a cut-over that stopped, and
    // embeds the documents it left without a vector.
    run: () => runEmbeddingSwitchJob(),
    // A chunk embedded may mean more behind the batch; a document that keeps
    // failing is not work, or the idle gate could never arm while it fails. A
    // switch another runner holds is: if that runner died, only a later tick
    // takes over, and the lease lapses within ten minutes (t-1281). So is a
    // running switch whose provider does not answer, is overloaded or limits
    // the rate: it comes back unannounced, and the switch should go on within a
    // minute of it (owner ruling 2027-01-02, t-1285). Not `groupErrors`, which
    // also counts a spend cap, a refused key and a provider switched off: those
    // last until a person acts, and would keep an idle database awake for weeks.
    foundWork: (r) =>
      r.embedded > 0 ||
      r.becameReady ||
      r.cutOver === true ||
      r.skipped === 'leased' ||
      r.waitingForProvider === true,
  }),
  job({
    name: 'problemLogRetention',
    // Once, not once per org: a suspended org's entries are deleted on time too.
    scope: { system: 'problemLogRetention: delete every org’s expired problem log entries' },
    // The period is in days, so an hour late is nothing.
    intervalMs: HOUR,
    run: () => pruneProblems(),
    foundWork: (r) => r.deleted > 0,
  }),
];

/**
 * Task names in table order. Re-exported by `run-tick.ts` as
 * `BACKGROUND_TASK_NAMES` and published by the tick route, so it is **derived**
 * rather than written out — the published list cannot drift from what runs. The
 * order itself is pinned by `platform-jobs.test.ts`.
 */
export const PLATFORM_JOB_NAMES: readonly string[] = PLATFORM_JOBS.map((entry) => entry.name);

/** Value written to the tick log line for a task held back by its interval. */
export const THROTTLED = 'skipped';

const clock = createJobClock();

/** Test-only: clear the throttle state so each test starts with every task due. */
export function __resetPlatformJobsForTests(): void {
  clock.reset();
}

export interface PlatformSweepResult {
  /** Per-task values for the tick's log line, keyed by task name. */
  summary: Record<string, unknown>;
  /**
   * True when any task that ran found something, or failed. Consumed by the
   * idle gate — see `armIdleGate`.
   */
  foundWork: boolean;
}

/**
 * Run every platform task whose interval has elapsed, in parallel.
 *
 * Never throws and never lets one task affect another — a rejection becomes
 * `{ error }` in the summary, which is what the tick's log line reports. Tasks
 * held back by their interval report `'skipped'` rather than being omitted, so
 * an operator can see the cadence working instead of wondering whether the sweep
 * ran.
 *
 * A rejection also counts as `foundWork`: an unknown outcome must not license
 * the idle gate to skip the next sweep.
 *
 * @param now Tick start time. Intervals measure start-to-start from this value.
 * @param orgIds The tick's already-read active orgs, passed to every per-org
 *   task so one tick costs one org-list query rather than one per due task.
 */
export async function runDuePlatformJobs(
  now: number = Date.now(),
  orgIds?: readonly string[]
): Promise<PlatformSweepResult> {
  const entries = await Promise.all(
    PLATFORM_JOBS.map(async (entry) => {
      if (!clock.isDue(entry.name, entry.intervalMs, now)) {
        // A throttled task says nothing either way about whether work exists.
        return [entry.name, THROTTLED, false] as const;
      }
      clock.markStarted(entry.name, now);
      try {
        const outcome = await entry.run(orgIds);
        return [entry.name, outcome.result, outcome.foundWork] as const;
      } catch (err) {
        // Contained here rather than in `run-tick.ts` so one failing sweep can
        // never take down the whole summary line.
        logger.error('maintenance task failed', {
          task: entry.name,
          error: err instanceof Error ? err.message : String(err),
        });
        return [entry.name, { error: String(err) }, true] as const;
      } finally {
        clock.markSettled(entry.name);
      }
    })
  );

  const summary: Record<string, unknown> = {};
  let foundWork = false;
  for (const [name, result, taskFoundWork] of entries) {
    summary[name] = result;
    if (taskFoundWork) foundWork = true;
  }
  return { summary, foundWork };
}
