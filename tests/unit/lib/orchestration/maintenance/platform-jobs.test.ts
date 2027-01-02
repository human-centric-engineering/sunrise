// @vitest-environment happy-dom

/**
 * Tests for `lib/orchestration/maintenance/platform-jobs.ts` (#442).
 *
 * The point of this table is that an idle tick stops doing database work it
 * cannot possibly benefit from. So the assertions that matter are: which tasks
 * are exempt from throttling (the retry drains — throttling them would miss a
 * 10s backoff), which are held back and for how long, and that a task failing
 * or hanging cannot take the rest of the sweep with it.
 *
 * Since §108 (t-711) every task also declares whose rows it acts on. The
 * tenancy primitives are real here (env and the `Org` read mocked) so the
 * assertions are about the context each task actually ran in: once inside the
 * install org at `single` with the summary unchanged, once per org at `multi`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'single' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockOrgFindMany = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/client', () => ({ prisma: { org: { findMany: mockOrgFindMany } } }));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/orchestration/scheduling', () => ({
  processOrphanedExecutions: vi.fn(),
  processPendingExecutions: vi.fn(),
}));
vi.mock('@/lib/orchestration/webhooks/dispatcher', () => ({ processPendingRetries: vi.fn() }));
vi.mock('@/lib/orchestration/hooks/registry', () => ({ processPendingHookRetries: vi.fn() }));
vi.mock('@/lib/orchestration/engine/execution-reaper', () => ({ reapZombieExecutions: vi.fn() }));
vi.mock('@/lib/orchestration/chat/message-embedder', () => ({
  backfillMissingEmbeddings: vi.fn(),
  removeSwitchedOutMessageEmbeddings: vi.fn(),
}));
vi.mock('@/lib/orchestration/retention', () => ({
  enforceRetentionPolicies: vi.fn(),
  enforceSystemRetentionPolicies: vi.fn(),
}));
vi.mock('@/lib/orchestration/evaluations/run-worker', () => ({
  processPendingEvaluationRuns: vi.fn(),
}));
vi.mock('@/lib/orchestration/agents/reconcile-platform-agents', () => ({
  reconcilePlatformAgentsIfStale: vi.fn(),
}));
vi.mock('@/lib/privacy/erasure-requests', () => ({ processPendingErasures: vi.fn() }));
vi.mock('@/lib/waitlist/retention', () => ({ runWaitlistRetention: vi.fn() }));
// The financial-record prune's result is what its foundWork reads (t-1217);
// balanceExpiry stays real.
const mockPruneFinancial = vi.hoisted(() => vi.fn());
// The top-up job's result is what its foundWork reads (t-1218).
const mockTopUps = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ charged: 0, askedAgain: 0, fetched: 0, failed: 0, atMaximum: 0 })
);
vi.mock('@/lib/billing/balance/top-up-job', () => ({ balanceTopUps: mockTopUps }));
// The not-known settle job's result is what its foundWork reads (t-1240).
const SETTLE_IDLE = { exempt: 0, charged: 0, settled: 0, failed: 0, waiting: false };
const mockSettle = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/settle-unknown', () => ({ settleUnknownCharges: mockSettle }));
// The embedding switch job's result is what its foundWork reads (§132 t-1252).
const SWITCH_IDLE = {
  switchId: null,
  embedded: 0,
  failed: 0,
  groupErrors: 0,
  becameReady: false,
  skipped: 'no_switch',
};
const mockSwitchJob = vi.hoisted(() => vi.fn());
// The problem log's retention job (t-1269): its own module, mocked idle.
vi.mock('@/lib/problem-log/retention', () => ({
  pruneProblems: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/reembed', () => ({
  runEmbeddingSwitchJob: mockSwitchJob,
}));
vi.mock('@/lib/billing/balance/expiry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/expiry')>()),
  pruneDetachedFinancialRecords: mockPruneFinancial,
}));

import { logger } from '@/lib/logging';
import { runWaitlistRetention } from '@/lib/waitlist/retention';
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
import { processPendingErasures } from '@/lib/privacy/erasure-requests';
import { getTenantContext, runAsOrg } from '@/lib/tenancy/context';
import {
  PLATFORM_JOBS,
  PLATFORM_JOB_NAMES,
  THROTTLED,
  runDuePlatformJobs,
  __resetPlatformJobsForTests,
} from '@/lib/orchestration/maintenance/platform-jobs';

const MINUTE = 60 * 1000;
const T0 = 1_000_000;

/** Every task that runs per org, in table order. */
const PER_ORG_TASKS = [
  processPendingRetries,
  processPendingHookRetries,
  processOrphanedExecutions,
  reapZombieExecutions,
  backfillMissingEmbeddings,
  enforceRetentionPolicies,
  processPendingExecutions,
  processPendingEvaluationRuns,
  reconcilePlatformAgentsIfStale,
];

const ALL_TASKS = [...PER_ORG_TASKS, enforceSystemRetentionPolicies, processPendingErasures];

const RETENTION_IDLE = {
  deleted: 0,
  agentsProcessed: 0,
  webhookDeliveriesDeleted: 0,
  hookDeliveriesDeleted: 0,
  costLogsDeleted: 0,
  executionsDeleted: 0,
  evaluationSessionsDeleted: 0,
  evaluationRunsDeleted: 0,
};

const SYSTEM_RETENTION_IDLE = { auditLogsDeleted: 0, mcpAuditLogsDeleted: 0 };

const ERASURES_IDLE = { claimed: 0, erased: 0, failed: 0, pending: 0 };

const ORG_A = 'org_a';
const ORG_B = 'org_b';

function orgs(...ids: string[]): void {
  mockOrgFindMany.mockResolvedValue(ids.map((id) => ({ id })));
}

/** The tenant context a mocked task saw on each call, in call order. */
function contextsSeenBy(task: (typeof ALL_TASKS)[number]): Array<string | null | undefined> {
  const seen: Array<string | null | undefined> = [];
  vi.mocked(task).mockImplementation(async () => {
    const ctx = getTenantContext();
    seen.push(ctx === null ? undefined : ctx.orgId);
    return undefined as never;
  });
  return seen;
}

/** Every task reporting "nothing found" — the idle deployment this feature targets. */
function mockIdleTasks(): void {
  mockPruneFinancial.mockResolvedValue({
    entriesDeleted: 0,
    lotsDeleted: 0,
    paymentsDeleted: 0,
    reversalsDeleted: 0,
    consentsDeleted: 0,
  });
  mockTopUps.mockResolvedValue({ charged: 0, askedAgain: 0, fetched: 0, failed: 0, atMaximum: 0 });
  mockSettle.mockResolvedValue(SETTLE_IDLE);
  mockSwitchJob.mockResolvedValue(SWITCH_IDLE);
  vi.mocked(processPendingRetries).mockResolvedValue(0);
  vi.mocked(processPendingHookRetries).mockResolvedValue(0);
  vi.mocked(processOrphanedExecutions).mockResolvedValue({
    recovered: 0,
    exhausted: 0,
    errors: [],
  });
  vi.mocked(reapZombieExecutions).mockResolvedValue({
    reaped: 0,
    stalePending: 0,
    abandonedApprovals: 0,
  });
  vi.mocked(backfillMissingEmbeddings).mockResolvedValue({
    processed: 0,
    failed: 0,
    skipped: 0,
    filledBatch: false,
  });
  vi.mocked(removeSwitchedOutMessageEmbeddings).mockResolvedValue(0);
  vi.mocked(enforceRetentionPolicies).mockResolvedValue(RETENTION_IDLE);
  vi.mocked(runWaitlistRetention).mockResolvedValue({
    unconfirmedDeleted: 0,
    removedDeleted: 0,
    closedListDeleted: 0,
  });
  vi.mocked(processPendingExecutions).mockResolvedValue({ recovered: 0, failed: 0, errors: [] });
  vi.mocked(processPendingEvaluationRuns).mockResolvedValue({
    claimed: 0,
    completed: 0,
    released: 0,
    failed: 0,
    cancelled: 0,
  });
  vi.mocked(enforceSystemRetentionPolicies).mockResolvedValue(SYSTEM_RETENTION_IDLE);
  vi.mocked(reconcilePlatformAgentsIfStale).mockResolvedValue({ reconciled: false });
  vi.mocked(processPendingErasures).mockResolvedValue(ERASURES_IDLE);
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetPlatformJobsForTests();
  mockIdleTasks();
  mockEnv.TENANCY_MODE = 'single';
  orgs(INSTALL_ORG_ID);
});

describe('PLATFORM_JOB_NAMES', () => {
  it('matches the order the tick route publishes as backgroundTasks', () => {
    // Order is contract — the response shape in
    // .context/orchestration/scheduling.md lists it verbatim.
    expect(PLATFORM_JOB_NAMES).toEqual([
      'webhookRetries',
      'hookRetries',
      'orphanSweep',
      'zombieReaper',
      'embeddingBackfill',
      'retention',
      'pendingExecutionRecovery',
      'evaluationRuns',
      'auditLogRetention',
      'platformAgents',
      'pendingErasures',
      'waitlistRetention',
      'orgCreatedHooks',
      'abandonedSignupOrgs',
      'signupPlans',
      'usageReports',
      'usageNotices',
      'aiChargeSweep',
      'balanceExpiry',
      'financialRecordRetention',
      'balanceTopUps',
      'aiChargeSettle',
      'embeddingSwitch',
      'problemLogRetention',
    ]);
  });

  it('declares a scope on every task, and only the audit-table prune, the pending-erasure retrier, the org-created retry, the abandoned signup-org sweep, the signup-plan sweep, the usage-report and usage-notice jobs, the financial-record prune, the not-known settle, the embedding switch and the problem log prune run as system (§108)', () => {
    // Every task that touches a tenant-owned table is per-org: under the
    // system scope nothing is stamped, and the reaper, recovery, the scheduler
    // and the evaluation worker all CREATE rows. The system tasks are the
    // prune of two tables that have no org column at all, and the erasure
    // retrier, because a person (`User`) has no org and an erasure spans all
    // of theirs; and the org-created retry, which selects the few orgs that
    // owe hooks and enters each one's scope itself (t-1061); and the sweep of
    // orgs a failed signup left, one DELETE over the org table (t-1062); and
    // the signup-plan sweep, one select of the few orgs waiting on one (t-1096);
    // and the usage-report and usage-notice jobs, which select the few
    // records with something to do and act as each org (t-1097); and the
    // prune of an erased org's financial records, which have no org (t-1216).
    const scopes = PLATFORM_JOBS.map((job) => [job.name, job.scope] as const);

    expect(scopes).toEqual([
      ['webhookRetries', 'per-org'],
      ['hookRetries', 'per-org'],
      ['orphanSweep', 'per-org'],
      ['zombieReaper', 'per-org'],
      ['embeddingBackfill', 'per-org'],
      ['retention', 'per-org'],
      ['pendingExecutionRecovery', 'per-org'],
      ['evaluationRuns', 'per-org'],
      ['auditLogRetention', { system: expect.stringContaining('audit') }],
      ['platformAgents', 'per-org'],
      ['pendingErasures', { system: expect.stringContaining('pendingErasures') }],
      ['waitlistRetention', 'per-org'],
      ['orgCreatedHooks', { system: expect.stringContaining('orgCreatedHooks') }],
      ['abandonedSignupOrgs', { system: expect.stringContaining('abandonedSignupOrgs') }],
      ['signupPlans', { system: expect.stringContaining('signupPlans') }],
      ['usageReports', { system: expect.stringContaining('usageReports') }],
      ['usageNotices', { system: expect.stringContaining('usageNotices') }],
      ['aiChargeSweep', 'per-org'],
      ['balanceExpiry', 'per-org'],
      ['financialRecordRetention', { system: expect.stringContaining('financialRecordRetention') }],
      ['balanceTopUps', 'per-org'],
      ['aiChargeSettle', { system: expect.stringContaining('aiChargeSettle') }],
      // It enters each org's scope itself, through forEachOrg, after taking
      // the one switch's lease (§132 t-1252).
      ['embeddingSwitch', { system: expect.stringContaining('embeddingSwitch') }],
      // One delete over every org's expired entries, a suspended org's too (t-1269).
      ['problemLogRetention', { system: expect.stringContaining('problemLogRetention') }],
    ]);
  });

  it('exempts only the tasks that must see every tick', () => {
    // A throttled retry drain would miss the 10s first retry entirely, so this
    // set is behavioural, not stylistic.
    const responsive = PLATFORM_JOBS.filter((job) => job.intervalMs === 0).map((job) => job.name);

    // pendingErasures too: a throttled tick reports no work for it, and the
    // idle gate could then sleep past a pending erasure's next attempt.
    expect(responsive).toEqual([
      'webhookRetries',
      'hookRetries',
      'evaluationRuns',
      'pendingErasures',
      'aiChargeSweep',
      'balanceTopUps',
      'aiChargeSettle',
      'embeddingSwitch',
    ]);
  });
});

describe('runDuePlatformJobs', () => {
  it('runs every task on a cold start and keys the summary by task name', async () => {
    const retentionResult = { ...RETENTION_IDLE, deleted: 7 };
    vi.mocked(enforceRetentionPolicies).mockResolvedValue(retentionResult);

    const { summary } = await runDuePlatformJobs(T0);

    for (const task of ALL_TASKS) expect(task).toHaveBeenCalledTimes(1);
    expect(summary.retention).toEqual(retentionResult);
    expect(Object.keys(summary)).toEqual([...PLATFORM_JOB_NAMES]);
  });

  it('calls each task with no arguments', async () => {
    // Several of these take an optional limit / maxAge first parameter. Passing
    // the tick clock into one by accident would silently change its window.
    await runDuePlatformJobs(T0);

    expect(processOrphanedExecutions).toHaveBeenCalledWith();
    expect(backfillMissingEmbeddings).toHaveBeenCalledWith();
    expect(enforceRetentionPolicies).toHaveBeenCalledWith();
  });

  it('on the very next tick runs only the retry drains and the eval worker', async () => {
    // This is the #442 fix: one minute later, an idle deployment must not
    // re-run the retention sweep or full-scan the message table.
    await runDuePlatformJobs(T0);
    vi.clearAllMocks();

    const { summary } = await runDuePlatformJobs(T0 + MINUTE);

    expect(processPendingRetries).toHaveBeenCalledTimes(1);
    expect(processPendingHookRetries).toHaveBeenCalledTimes(1);
    expect(processPendingEvaluationRuns).toHaveBeenCalledTimes(1);

    expect(processOrphanedExecutions).not.toHaveBeenCalled();
    expect(reapZombieExecutions).not.toHaveBeenCalled();
    expect(backfillMissingEmbeddings).not.toHaveBeenCalled();
    expect(enforceRetentionPolicies).not.toHaveBeenCalled();
    expect(processPendingExecutions).not.toHaveBeenCalled();

    // Reported, not omitted — an operator can see the cadence working.
    expect(summary.retention).toBe(THROTTLED);
    expect(summary.embeddingBackfill).toBe(THROTTLED);
  });

  it('releases each task at its own interval', async () => {
    await runDuePlatformJobs(T0);
    vi.clearAllMocks();

    // 2 min: the lease-aware sweeps only.
    await runDuePlatformJobs(T0 + 2 * MINUTE);
    expect(processOrphanedExecutions).toHaveBeenCalledTimes(1);
    expect(processPendingExecutions).toHaveBeenCalledTimes(1);
    expect(reapZombieExecutions).not.toHaveBeenCalled();
    expect(enforceRetentionPolicies).not.toHaveBeenCalled();

    // 5 min: the zombie reaper joins.
    await runDuePlatformJobs(T0 + 5 * MINUTE);
    expect(reapZombieExecutions).toHaveBeenCalledTimes(1);
    expect(backfillMissingEmbeddings).not.toHaveBeenCalled();

    // 15 min: the embedding backfill and the platform-agent catch-up join.
    expect(reconcilePlatformAgentsIfStale).not.toHaveBeenCalled();
    await runDuePlatformJobs(T0 + 15 * MINUTE);
    expect(backfillMissingEmbeddings).toHaveBeenCalledTimes(1);
    expect(reconcilePlatformAgentsIfStale).toHaveBeenCalledTimes(1);
    expect(enforceRetentionPolicies).not.toHaveBeenCalled();

    // 1 hour: retention finally runs — 24×/day instead of 1,440×.
    await runDuePlatformJobs(T0 + 60 * MINUTE);
    expect(enforceRetentionPolicies).toHaveBeenCalledTimes(1);
  });

  it('contains a rejecting task and still runs the rest', async () => {
    vi.mocked(reapZombieExecutions).mockRejectedValue(new Error('DB down'));

    const { summary } = await runDuePlatformJobs(T0);

    expect(summary.zombieReaper).toEqual({ error: 'Error: DB down' });
    expect(summary.retention).toEqual(RETENTION_IDLE);
    expect(logger.error).toHaveBeenCalledWith(
      'maintenance task failed',
      expect.objectContaining({ task: 'zombieReaper', error: 'DB down' })
    );
  });

  it('never rejects, so the tick log line always gets written', async () => {
    for (const task of ALL_TASKS) vi.mocked(task).mockRejectedValue(new Error('everything down'));

    const { summary } = await runDuePlatformJobs(T0);

    expect(summary.retention).toEqual({ error: 'Error: everything down' });
  });

  it('does not start a second copy of a task that is still running', async () => {
    // The tick's watchdog can release the overlap guard while the chain is still
    // pending, so without the latch a hung sweep would be restarted every tick
    // and pile up.
    let release!: () => void;
    vi.mocked(reapZombieExecutions).mockReturnValue(
      new Promise<never>((resolve) => {
        release = resolve as () => void;
      })
    );

    const first = runDuePlatformJobs(T0);
    // An hour later it is very much due — but it is also still running.
    const { summary } = await runDuePlatformJobs(T0 + 60 * MINUTE);

    expect(reapZombieExecutions).toHaveBeenCalledTimes(1);
    expect(summary.zombieReaper).toBe(THROTTLED);

    release();
    await first;
  });

  it('re-runs a task that resolved on the previous tick once it is due again', async () => {
    // The mirror of the latch test: settling must clear the latch, or a task
    // would run exactly once per process lifetime.
    await runDuePlatformJobs(T0);
    await runDuePlatformJobs(T0 + 5 * MINUTE);

    expect(reapZombieExecutions).toHaveBeenCalledTimes(2);
  });
});

describe('embeddingBackfill — the cut-over’s removal (§132 t-1253)', () => {
  it('reports how many old vectors it removed beside the backfill result', async () => {
    vi.mocked(removeSwitchedOutMessageEmbeddings).mockResolvedValue(7);
    vi.mocked(backfillMissingEmbeddings).mockResolvedValue({
      processed: 2,
      failed: 1,
      skipped: 0,
      filledBatch: false,
    });

    const { summary } = await runDuePlatformJobs(T0);

    expect(summary.embeddingBackfill).toEqual({
      processed: 2,
      failed: 1,
      skipped: 0,
      filledBatch: false,
      removedOld: 7,
    });
  });

  it('removes the old vectors before it backfills, so the re-embed reads the cleared rows', async () => {
    const order: string[] = [];
    vi.mocked(removeSwitchedOutMessageEmbeddings).mockImplementation(async () => {
      order.push('remove');
      return 0;
    });
    vi.mocked(backfillMissingEmbeddings).mockImplementation(async () => {
      order.push('backfill');
      return { processed: 0, failed: 0, skipped: 0, filledBatch: false };
    });

    await runDuePlatformJobs(T0);

    expect(order).toEqual(['remove', 'backfill']);
  });
});

describe('runDuePlatformJobs — foundWork', () => {
  // This flag is the idle gate's licence to skip ticks entirely. A false
  // negative here is the one failure that loses work rather than costing
  // queries, so each predicate is pinned individually.

  it('is false when every task reports nothing', async () => {
    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it('is false for an embedding switch run whose only documents keep failing (§132 t-1252)', async () => {
    mockSwitchJob.mockResolvedValue({
      ...SWITCH_IDLE,
      switchId: 's',
      failed: 3,
      skipped: undefined,
    });

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it('is false for an embedding switch run that did not cut over (§132 t-1253)', async () => {
    mockSwitchJob.mockResolvedValue({ ...SWITCH_IDLE, switchId: 's', cutOver: false });

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it('is false for a not-known settle run that waits on a price book (t-1240)', async () => {
    mockSettle.mockResolvedValue({ ...SETTLE_IDLE, waiting: true });

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it('is false for a backfill run of only refusals and failures that did not fill its batch (t-1016)', async () => {
    // Each now waits for its retry time, so nothing is behind them: counting
    // it would keep the idle gate open where nothing can ever be embedded.
    vi.mocked(backfillMissingEmbeddings).mockResolvedValue({
      processed: 0,
      failed: 2,
      skipped: 22,
      filledBatch: false,
    });

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it.each([
    ['webhookRetries', () => vi.mocked(processPendingRetries).mockResolvedValue(1)],
    ['hookRetries', () => vi.mocked(processPendingHookRetries).mockResolvedValue(1)],
    [
      'orphanSweep — recovered',
      () =>
        vi
          .mocked(processOrphanedExecutions)
          .mockResolvedValue({ recovered: 1, exhausted: 0, errors: [] }),
    ],
    [
      'orphanSweep — errors',
      () =>
        vi.mocked(processOrphanedExecutions).mockResolvedValue({
          recovered: 0,
          exhausted: 0,
          errors: [{ executionId: 'exec_1', error: 'boom' }],
        }),
    ],
    [
      'zombieReaper',
      () =>
        vi
          .mocked(reapZombieExecutions)
          .mockResolvedValue({ reaped: 0, stalePending: 1, abandonedApprovals: 0 }),
    ],
    [
      'embeddingBackfill',
      () =>
        vi
          .mocked(backfillMissingEmbeddings)
          .mockResolvedValue({ processed: 25, failed: 0, skipped: 0, filledBatch: true }),
    ],
    [
      // A full batch of refusals or failures may have more behind it (t-1016).
      'embeddingBackfill — a full batch of refusals and failures',
      () =>
        vi
          .mocked(backfillMissingEmbeddings)
          .mockResolvedValue({ processed: 0, failed: 5, skipped: 20, filledBatch: true }),
    ],
    [
      'retention',
      () =>
        vi
          .mocked(enforceRetentionPolicies)
          .mockResolvedValue({ ...RETENTION_IDLE, executionsDeleted: 3 }),
    ],
    [
      // A run that deletes only detached payments still found work (t-1217).
      'financialRecordRetention — payments only',
      () =>
        mockPruneFinancial.mockResolvedValue({
          entriesDeleted: 0,
          lotsDeleted: 0,
          paymentsDeleted: 2,
          reversalsDeleted: 0,
          consentsDeleted: 0,
        }),
    ],
    [
      // A run that deletes only detached refund records still found work (t-1239).
      'financialRecordRetention — refund records only',
      () =>
        mockPruneFinancial.mockResolvedValue({
          entriesDeleted: 0,
          lotsDeleted: 0,
          paymentsDeleted: 0,
          reversalsDeleted: 1,
          consentsDeleted: 0,
        }),
    ],
    [
      // A run that deletes only detached top-up consents still found work (t-1236).
      'financialRecordRetention — consents only',
      () =>
        mockPruneFinancial.mockResolvedValue({
          entriesDeleted: 0,
          lotsDeleted: 0,
          paymentsDeleted: 0,
          reversalsDeleted: 0,
          consentsDeleted: 3,
        }),
    ],
    [
      // A top-up charged, asked again, fetched or failed is work (t-1218).
      'balanceTopUps',
      () =>
        mockTopUps.mockResolvedValue({
          charged: 1,
          askedAgain: 0,
          fetched: 0,
          failed: 0,
          atMaximum: 0,
        }),
    ],
    [
      // A row decided, exempt or charged, is work (t-1240).
      'aiChargeSettle — exempt rows',
      () => mockSettle.mockResolvedValue({ ...SETTLE_IDLE, exempt: 2 }),
    ],
    [
      'aiChargeSettle — charged',
      () => mockSettle.mockResolvedValue({ ...SETTLE_IDLE, charged: 1 }),
    ],
    [
      'aiChargeSettle — settled with no entry',
      () => mockSettle.mockResolvedValue({ ...SETTLE_IDLE, settled: 1 }),
    ],
    [
      // Failed charges were decided too, and a batch may have more behind it (review round 3).
      'aiChargeSettle — failed',
      () => mockSettle.mockResolvedValue({ ...SETTLE_IDLE, failed: 3 }),
    ],
    [
      // A chunk embedded may mean more behind the batch (§132 t-1252).
      'embeddingSwitch — chunks embedded',
      () => mockSwitchJob.mockResolvedValue({ ...SWITCH_IDLE, switchId: 's', embedded: 4 }),
    ],
    [
      // The cut-over itself is work even when no chunk was embedded (§132 t-1253).
      'embeddingSwitch — cut over',
      () => mockSwitchJob.mockResolvedValue({ ...SWITCH_IDLE, switchId: 's', cutOver: true }),
    ],
    [
      // Its holder may have died: a later tick takes over when the lease lapses (t-1281).
      'embeddingSwitch — held by another runner',
      () => mockSwitchJob.mockResolvedValue({ ...SWITCH_IDLE, switchId: 's', skipped: 'leased' }),
    ],
    [
      // It comes back unannounced, and the switch should go on within a minute (t-1285).
      'embeddingSwitch — waiting for a provider that does not answer',
      () =>
        mockSwitchJob.mockResolvedValue({
          ...SWITCH_IDLE,
          switchId: 's',
          groupErrors: 1,
          waitingForProvider: true,
        }),
    ],
    [
      // Old vectors removed may mean more behind the batch (§132 t-1253).
      'embeddingBackfill — removed old message vectors',
      () => vi.mocked(removeSwitchedOutMessageEmbeddings).mockResolvedValue(3),
    ],
    [
      'embeddingSwitch — became ready',
      () => mockSwitchJob.mockResolvedValue({ ...SWITCH_IDLE, switchId: 's', becameReady: true }),
    ],
    [
      'waitlistRetention',
      () =>
        vi.mocked(runWaitlistRetention).mockResolvedValue({
          unconfirmedDeleted: 2,
          removedDeleted: 0,
          closedListDeleted: 0,
        }),
    ],
    [
      'auditLogRetention',
      () =>
        vi
          .mocked(enforceSystemRetentionPolicies)
          .mockResolvedValue({ auditLogsDeleted: 0, mcpAuditLogsDeleted: 3 }),
    ],
    [
      'pendingExecutionRecovery',
      () =>
        vi
          .mocked(processPendingExecutions)
          .mockResolvedValue({ recovered: 1, failed: 0, errors: [] }),
    ],
    [
      'platformAgents — an org was behind the running code',
      () =>
        vi.mocked(reconcilePlatformAgentsIfStale).mockResolvedValue({
          reconciled: true,
          result: {
            orgId: INSTALL_ORG_ID,
            created: [],
            updated: ['cleanup-agent'],
            unchanged: [],
            deactivated: [],
            refused: [],
            missing: { capabilities: [], knowledgeTags: [] },
          },
        }),
    ],
    [
      'platformAgents — an org got its copy of the patterns knowledge and nothing else',
      () =>
        vi.mocked(reconcilePlatformAgentsIfStale).mockResolvedValue({
          reconciled: true,
          result: {
            orgId: INSTALL_ORG_ID,
            created: [],
            updated: [],
            unchanged: ['cleanup-agent'],
            deactivated: [],
            refused: [],
            missing: { capabilities: [], knowledgeTags: [] },
            knowledge: 'created',
          },
        }),
    ],
    [
      'pendingErasures — an erasure was claimed',
      () =>
        vi
          .mocked(processPendingErasures)
          .mockResolvedValue({ claimed: 1, erased: 1, failed: 0, pending: 0 }),
    ],
    [
      'pendingErasures — one is still waiting out its backoff',
      () =>
        vi
          .mocked(processPendingErasures)
          .mockResolvedValue({ claimed: 0, erased: 0, failed: 0, pending: 2 }),
    ],
    [
      'evaluationRuns — a claimed run needs the next time-slice',
      () =>
        vi.mocked(processPendingEvaluationRuns).mockResolvedValue({
          claimed: 1,
          completed: 0,
          released: 1,
          failed: 0,
          cancelled: 0,
        }),
    ],
  ])('is true when %s found something', async (_label, arrange) => {
    arrange();

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(true);
  });

  it('is false for an embedding switch held by a fault that is not passing, or a failing document (t-1285)', async () => {
    // A spend cap, a refused key, a provider switched off, a group error of
    // ours: the job counts a group error and does not wait for the provider.
    mockSwitchJob.mockResolvedValue({ ...SWITCH_IDLE, switchId: 's', groupErrors: 1, failed: 1 });

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it('is true when a task rejects, because the outcome is unknown', async () => {
    vi.mocked(enforceRetentionPolicies).mockRejectedValue(new Error('DB down'));

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(true);
  });

  it('is false when the only tasks that could have found work were throttled', async () => {
    // A throttled task says nothing either way — it must not be reported as
    // work, or the gate could never arm on a busy-then-idle deployment.
    vi.mocked(enforceRetentionPolicies).mockResolvedValue({ ...RETENTION_IDLE, deleted: 5 });
    await runDuePlatformJobs(T0);

    const { foundWork, summary } = await runDuePlatformJobs(T0 + MINUTE);

    expect(summary.retention).toBe(THROTTLED);
    expect(foundWork).toBe(false);
  });
});

describe('runDuePlatformJobs — tenant scope (§108)', () => {
  it('at single runs every per-org task once, inside the install org, and the summary is the raw result', async () => {
    const seen = PER_ORG_TASKS.filter((task) => task !== enforceRetentionPolicies).map((task) =>
      contextsSeenBy(task)
    );
    vi.mocked(enforceRetentionPolicies).mockResolvedValue({ ...RETENTION_IDLE, deleted: 2 });

    const { summary } = await runDuePlatformJobs(T0);

    for (const contexts of seen) expect(contexts).toEqual([INSTALL_ORG_ID]);
    // No fold at single: the log line keeps the shape it has always had.
    expect(summary.retention).toEqual({ ...RETENTION_IDLE, deleted: 2 });
    expect(summary.retention).not.toHaveProperty('orgs');
  });

  it('does not count a platform-agent reconcile that wrote nothing as work', async () => {
    // An org held back by a missing capability is re-read every run; if that
    // counted, the idle gate could never arm.
    vi.mocked(reconcilePlatformAgentsIfStale).mockResolvedValue({
      reconciled: true,
      result: {
        orgId: INSTALL_ORG_ID,
        created: [],
        updated: [],
        unchanged: ['cleanup-agent'],
        deactivated: [],
        refused: [],
        missing: { capabilities: ['rewrite_with_llm'], knowledgeTags: [] },
      },
    });

    const { foundWork } = await runDuePlatformJobs(T0);

    expect(foundWork).toBe(false);
  });

  it('reconciles the platform agents of the org each run is in', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    orgs(ORG_A, ORG_B);

    await runDuePlatformJobs(T0);

    // The org comes from the job's own scope, not from a parameter the job
    // could get wrong.
    expect(vi.mocked(reconcilePlatformAgentsIfStale).mock.calls.map(([orgId]) => orgId)).toEqual([
      ORG_A,
      ORG_B,
    ]);
  });

  it('hands every org of one run the same provider catalogue, and the next run a new one (t-816)', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    orgs(ORG_A, ORG_B);

    await runDuePlatformJobs(T0);
    await runDuePlatformJobs(T0 + 15 * MINUTE);

    const catalogues = vi
      .mocked(reconcilePlatformAgentsIfStale)
      .mock.calls.map(([, options]) => options?.catalogue);
    expect(catalogues).toHaveLength(4);
    expect(catalogues[0]).toBeDefined();
    // One run's two orgs share one; the next run, read 15 minutes later, does not.
    expect(catalogues[1]).toBe(catalogues[0]);
    expect(catalogues[3]).toBe(catalogues[2]);
    expect(catalogues[2]).not.toBe(catalogues[0]);
  });

  it('runs the audit-table prune under the system scope, not inside any org', async () => {
    const seen = contextsSeenBy(enforceSystemRetentionPolicies);

    await runDuePlatformJobs(T0);

    // `null` orgId = the system scope entered; `undefined` would mean no scope.
    expect(seen).toEqual([null]);
    expect(logger.info).toHaveBeenCalledWith(
      'Entering system tenant scope',
      expect.objectContaining({ reason: expect.stringContaining('auditLogRetention') })
    );
  });

  it('runs the pending-erasure retrier once under the system scope, never per org, even at multi', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    orgs(ORG_A, ORG_B);
    const seen = contextsSeenBy(processPendingErasures);

    await runDuePlatformJobs(T0);

    expect(seen).toEqual([null]);
    expect(logger.info).toHaveBeenCalledWith(
      'Entering system tenant scope',
      expect.objectContaining({ reason: expect.stringContaining('pendingErasures') })
    );
  });

  it('runs the pending-erasure retrier on every tick, however close together', async () => {
    await runDuePlatformJobs(T0);
    await runDuePlatformJobs(T0 + 1000);
    await runDuePlatformJobs(T0 + 2000);

    expect(processPendingErasures).toHaveBeenCalledTimes(3);
  });

  it('at multi runs each per-org task once per active org, in that org, and folds the summary', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    orgs(ORG_A, ORG_B);
    const seen = contextsSeenBy(processPendingRetries);
    vi.mocked(processOrphanedExecutions).mockImplementation(async () => ({
      recovered: getTenantContext()?.orgId === ORG_A ? 1 : 4,
      exhausted: 0,
      errors: [],
    }));

    const { summary, foundWork } = await runDuePlatformJobs(T0);

    expect(seen).toEqual([ORG_A, ORG_B]);
    expect(summary.orphanSweep).toEqual({ orgs: 2, recovered: 5, exhausted: 0, errors: [] });
    // The system task still ran exactly once.
    expect(enforceSystemRetentionPolicies).toHaveBeenCalledTimes(1);
    expect(foundWork).toBe(true);
  });

  it('at multi contains one org’s failure and still runs the task for the other org', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    orgs(ORG_A, ORG_B);
    vi.mocked(reapZombieExecutions).mockImplementation(async () => {
      if (getTenantContext()?.orgId === ORG_A) throw new Error('A down');
      return { reaped: 1, stalePending: 0, abandonedApprovals: 0 };
    });

    const { summary, foundWork } = await runDuePlatformJobs(T0);

    expect(reapZombieExecutions).toHaveBeenCalledTimes(2);
    expect(summary.zombieReaper).toEqual({
      orgs: 2,
      reaped: 1,
      stalePending: 0,
      abandonedApprovals: 0,
      orgErrors: [{ orgId: ORG_A, error: 'A down' }],
    });
    expect(foundWork).toBe(true);
    // Other tasks were untouched by A's failure in the reaper.
    expect(summary.retention).toEqual({ orgs: 2, ...RETENTION_IDLE });
  });

  it('ignores the org the caller entered — a tick fired from an admin session sweeps every org', async () => {
    // `withAdminAuth` enters the admin's active org before the tick route runs.
    // Before §108 every task inherited it and ran for that one org only.
    mockEnv.TENANCY_MODE = 'multi';
    orgs(ORG_A, ORG_B);
    const seen = contextsSeenBy(processPendingHookRetries);

    await runAsOrg('org_of_the_admin', () => runDuePlatformJobs(T0));

    expect(seen).toEqual([ORG_A, ORG_B]);
  });
});
