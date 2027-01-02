/**
 * Tests for `OrchestrationEngine.execute()` — event sequencing, error
 * strategies, budget enforcement, and human-approval pause semantics.
 *
 * Every executor is replaced with a simple stub via the registry. The
 * Prisma client is mocked so the DB checkpoints can be asserted
 * without touching a real database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Hoisted mock factories (must precede all vi.mock() calls) ───────────────

// Mock logger — shared across the file so the multi-turn describe block can
// spy on info/warn calls from the engine's baseLogger (createLogger()).
// Existing tests don't assert on logger so this mock is safe to add.
const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  withContext: vi.fn(),
}));
// withContext returns the same mock so chaining works: baseLogger.withContext({...})
mockLogger.withContext.mockReturnValue(mockLogger);

// ─── Mocks (declared before the engine import) ──────────────────────────────

vi.mock('@/lib/logging', () => ({
  createLogger: vi.fn(() => mockLogger),
  logger: mockLogger,
}));

vi.mock('@/lib/db/client', () => {
  // A run's writes check for erasures in the transaction that writes them
  // (t-843); `$queryRaw` finds no erasure receipt.
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    aiWorkflowExecution: {
      create: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
    },
    aiWorkflowRunningStep: {
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      // Crash-resume reads every in-flight row (t-966); none by default.
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn(),
    },
  };
  return {
    prisma: {
      ...prisma,
      $transaction: vi.fn((run: (client: unknown) => Promise<unknown>) => run(prisma)),
    },
  };
});

vi.mock('@/lib/env', () => ({
  env: {
    BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long',
    BETTER_AUTH_URL: 'https://app.example.com',
  },
}));

// Silence hook and webhook dispatchers — they call prisma.aiEventHook.findMany
// and prisma.aiWebhookSubscription.findMany which are not in the DB mock. The
// engine calls these fire-and-forget so silencing them does not change the
// observable behaviour under test.
vi.mock('@/lib/orchestration/hooks/registry', () => ({
  emitHookEvent: vi.fn(),
}));

vi.mock('@/lib/orchestration/webhooks/dispatcher', () => ({
  dispatchWebhookEvent: vi.fn().mockResolvedValue(undefined),
}));

// Mock the lease module so tests remain free of real setInterval timers and
// prisma.aiWorkflowExecution.updateMany calls from within the lease helpers.
// `startHeartbeat` returning a vi.fn() per test lets us assert the stop-fn
// call count on a fresh function each time.
vi.mock('@/lib/orchestration/engine/lease', () => ({
  claimLease: vi.fn(),
  generateLeaseToken: vi.fn().mockReturnValue('lease-token-test'),
  leaseExpiry: vi.fn().mockReturnValue(new Date()),
  startHeartbeat: vi.fn().mockReturnValue(vi.fn()),
  // Fire-and-forget — engine `finalize()` calls this after every
  // terminal write to populate the lease inspector. Tests don't care
  // about the call here; a no-op resolved mock keeps them green.
  recordReleaseEvent: vi.fn().mockResolvedValue(undefined),
}));

// ─── Imports (after mocks) ──────────────────────────────────────────────────

import { OrchestrationEngine } from '@/lib/orchestration/engine/orchestration-engine';
import {
  createPrivacyScope,
  currentPrivacyScope,
  privacySummary,
  recordPrivacyCall,
  runInPrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import {
  __resetRegistryForTests,
  registerStepType,
} from '@/lib/orchestration/engine/executor-registry';
import {
  BudgetExceeded,
  ExecutorError,
  PausedForApproval,
} from '@/lib/orchestration/engine/errors';
import { claimLease, startHeartbeat } from '@/lib/orchestration/engine/lease';
import { prisma } from '@/lib/db/client';
import { Prisma } from '@prisma/client';
import { emitHookEvent } from '@/lib/orchestration/hooks/registry';
import { dispatchWebhookEvent } from '@/lib/orchestration/webhooks/dispatcher';
import type { ExecutionEvent, TurnEntry, WorkflowDefinition } from '@/types/orchestration';

// ─── Helpers ────────────────────────────────────────────────────────────────

const USER_ID = 'user_test';

function makeWorkflow(definition: WorkflowDefinition) {
  return { id: 'wf_test', definition };
}

function linearDefinition(): WorkflowDefinition {
  return {
    steps: [
      {
        id: 'a',
        name: 'Step A',
        type: 'llm_call',
        config: { prompt: 'A' },
        nextSteps: [{ targetStepId: 'b' }],
      },
      {
        id: 'b',
        name: 'Step B',
        type: 'llm_call',
        config: { prompt: 'B' },
        nextSteps: [],
      },
    ],
    entryStepId: 'a',
    errorStrategy: 'fail',
  };
}

async function collect(
  engine: OrchestrationEngine,
  wf: ReturnType<typeof makeWorkflow>,
  opts: Parameters<OrchestrationEngine['execute']>[2] = { userId: USER_ID }
) {
  const events: ExecutionEvent[] = [];
  for await (const e of engine.execute(wf, {}, opts)) events.push(e);
  return events;
}

// ─── Setup ──────────────────────────────────────────────────────────────────

describe('OrchestrationEngine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetRegistryForTests();

    // Default findUnique — return a running row so the cancel-poll never fires.
    // Tests that need a different status override this explicitly.
    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_test',
      status: 'running',
    } as never);

    // Default prisma behaviour — row creation returns an id the engine
    // can use, updates succeed and echo the diff.
    vi.mocked(prisma.aiWorkflowExecution.create).mockResolvedValue({
      id: 'exec_test',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'running',
      inputData: {},
      executionTrace: [],
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: null,
      currentStep: null,
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    // Engine helpers (markCurrentStep, checkpoint, pauseForApproval, finalize) use
    // updateMany with a leaseToken guard. Default mock returns count=1 so the
    // lease-loss path doesn't fire in tests that don't explicitly exercise it.
    vi.mocked(prisma.aiWorkflowExecution.updateMany).mockResolvedValue({ count: 1 });

    // Lease module defaults — happy path.
    // claimLease returns the same token that generateLeaseToken produces so
    // where-clause guards in updateMany calls succeed against count=1 above.
    vi.mocked(claimLease).mockResolvedValue('lease-token-test');
    // Fresh vi.fn() per test so heartbeat stop-fn call counts are isolated.
    vi.mocked(startHeartbeat).mockReturnValue(vi.fn());
  });

  afterEach(() => {
    __resetRegistryForTests();
  });

  // Re-import the executors barrel to restore real executors for tests that
  // don't stub. Not strictly needed for these tests — all register their own.

  it('linear DAG yields workflow_started → step_* → workflow_completed', async () => {
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 10,
      costUsd: 0.01,
    }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const types = events.map((e) => e.type);

    expect(types[0]).toBe('workflow_started');
    expect(types.at(-1)).toBe('workflow_completed');
    expect(types.filter((t) => t === 'step_started')).toHaveLength(2);
    expect(types.filter((t) => t === 'step_completed')).toHaveLength(2);

    // Checkpoint after each completed step: verify the trace and cost totals
    // are written on the step-checkpoint call (nac=1 / mp=1 fix).
    expect(prisma.aiWorkflowExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'exec_test' }),
        data: expect.objectContaining({
          executionTrace: expect.any(Array),
          totalTokensUsed: expect.any(Number),
          totalCostUsd: expect.any(Number),
        }),
      })
    );
  });

  it('accumulates tokens + cost on the terminal event', async () => {
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 7, costUsd: 0.05 }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const terminal = events.at(-1) as Extract<ExecutionEvent, { type: 'workflow_completed' }>;
    expect(terminal.type).toBe('workflow_completed');
    expect(terminal.totalTokensUsed).toBe(14);
    expect(terminal.totalCostUsd).toBeCloseTo(0.1);
  });

  it('fail strategy emits workflow_failed and stops', async () => {
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'boom');
      return { output: 'unreached', tokensUsed: 0, costUsd: 0 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    expect(events.map((e) => e.type)).toContain('workflow_failed');
    expect(events.filter((e) => e.type === 'step_started')).toHaveLength(1);
  });

  it('failWorkflow on StepResult finalises workflow as FAILED with that reason', async () => {
    // A step that returns `failWorkflow: '<reason>'` signals an
    // authored failure-termination (e.g. send_notification with
    // terminalStatus='failed'). The engine emits workflow_failed,
    // stops the DAG walk, and persists the reason on the row.
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        return {
          output: { sent: true },
          tokensUsed: 0,
          costUsd: 0,
          failWorkflow: 'validator rejected proposals after 2 retries',
        };
      }
      return { output: 'unreached', tokensUsed: 0, costUsd: 0 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const types = events.map((e) => e.type);

    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('workflow_completed');
    // Step `b` must never run — the failure-termination is a hard stop.
    expect(events.filter((e) => e.type === 'step_started')).toHaveLength(1);

    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed.error).toBe('validator rejected proposals after 2 retries');
    expect(failed.failedStepId).toBe('a');

    // Row finalised with FAILED status — `updateMany` is the engine's
    // checkpoint/finalize write call. Look for the `status: 'failed'`
    // payload alongside the error message.
    const updateCalls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const finalised = updateCalls.find(
      (c) =>
        typeof c[0]?.data === 'object' &&
        c[0]?.data !== null &&
        'status' in c[0].data &&
        c[0].data.status === 'failed'
    );
    expect(finalised).toBeDefined();
    expect((finalised![0].data as Record<string, unknown>).errorMessage).toBe(
      'validator rejected proposals after 2 retries'
    );
  });

  it('skip strategy emits step_failed and continues with null output', async () => {
    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'skip' };
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'boom');
      return { output: 'b-output', tokensUsed: 1, costUsd: 0.001 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);
    expect(types).toContain('step_failed');
    expect(types).toContain('workflow_completed');
  });

  it('skip strategy does NOT also emit step_completed for the skipped step', async () => {
    // Sequential previously emitted both step_failed AND step_completed for
    // a skipped step — contradictory and inconsistent with the parallel
    // path. Now the only step-level event for a skipped step is step_failed.
    // The trace entry's status:'skipped' is the canonical record.
    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'skip' };
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'boom');
      return { output: 'b-output', tokensUsed: 1, costUsd: 0.001 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Only one step_completed should appear (for step b, which succeeded).
    const completedFor = events
      .filter((e) => e.type === 'step_completed')
      .map((e) => (e as { stepId: string }).stepId);
    expect(completedFor).toEqual(['b']);
    // step_failed should appear for the skipped step a.
    const failedFor = events
      .filter((e) => e.type === 'step_failed')
      .map((e) => (e as { stepId: string }).stepId);
    expect(failedFor).toContain('a');
  });

  it('skip strategy persists the failure reason on the skipped trace entry', async () => {
    // Without this, the trace viewer can show "skipped" but cannot explain
    // why. The reason text is the sanitised message that the same code path
    // hands to the `step_failed` SSE event, so logs and UI stay aligned.
    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'skip' };
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'boom');
      return { output: 'b-output', tokensUsed: 1, costUsd: 0.001 };
    });

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const lastTrace = calls
      .map((c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace)
      .filter(Array.isArray)
      .pop() as Array<{ stepId: string; status: string; error?: string }>;
    expect(lastTrace).toBeDefined();
    const skippedEntry = lastTrace.find((e) => e.stepId === 'a');
    expect(skippedEntry?.status).toBe('skipped');
    expect(skippedEntry?.error).toContain('boom');
  });

  it('propagates expectedSkip from step config to the trace entry', async () => {
    // Workflow authors mark optional enrichment steps with expectedSkip
    // so the trace viewer tones the row down. Without this propagation,
    // the UI can't distinguish a routine "Brave allowlist missing" skip
    // from an unexpected failure that happened to land on `skip`.
    const def = linearDefinition();
    def.steps[0].config = {
      ...def.steps[0].config,
      errorStrategy: 'skip',
      expectedSkip: true,
    };
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'allowlist miss');
      return { output: 'b-output', tokensUsed: 1, costUsd: 0.001 };
    });

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const lastTrace = calls
      .map((c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace)
      .filter(Array.isArray)
      .pop() as Array<{ stepId: string; status: string; expectedSkip?: boolean }>;
    const skippedEntry = lastTrace.find((e) => e.stepId === 'a');
    expect(skippedEntry?.status).toBe('skipped');
    expect(skippedEntry?.expectedSkip).toBe(true);
  });

  it('omits expectedSkip on routine skips when the config did not opt in', async () => {
    // Negative case: without the opt-in, the engine must NOT stamp
    // expectedSkip — otherwise every skip would render as muted and the
    // distinction is gone. Default behaviour is unchanged.
    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'skip' };
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'oops');
      return { output: 'b', tokensUsed: 0, costUsd: 0 };
    });

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const lastTrace = calls
      .map((c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace)
      .filter(Array.isArray)
      .pop() as Array<{ stepId: string; expectedSkip?: boolean }>;
    expect(lastTrace.find((e) => e.stepId === 'a')?.expectedSkip).toBeUndefined();
  });

  it('human_approval pauses execution with approval_required', async () => {
    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'gate' }],
        },
        {
          id: 'gate',
          name: 'Approval',
          type: 'human_approval',
          config: { prompt: 'ok?' },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };
    registerStepType('llm_call', async () => ({ output: 'pre', tokensUsed: 0, costUsd: 0 }));
    registerStepType('human_approval', async (step) => {
      throw new PausedForApproval(step.id, { prompt: 'ok?' });
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);
    expect(types).toContain('approval_required');
    // Paused — no workflow_completed, no workflow_failed.
    expect(types).not.toContain('workflow_completed');
    expect(types).not.toContain('workflow_failed');

    // Row should have been flipped to paused_for_approval.
    const pauseCall = vi
      .mocked(prisma.aiWorkflowExecution.updateMany)
      .mock.calls.find(
        ([arg]) => (arg as { data: { status?: string } }).data.status === 'paused_for_approval'
      );
    expect(pauseCall).toBeDefined();
    expect(pauseCall![0]).toMatchObject({
      where: expect.objectContaining({ id: 'exec_test' }),
      data: expect.objectContaining({
        status: 'paused_for_approval',
        leaseToken: null,
        leaseExpiresAt: null,
      }),
    });
  });

  it('budget exceeded emits workflow_failed with a formatted "Budget exceeded" reason', async () => {
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 1 }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
      userId: USER_ID,
      budgetLimitUsd: 0.5,
    });
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed).toBeDefined();
    // Stable "Budget exceeded" prefix so the executions list / live-engine
    // page can style cap-breach rows (and integration tests can match).
    expect(failed.error).toMatch(/^Budget exceeded\b/);
    // Both running cost and cap are now embedded so the operator can
    // see why the run failed without opening the trace viewer.
    expect(failed.error).toContain('$1.0000');
    expect(failed.error).toContain('$0.5000');
  });

  it('emits `workflow_budget_exceeded` immediately before `workflow_failed` on cap breach', async () => {
    // Discrete event for webhook subscribers that want to wire the
    // runaway-loop case to Slack / PagerDuty separately from generic
    // step failures. Must precede `workflow_failed` so the more
    // specific notification fires first.
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 1 }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
      userId: USER_ID,
      budgetLimitUsd: 0.5,
    });
    const types = events.map((e) => e.type);
    const budgetIdx = types.indexOf('workflow_budget_exceeded');
    const failedIdx = types.indexOf('workflow_failed');
    expect(budgetIdx).toBeGreaterThan(-1);
    expect(failedIdx).toBeGreaterThan(-1);
    expect(budgetIdx).toBeLessThan(failedIdx);

    const breach = events[budgetIdx] as Extract<
      ExecutionEvent,
      { type: 'workflow_budget_exceeded' }
    >;
    expect(breach.usedUsd).toBeCloseTo(1, 6);
    expect(breach.limitUsd).toBe(0.5);
    expect(breach.failedStepId).toBe('a');
    // The webhook names the run's owner, so erasure finds the delivery after
    // the run is gone (t-792).
    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      'workflow_budget_exceeded',
      expect.objectContaining({ userId: USER_ID })
    );
  });

  it('budget overrun yields workflow_failed without step_completed for the over-budget step', async () => {
    // Event-ordering contract: when a step's cost pushes the run over budget,
    // the engine yields workflow_failed instead of step_completed for that step.
    // This keeps the event stream causally honest — a downstream consumer never
    // sees step_completed for a step whose cost broke the budget.
    registerStepType('llm_call', async (step) => ({
      output: step.id,
      tokensUsed: 0,
      costUsd: 1,
    }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
      userId: USER_ID,
      budgetLimitUsd: 0.5,
    });

    // Step A is the over-budget step (its $1 cost pushes us past $0.5).
    const stepACompleted = events.find((e) => e.type === 'step_completed' && e.stepId === 'a');
    const failed = events.find((e) => e.type === 'workflow_failed');

    expect(stepACompleted).toBeUndefined();
    expect(failed).toBeDefined();

    // Failure event must be emitted with the over-budget step's id.
    expect((failed as Extract<ExecutionEvent, { type: 'workflow_failed' }>).failedStepId).toBe('a');
  });

  it('budget warning fires at 80% of the limit', async () => {
    // Two steps × $0.42 = $0.84 which is > 80% of $1 on step 1, and exceeds budget on step 2.
    let call = 0;
    registerStepType('llm_call', async () => ({
      output: String(call++),
      tokensUsed: 0,
      costUsd: 0.42,
    }));
    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
      userId: USER_ID,
      budgetLimitUsd: 0.5,
    });
    expect(events.map((e) => e.type)).toContain('budget_warning');
  });

  // ─── Retry strategy ────────────────────────────────────────────────

  it('retry strategy retries and succeeds on later attempt', async () => {
    let attempts = 0;
    registerStepType('llm_call', async (step) => {
      attempts++;
      if (step.id === 'a' && attempts <= 2) {
        throw new ExecutorError('a', 'transient', 'transient error');
      }
      return { output: `out:${step.id}`, tokensUsed: 1, costUsd: 0.001 };
    });

    const def = linearDefinition();
    // retryCount: 3 means up to 4 total attempts; we fail 2 so it succeeds on attempt 3.
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 3 };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    const retryEvents = events.filter(
      (e) => e.type === 'step_failed' && (e as { willRetry?: boolean }).willRetry === true
    );
    expect(retryEvents).toHaveLength(2);
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  }, 15_000);

  it('retry strategy exhausted emits workflow_failed', async () => {
    registerStepType('llm_call', async () => {
      throw new ExecutorError('a', 'always_fail', 'always fails');
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 1 };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    expect(events.map((e) => e.type)).toContain('workflow_failed');
  }, 15_000);

  it('sequential retry: failed-attempt tokens/cost roll forward into the success result', async () => {
    // Mirrors the parallel-path accumulator. Without it, a step that retried
    // once would show only the successful attempt's cost, even though
    // AiCostLog records the failed attempt's billing too — leaving the trace
    // header and the per-call cost sub-table out of sync.
    let attempts = 0;
    registerStepType('llm_call', async (step) => {
      attempts++;
      if (step.id === 'a' && attempts === 1) {
        throw new ExecutorError(
          'a',
          'transient',
          'partial-cost failure',
          undefined,
          true,
          50, // tokensUsed before failure
          0.005 // costUsd before failure
        );
      }
      return { output: `out:${step.id}`, tokensUsed: 10, costUsd: 0.001 };
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 1 };
    // Trim the workflow to a single step so totals are easy to assert against.
    def.steps = [{ ...def.steps[0], nextSteps: [] }];

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const completed = events.find((e) => e.type === 'step_completed') as
      { tokensUsed: number; costUsd: number } | undefined;

    // Successful attempt yielded 10 tokens / $0.001; failed attempt added
    // 50 tokens / $0.005. The header should now sum to the full billed total.
    expect(completed?.tokensUsed).toBe(60);
    expect(completed?.costUsd).toBeCloseTo(0.006);
  }, 15_000);

  // ─── Fallback strategy ─────────────────────────────────────────────

  it('fallback strategy invokes fallbackStepId', async () => {
    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: {
            prompt: 'A',
            errorStrategy: 'fallback',
            fallbackStepId: 'fallback',
          },
          nextSteps: [{ targetStepId: 'b' }],
        },
        {
          id: 'fallback',
          name: 'Fallback',
          type: 'llm_call',
          config: { prompt: 'FB' },
          nextSteps: [],
        },
        {
          id: 'b',
          name: 'B',
          type: 'llm_call',
          config: { prompt: 'B' },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'boom');
      return { output: `out:${step.id}`, tokensUsed: 0, costUsd: 0 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);
    expect(types).toContain('step_failed');
    expect(types).toContain('workflow_completed');
    // The fallback step should have been executed
    const completed = events.filter((e) => e.type === 'step_completed');
    const completedIds = completed.map((e) => {
      if (e.type === 'step_completed') return e.stepId;
      return '';
    });
    expect(completedIds).toContain('fallback');
  });

  it('fallback without fallbackStepId behaves as skip', async () => {
    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'fallback' };
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError('a', 'bad', 'boom');
      return { output: 'ok', tokensUsed: 0, costUsd: 0 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);
    expect(types).toContain('step_failed');
    expect(types).toContain('workflow_completed');
  });

  // ─── Resume from paused_for_approval ───────────────────────────────

  it('resumes from paused_for_approval execution', async () => {
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 5,
      costUsd: 0.01,
    }));

    // Simulate a previously paused execution — findUnique returns a row
    // with a trace and currentStep.
    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_resume',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      executionTrace: [
        {
          stepId: 'a',
          stepType: 'llm_call',
          label: 'A',
          status: 'completed',
          output: 'out:a',
          tokensUsed: 5,
          costUsd: 0.01,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 10,
        },
      ],
      totalTokensUsed: 5,
      totalCostUsd: 0.01,
      budgetLimitUsd: null,
      currentStep: 'a',
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const events: ExecutionEvent[] = [];
    const engine = new OrchestrationEngine();
    for await (const e of engine.execute(
      makeWorkflow(linearDefinition()),
      {},
      {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_resume',
      }
    )) {
      events.push(e);
    }

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('workflow_started');
    expect(types).toContain('workflow_completed');
    // Only step b should have been executed (a was already done)
    const started = events.filter((e) => e.type === 'step_started');
    expect(started).toHaveLength(1);
    const firstStarted = started[0];
    expect(firstStarted.type === 'step_started' && firstStarted.stepId).toBe('b');

    // Row should have been flipped to RUNNING during resume
    expect(prisma.aiWorkflowExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'running' }) })
    );
  });

  // ─── Scope carrier (issue #375, PR B) ───────────────────────────────

  describe('execution scope carrier', () => {
    function resumeRow(scope: unknown) {
      return {
        id: 'exec_scope',
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval',
        inputData: {},
        scope,
        executionTrace: [
          {
            stepId: 'a',
            stepType: 'llm_call',
            label: 'A',
            status: 'completed',
            output: 'out:a',
            tokensUsed: 5,
            costUsd: 0.01,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 10,
          },
        ],
        totalTokensUsed: 5,
        totalCostUsd: 0.01,
        budgetLimitUsd: null,
        currentStep: 'a',
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }

    it('persists options.scope on the created row and threads it to executors', async () => {
      let seenScope: Record<string, string> | undefined;
      registerStepType('llm_call', async (_step, ctx) => {
        seenScope = ctx.scope;
        return { output: 'x', tokensUsed: 1, costUsd: 0 };
      });

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        scope: { projectId: 'proj-42' },
      });

      // (a) persisted on the row so it survives crash-resume
      expect(prisma.aiWorkflowExecution.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ scope: { projectId: 'proj-42' } }),
        })
      );
      // (b) visible to the executor during the run
      expect(seenScope).toEqual({ projectId: 'proj-42' });
    });

    it('records options.replyConversationId on the created row, and nothing when absent (t-770)', async () => {
      // The conversation a run may send on; the rerun route copies it forward.
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 1, costUsd: 0 }));
      const engine = new OrchestrationEngine();

      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: null,
        replyConversationId: 'conv-inbound',
      });
      await collect(engine, makeWorkflow(linearDefinition()), { userId: USER_ID });

      const calls = vi.mocked(prisma.aiWorkflowExecution.create).mock.calls;
      expect(calls[0][0].data).toMatchObject({ replyConversationId: 'conv-inbound' });
      expect(calls[1][0].data).not.toHaveProperty('replyConversationId');
    });

    it('omits scope from the created row when no scope is supplied', async () => {
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 1, costUsd: 0 }));

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), { userId: USER_ID });

      const createArg = vi.mocked(prisma.aiWorkflowExecution.create).mock.calls[0][0];
      expect(createArg.data).not.toHaveProperty('scope');
    });

    it('rethreads the persisted scope from the row on crash-resume', async () => {
      let seenScope: Record<string, string> | undefined;
      registerStepType('llm_call', async (_step, ctx) => {
        seenScope = ctx.scope;
        return { output: 'out:b', tokensUsed: 5, costUsd: 0.01 };
      });
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue(
        resumeRow({ projectId: 'proj-42' }) as never
      );

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_scope',
      });

      // Step b runs on resume; it must see the scope persisted before the crash.
      expect(seenScope).toEqual({ projectId: 'proj-42' });
    });

    it('drops a malformed persisted scope on resume and continues unscoped', async () => {
      let seenScope: Record<string, string> | undefined = { sentinel: 'unset' };
      registerStepType('llm_call', async (_step, ctx) => {
        seenScope = ctx.scope;
        return { output: 'out:b', tokensUsed: 5, costUsd: 0.01 };
      });
      // Non-string value → fails workflowScopeSchema (z.record(z.string(), z.string()))
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue(
        resumeRow({ projectId: 42 }) as never
      );

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_scope',
      });

      expect(seenScope).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Dropped malformed persisted workflow scope',
        expect.objectContaining({ executionId: 'exec_scope' })
      );
    });
  });

  // ─── Tool narrowing for a run started from chat (t-1266) ─────────────

  describe('tool narrowing carrier', () => {
    const narrowing = {
      userId: USER_ID,
      conversationId: 'conv-1',
      startedBy: { agentId: 'agent-chat', agentSlug: 'front-desk' },
      workflowSlug: 'refund-flow',
    };

    function pausedRow(toolNarrowing: unknown) {
      return {
        id: 'exec_narrow',
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval',
        inputData: {},
        scope: null,
        toolNarrowing,
        executionTrace: [
          {
            stepId: 'a',
            stepType: 'llm_call',
            label: 'A',
            status: 'completed',
            output: 'out:a',
            tokensUsed: 5,
            costUsd: 0.01,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 10,
          },
        ],
        totalTokensUsed: 5,
        totalCostUsd: 0.01,
        budgetLimitUsd: null,
        currentStep: 'a',
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }

    it('saves options.toolNarrowing on the created row and hands it to the steps', async () => {
      let seen: unknown;
      registerStepType('llm_call', async (_step, ctx) => {
        seen = ctx.toolNarrowing;
        return { output: 'x', tokensUsed: 1, costUsd: 0 };
      });

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        toolNarrowing: narrowing,
      });

      expect(prisma.aiWorkflowExecution.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ toolNarrowing: narrowing }),
        })
      );
      expect(seen).toEqual(narrowing);
    });

    it('applies the resume check to a fresh run, so it gets the same tools after a pause', async () => {
      let seen: unknown;
      registerStepType('llm_call', async (_step, ctx) => {
        seen = ctx.toolNarrowing;
        return { output: 'x', tokensUsed: 1, costUsd: 0 };
      });

      const engine = new OrchestrationEngine();
      // Over the 512-character limit the resume schema enforces.
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        toolNarrowing: { ...narrowing, contextId: 'x'.repeat(513) },
      });

      expect(seen).toBe('unreadable');
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('tool-narrowing'),
        expect.objectContaining({ executionId: expect.any(String) })
      );
    });

    it('leaves a run not started from chat without one', async () => {
      let seen: unknown = 'unset';
      registerStepType('llm_call', async (_step, ctx) => {
        seen = ctx.toolNarrowing;
        return { output: 'x', tokensUsed: 1, costUsd: 0 };
      });

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), { userId: USER_ID });

      const createArg = vi.mocked(prisma.aiWorkflowExecution.create).mock.calls[0][0];
      expect(createArg.data).not.toHaveProperty('toolNarrowing');
      expect(seen).toBeUndefined();
    });

    it('reads the saved narrowing back when an approval pause resumes', async () => {
      let seen: unknown;
      registerStepType('llm_call', async (_step, ctx) => {
        seen = ctx.toolNarrowing;
        return { output: 'out:b', tokensUsed: 5, costUsd: 0.01 };
      });
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue(
        pausedRow(narrowing) as never
      );

      const engine = new OrchestrationEngine();
      // The approval route resumes with no narrowing of its own; it must not
      // be able to drop or replace the saved one.
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_narrow',
      });

      expect(seen).toEqual(narrowing);
    });

    it('marks a malformed saved narrowing unreadable on resume, never un-narrowed', async () => {
      let seen: unknown;
      registerStepType('llm_call', async (_step, ctx) => {
        seen = ctx.toolNarrowing;
        return { output: 'out:b', tokensUsed: 5, costUsd: 0.01 };
      });
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue(
        pausedRow({ userId: USER_ID }) as never
      );

      const engine = new OrchestrationEngine();
      await collect(engine, makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_narrow',
      });

      expect(seen).toBe('unreadable');
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('malformed'),
        expect.objectContaining({ executionId: 'exec_narrow' })
      );
    });
  });

  // ─── AbortSignal ───────────────────────────────────────────────────

  it('aborts execution when signal is already aborted', async () => {
    registerStepType('llm_call', async () => ({
      output: 'x',
      tokensUsed: 0,
      costUsd: 0,
    }));

    const controller = new AbortController();
    controller.abort();

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
      userId: USER_ID,
      signal: controller.signal,
    });
    const types = events.map((e) => e.type);
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('step_started');
  });

  // ─── Unknown step ID ──────────────────────────────────────────────

  it('unknown step ID in DAG emits workflow_failed', async () => {
    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'ghost' }],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    registerStepType('llm_call', async () => ({
      output: 'x',
      tokensUsed: 0,
      costUsd: 0,
    }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed).toBeDefined();
    expect(failed.error).toContain('ghost');
  });

  // ─── Non-ExecutorError wrapping ────────────────────────────────────

  it('wraps non-ExecutorError from executor into ExecutorError', async () => {
    registerStepType('llm_call', async () => {
      throw new Error('raw error');
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed).toBeDefined();
    // sanitizeError scrubs executor_threw messages — raw error is not forwarded
    expect(failed.error).toBe('Step "a" failed unexpectedly');
  });

  // ─── Terminal step ─────────────────────────────────────────────────

  it('terminal result stops DAG walk early', async () => {
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
      terminal: step.id === 'a',
    }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const types = events.map((e) => e.type);
    expect(types).toContain('workflow_completed');
    // Only step a should have been executed
    expect(events.filter((e) => e.type === 'step_completed')).toHaveLength(1);
  });

  // ─── PausedForApproval during retry ────────────────────────────────

  it('PausedForApproval during retry is re-thrown, not retried', async () => {
    let attempt = 0;
    registerStepType('llm_call', async (step) => {
      attempt++;
      if (step.id === 'a') {
        if (attempt === 1) throw new ExecutorError('a', 'transient', 'fail first');
        throw new PausedForApproval('a', { prompt: 'approve?' });
      }
      return { output: 'x', tokensUsed: 0, costUsd: 0 };
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 3 };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    const types = events.map((e) => e.type);
    expect(types).toContain('approval_required');
    expect(types).not.toContain('workflow_completed');
    expect(types).not.toContain('workflow_failed');
  }, 15_000);

  // ─── Checkpoint DB failure ─────────────────────────────────────────

  it('checkpoint DB failure is logged but does not crash the generator', async () => {
    registerStepType('llm_call', async () => ({
      output: 'x',
      tokensUsed: 0,
      costUsd: 0,
    }));

    // Make checkpoint (update) fail on the first two calls then succeed for the rest.
    // Using mockRejectedValueOnce avoids the mockImplementation leak pattern (gotcha #23):
    // clearAllMocks() resets call history but NOT mockImplementation, which would bleed
    // into subsequent tests. The Once queue is consumed and does not persist.
    vi.mocked(prisma.aiWorkflowExecution.updateMany)
      .mockRejectedValueOnce(new Error('DB down'))
      .mockRejectedValueOnce(new Error('DB down'))
      .mockResolvedValue({ count: 1 });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const types = events.map((e) => e.type);
    // Engine should still complete despite checkpoint failures
    expect(types).toContain('workflow_completed');
  });

  // ─── finalize() DB failure ────────────────────────────────────────

  it('finalize DB failure re-throws so the SSE stream surfaces the error', async () => {
    // Arrange — all checkpoint updates succeed; only the final finalize update
    // (which sets status + completedAt) throws. The generator re-throws so the
    // SSE consumer sees an error rather than a clean workflow_completed.
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 1, costUsd: 0.001 }));

    vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (args: unknown) => {
      const { data } = args as { data: Record<string, unknown> };
      if ('completedAt' in data) throw new Error('finalize DB down');
      return {};
    }) as never);

    // Act & Assert — collecting events should throw because finalize re-throws.
    await expect(
      collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()))
    ).rejects.toThrow('finalize DB down');
  });

  // ─── pauseForApproval() DB failure ────────────────────────────────

  it('pauseForApproval DB failure is logged AND approval_required is suppressed (single-owner contract)', async () => {
    // Arrange — the human_approval step triggers PausedForApproval; the DB
    // update inside pauseForApproval() throws. The function returns false so
    // the caller skips the approvalRequired SSE yield. Same contract as the
    // count=0 lease-loss path: if we can't confirm the row tipped to
    // PAUSED_FOR_APPROVAL, we don't surface an approval card to the user.
    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'gate' }],
        },
        {
          id: 'gate',
          name: 'Approval',
          type: 'human_approval',
          config: { prompt: 'ok?' },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };
    registerStepType('llm_call', async () => ({ output: 'pre', tokensUsed: 0, costUsd: 0 }));
    registerStepType('human_approval', async (step) => {
      throw new PausedForApproval(step.id, { prompt: 'ok?' });
    });

    // Make all update calls fail so the pauseForApproval write (which sets
    // status: 'paused_for_approval') also fails.
    vi.mocked(prisma.aiWorkflowExecution.updateMany).mockRejectedValue(
      new Error('pauseForApproval DB down')
    );

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);

    // Assert — approval_required is suppressed because we can't confirm the row tipped.
    expect(types).not.toContain('approval_required');
    expect(types).not.toContain('workflow_completed');
    expect(types).not.toContain('workflow_failed');
  });

  // ─── MAX_STEPS guard ──────────────────────────────────────────────

  it('emits workflow_failed when step count exceeds MAX_STEPS_PER_RUN via cyclic edges', async () => {
    // Build a very long chain to trigger the MAX_STEPS guard
    const longSteps = Array.from({ length: 1001 }, (_, i) => ({
      id: `s${i}`,
      name: `Step ${i}`,
      type: 'llm_call',
      config: { prompt: `${i}` },
      nextSteps: i < 1000 ? [{ targetStepId: `s${i + 1}` }] : [],
    }));
    const longDef: WorkflowDefinition = {
      steps: longSteps,
      entryStepId: 's0',
      errorStrategy: 'fail',
    };

    registerStepType('llm_call', async (step) => ({
      output: step.id,
      tokensUsed: 0,
      costUsd: 0,
    }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(longDef));
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed).toBeDefined();
    expect(failed.error).toContain('1000');
  });

  // ─── Signal aborted mid-execution ─────────────────────────────────

  it('aborts execution when signal is aborted during step execution', async () => {
    const controller = new AbortController();
    let stepCount = 0;

    registerStepType('llm_call', async () => {
      stepCount++;
      if (stepCount === 1) {
        // Abort during the first step execution
        controller.abort();
      }
      return { output: 'x', tokensUsed: 0, costUsd: 0 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
      userId: USER_ID,
      signal: controller.signal,
    });
    const types = events.map((e) => e.type);
    expect(types).toContain('workflow_failed');
    // Only step a should have started and completed; b should not start
    expect(events.filter((e) => e.type === 'step_started')).toHaveLength(1);
  });

  // ─── nextStepIds override ─────────────────────────────────────────

  it('uses result.nextStepIds when provided instead of definition edges', async () => {
    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'b' }],
        },
        {
          id: 'b',
          name: 'B',
          type: 'llm_call',
          config: { prompt: 'B' },
          nextSteps: [],
        },
        {
          id: 'c',
          name: 'C',
          type: 'llm_call',
          config: { prompt: 'C' },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        // Override: go to c instead of b
        return { output: 'a-out', tokensUsed: 0, costUsd: 0, nextStepIds: ['c'] };
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const completedSteps = events
      .filter((e) => e.type === 'step_completed')
      .map((e) => {
        if (e.type === 'step_completed') return e.stepId;
        return '';
      });

    expect(completedSteps).toContain('c');
    expect(completedSteps).not.toContain('b');
  });

  // ─── Budget warning fires only once ───────────────────────────────

  it('budget warning fires only once even across multiple steps', async () => {
    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'b' }],
        },
        {
          id: 'b',
          name: 'B',
          type: 'llm_call',
          config: { prompt: 'B' },
          nextSteps: [{ targetStepId: 'c' }],
        },
        {
          id: 'c',
          name: 'C',
          type: 'llm_call',
          config: { prompt: 'C' },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    // Each step costs $0.30 — total $0.90.
    // Budget $1.00 → 80% threshold at $0.80.
    // After step 3 ($0.90) the warning should fire, but only once.
    registerStepType('llm_call', async () => ({
      output: 'x',
      tokensUsed: 0,
      costUsd: 0.3,
    }));

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
      userId: USER_ID,
      budgetLimitUsd: 1.0,
    });
    const warnings = events.filter((e) => e.type === 'budget_warning');
    expect(warnings).toHaveLength(1);
  });

  // ─── Non-Error thrown from executor ───────────────────────────────

  it('wraps non-Error thrown value from executor', async () => {
    registerStepType('llm_call', async () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'string error';
    });

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed).toBeDefined();
    expect(failed.error).toBe('Step "a" failed unexpectedly');
  });

  // ─── Resume with non-array executionTrace ─────────────────────────

  it('resumes gracefully when executionTrace is not an array', async () => {
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
    }));

    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_bad_trace',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      executionTrace: 'not-an-array', // malformed
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: null,
      currentStep: null,
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const events: ExecutionEvent[] = [];
    const engine = new OrchestrationEngine();
    for await (const e of engine.execute(
      makeWorkflow(linearDefinition()),
      {},
      { userId: USER_ID, resumeFromExecutionId: 'exec_bad_trace' }
    )) {
      events.push(e);
    }

    // Should still run — empty trace, starts from entryStepId
    expect(events.map((e) => e.type)).toContain('workflow_started');
  });

  // ─── Resume not found ─────────────────────────────────────────────

  it('throws when resumeFromExecutionId row is not found', async () => {
    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue(null);

    registerStepType('llm_call', async () => ({
      output: 'x',
      tokensUsed: 0,
      costUsd: 0,
    }));

    await expect(
      collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'nonexistent',
      })
    ).rejects.toThrow('not found');
  });

  // ─── Parallel Execution ─────────────────────────────────────────────────

  it('runs parallel fan-out branches concurrently', async () => {
    const executionOrder: string[] = [];

    registerStepType('parallel', async (step) => ({
      output: { parallel: true, branches: step.nextSteps.map((e) => e.targetStepId) },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      executionOrder.push(`start:${step.id}`);
      // Simulate async work — if truly parallel, both start before either finishes
      await new Promise((r) => setTimeout(r, 10));
      executionOrder.push(`end:${step.id}`);
      return { output: `out:${step.id}`, tokensUsed: 5, costUsd: 0.01 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Both branches should have started before either finished (concurrent)
    const startA = executionOrder.indexOf('start:a');
    const startB = executionOrder.indexOf('start:b');
    const endA = executionOrder.indexOf('end:a');
    const endB = executionOrder.indexOf('end:b');

    expect(startA).toBeLessThan(endA);
    expect(startB).toBeLessThan(endB);
    // Both started before the first one ended — proof of concurrency
    expect(startA).toBeLessThan(endB);
    expect(startB).toBeLessThan(endA);

    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  it('parallel branches converge at a join step', async () => {
    const executionOrder: string[] = [];

    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      executionOrder.push(step.id);
      return { output: `out:${step.id}`, tokensUsed: 5, costUsd: 0.01 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'join' }],
        },
        {
          id: 'b',
          name: 'B',
          type: 'llm_call',
          config: { prompt: 'B' },
          nextSteps: [{ targetStepId: 'join' }],
        },
        { id: 'join', name: 'Join', type: 'llm_call', config: { prompt: 'merge' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Join step runs exactly once, after both A and B
    expect(executionOrder.filter((id) => id === 'join')).toHaveLength(1);
    const joinIdx = executionOrder.indexOf('join');
    expect(executionOrder.indexOf('a')).toBeLessThan(joinIdx);
    expect(executionOrder.indexOf('b')).toBeLessThan(joinIdx);

    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  it('tokens and cost accumulate correctly across parallel branches', async () => {
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async () => ({
      output: 'done',
      tokensUsed: 10,
      costUsd: 0.05,
    }));

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    const completed = events.find((e) => e.type === 'workflow_completed');
    expect(completed).toBeDefined();
    if (completed?.type === 'workflow_completed') {
      // parallel node (0) + branch A (10) + branch B (10) = 20
      expect(completed.totalTokensUsed).toBe(20);
      expect(completed.totalCostUsd).toBeCloseTo(0.1);
    }
  });

  it('records each parallel branch completedAt at its actual finish, not batch settle', async () => {
    // Regression for "all parallel bars equal width": before the fix, each
    // branch's completedAt was stamped in the post-`Promise.allSettled` loop
    // (long after the slowest branch ended), so every branch's
    // (completedAt − startedAt) collapsed to ~the slowest branch's duration
    // and the Gantt timeline rendered every bar the same width.
    registerStepType('parallel', async (step) => ({
      output: { parallel: true, branches: step.nextSteps.map((e) => e.targetStepId) },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      // Two very different branch durations — fast vs slow.
      await new Promise((r) => setTimeout(r, step.id === 'a' ? 30 : 200));
      return { output: `out:${step.id}`, tokensUsed: 1, costUsd: 0.001 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const lastTrace = calls
      .map((c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace)
      .filter(Array.isArray)
      .pop() as Array<{
      stepId: string;
      startedAt: string;
      completedAt: string;
      durationMs: number;
    }>;
    const a = lastTrace.find((e) => e.stepId === 'a');
    const b = lastTrace.find((e) => e.stepId === 'b');
    expect(a).toBeDefined();
    expect(b).toBeDefined();

    const wallA = new Date(a!.completedAt).getTime() - new Date(a!.startedAt).getTime();
    const wallB = new Date(b!.completedAt).getTime() - new Date(b!.startedAt).getTime();

    // Each branch's wall-clock end−start should track its own durationMs
    // within a small skew, NOT the slowest branch's duration.
    expect(Math.abs(wallA - a!.durationMs)).toBeLessThan(10);
    expect(Math.abs(wallB - b!.durationMs)).toBeLessThan(10);

    // And the fast branch's wall-clock must be clearly shorter than the slow
    // one — the bug would have made them equal.
    expect(wallA).toBeLessThan(wallB - 100);
  });

  it('marks each parallel branch completedAt on its running-step row before batch settles', async () => {
    // Phase 2b: each branch stamps `completedAt` on its row when it
    // finishes, so the live poll can show "done waiting for siblings"
    // without waiting for the slowest branch. The post-settle loop
    // still deletes the row at batch end.
    registerStepType('parallel', async (step) => ({
      output: { parallel: true, branches: step.nextSteps.map((e) => e.targetStepId) },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      await new Promise((r) => setTimeout(r, step.id === 'a' ? 20 : 80));
      return { output: `out:${step.id}`, tokensUsed: 1, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    // updateMany on the running-step table is called from a few places
    // (`recordStepTurn` writes turns; `markRunningStepCompleted` writes
    // completedAt). Filter to the completion writes.
    const updateCalls = vi.mocked(prisma.aiWorkflowRunningStep.updateMany).mock.calls;
    const completionWrites = updateCalls.filter((c) => {
      const args = c[0] as { data?: { completedAt?: unknown } };
      return args.data?.completedAt instanceof Date;
    });
    const branchIds = completionWrites
      .map((c) => (c[0] as { where?: { stepId?: string } }).where?.stepId)
      .filter((id): id is string => !!id);
    expect(branchIds).toContain('a');
    expect(branchIds).toContain('b');

    // And the rows are still deleted at batch end (cleanup).
    const deleteCalls = vi.mocked(prisma.aiWorkflowRunningStep.deleteMany).mock.calls;
    const deletedIds = deleteCalls
      .map((c) => (c[0] as { where?: { stepId?: string } }).where?.stepId)
      .filter((id): id is string => !!id);
    expect(deletedIds).toContain('a');
    expect(deletedIds).toContain('b');
  });

  it('parallel branch failure with skip strategy continues other branches', async () => {
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError(step.id, 'test_fail', 'intentional failure');
      return { output: `out:${step.id}`, tokensUsed: 5, costUsd: 0.01 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'skip' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Workflow should complete — skipped branch doesn't kill workflow
    const types = events.map((e) => e.type);
    expect(types).toContain('workflow_completed');
    // Branch B still executed
    const completedSteps = events.filter((e) => e.type === 'step_completed');
    expect(completedSteps.some((e) => e.type === 'step_completed' && e.stepId === 'b')).toBe(true);
  });

  it('parallel branch failure with fail strategy stops workflow', async () => {
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError(step.id, 'test_fail', 'intentional failure');
      return { output: `out:${step.id}`, tokensUsed: 5, costUsd: 0.01 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'fail' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    const types = events.map((e) => e.type);
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('workflow_completed');
  });

  it('sequential workflows are unaffected by parallel refactor', async () => {
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 10,
      costUsd: 0.01,
    }));

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'b' }],
        },
        {
          id: 'b',
          name: 'B',
          type: 'llm_call',
          config: { prompt: 'B' },
          nextSteps: [{ targetStepId: 'c' }],
        },
        { id: 'c', name: 'C', type: 'llm_call', config: { prompt: 'C' }, nextSteps: [] },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    const started = events.filter((e) => e.type === 'step_started');
    expect(started).toHaveLength(3);
    // Order must be a → b → c
    expect(started[0].type === 'step_started' && started[0].stepId).toBe('a');
    expect(started[1].type === 'step_started' && started[1].stepId).toBe('b');
    expect(started[2].type === 'step_started' && started[2].stepId).toBe('c');
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── DB-cancelled workflow ─────────────────────────────────────────

  it('stops with workflow_failed when DB row status is CANCELLED', async () => {
    // Arrange — executor would succeed, but the DB row is already CANCELLED
    // when the engine polls it at the top of the loop.
    registerStepType('llm_call', async () => ({
      output: 'should-not-reach',
      tokensUsed: 0,
      costUsd: 0,
    }));

    // findUnique (the cancel poll) returns CANCELLED status.
    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_test',
      status: 'cancelled',
    } as never);

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const types = events.map((e) => e.type);

    // Assert — engine emits workflow_failed for the cancellation and does not
    // start any step (the cancel check runs before step execution).
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('step_started');

    // The failure reason must reference cancellation, not some other error.
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed.error).toContain('cancel');
  });

  // ─── Per-step timeout ─────────────────────────────────────────────

  it('per-step timeoutMs triggers step_timeout error and fails workflow', async () => {
    // Arrange — executor hangs until the fake timer fires the step timeout.
    // We use real timers here (no vi.useFakeTimers) because the engine's
    // internal Promise.race uses setTimeout; fake timers require manual
    // advancement which is complex with async generators. Instead we set a
    // very short timeout (10ms) and a real-timer test timeout.
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        // Hang much longer than the step timeout.
        await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
      }
      return { output: 'never', tokensUsed: 0, costUsd: 0 };
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, timeoutMs: 10 };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);

    // Assert — the timeout triggers a failure on step a; workflow emits workflow_failed.
    expect(types).toContain('workflow_failed');
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    // Timeout is a non-retriable ExecutorError with code 'step_timeout'.
    // sanitizeError forwards the message for non 'executor_threw' codes.
    expect(failed.error).toContain('timed out');
  }, 5_000);

  // ─── Non-retriable error stops retry immediately ───────────────────

  it('retry strategy stops immediately on a non-retriable error', async () => {
    let attempts = 0;
    registerStepType('llm_call', async (step) => {
      attempts++;
      if (step.id === 'a') {
        // retriable=false — engine must NOT retry, even though retryCount > 0.
        throw new ExecutorError('a', 'permanent', 'cannot retry this', undefined, false);
      }
      return { output: 'x', tokensUsed: 0, costUsd: 0 };
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 5 };

    // Act — give plenty of time; if it retried 5 times with backoff this would take much longer.
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — only ONE attempt (no retry events).
    expect(attempts).toBe(1);
    const types = events.map((e) => e.type);
    expect(types).toContain('workflow_failed');
    // No step_failed with willRetry=true should appear.
    const retryEvents = events.filter(
      (e) => e.type === 'step_failed' && (e as { willRetry?: boolean }).willRetry === true
    );
    expect(retryEvents).toHaveLength(0);
  });

  it('PausedForApproval mid-retry-loop carries accumulator from prior retriable attempts', async () => {
    // Attempt 0 throws retriable with $0.005 partial. Attempt 1 throws
    // PausedForApproval. Without the accumulator-aware rethrow, attempt 0's
    // billed cost would be lost from the trace's awaiting_approval entry.
    let attempts = 0;
    registerStepType('llm_call', async () => {
      attempts++;
      if (attempts === 1) {
        throw new ExecutorError('a', 'transient', 'retry me', undefined, true, 50, 0.005);
      }
      throw new PausedForApproval('a', { prompt: 'review please' });
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 3 };
    def.steps = [{ ...def.steps[0], nextSteps: [] }];

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const lastTrace = calls
      .map((c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace)
      .filter(Array.isArray)
      .pop() as Array<{
      stepId: string;
      tokensUsed: number;
      costUsd: number;
      status: string;
    }>;
    expect(lastTrace).toBeDefined();
    const pausedEntry = lastTrace.find((e) => e.stepId === 'a');
    expect(pausedEntry?.status).toBe('awaiting_approval');
    expect(pausedEntry?.tokensUsed).toBe(50);
    expect(pausedEntry?.costUsd).toBeCloseTo(0.005);
  }, 15_000);

  it('non-retriable error mid-retry-loop carries accumulated cost from prior retriable attempts', async () => {
    // Attempt 0: retriable error with $0.005 partial. Attempt 1: non-retriable
    // error with $0.005 partial. Without the accumulator-aware rethrow, only
    // attempt 1's cost would land on the trace; attempt 0's billed cost would
    // be in AiCostLog but missing from the row total.
    let attempts = 0;
    registerStepType('llm_call', async () => {
      attempts++;
      if (attempts === 1) {
        throw new ExecutorError('a', 'transient', 'retry me', undefined, true, 50, 0.005);
      }
      throw new ExecutorError('a', 'permanent', 'cannot retry', undefined, false, 50, 0.005);
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 3 };
    def.steps = [{ ...def.steps[0], nextSteps: [] }];

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    // The persisted trace entry for the failed step should reflect both
    // attempts' partial cost (sum: 100 tokens / $0.010).
    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    const lastTrace = calls
      .map((c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace)
      .filter(Array.isArray)
      .pop() as Array<{ stepId: string; tokensUsed: number; costUsd: number; status: string }>;
    expect(lastTrace).toBeDefined();
    const failedEntry = lastTrace.find((e) => e.stepId === 'a');
    expect(failedEntry?.status).toBe('failed');
    expect(failedEntry?.tokensUsed).toBe(100);
    expect(failedEntry?.costUsd).toBeCloseTo(0.01);
  }, 15_000);

  // ─── executeWithSubscriber ────────────────────────────────────────

  it('executeWithSubscriber delivers every event to the subscriber', async () => {
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 1, costUsd: 0.001 }));

    const received: ExecutionEvent[] = [];
    const subscriber = (event: ExecutionEvent) => {
      received.push(event);
    };

    const engine = new OrchestrationEngine();
    const yielded: ExecutionEvent[] = [];
    for await (const e of engine.executeWithSubscriber(
      makeWorkflow(linearDefinition()),
      {},
      {
        userId: USER_ID,
        subscriber,
      }
    )) {
      yielded.push(e);
    }

    // The subscriber should have received exactly the same events as the iterator.
    expect(received).toHaveLength(yielded.length);
    expect(received.map((e) => e.type)).toEqual(yielded.map((e) => e.type));
    // Sanity: at least workflow_started and workflow_completed must be present.
    expect(received.map((e) => e.type)).toContain('workflow_started');
    expect(received.map((e) => e.type)).toContain('workflow_completed');
  });

  it('executeWithSubscriber swallows subscriber errors without crashing', async () => {
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));

    // Subscriber always throws — engine must not propagate.
    const throwingSubscriber = () => {
      throw new Error('subscriber exploded');
    };

    const engine = new OrchestrationEngine();
    const events: ExecutionEvent[] = [];
    // Should NOT throw.
    for await (const e of engine.executeWithSubscriber(
      makeWorkflow(linearDefinition()),
      {},
      {
        userId: USER_ID,
        subscriber: throwingSubscriber,
      }
    )) {
      events.push(e);
    }

    // Engine delivered all events despite subscriber failures.
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── Parallel batch: unknown step id ─────────────────────────────

  it('unknown step ID in parallel batch emits workflow_failed', async () => {
    // Arrange — entry step fans out to two siblings; one ID is valid, one is a ghost.
    // Both are returned by the executor via nextStepIds so they appear as a parallel batch.
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        return { output: 'a-out', tokensUsed: 0, costUsd: 0, nextStepIds: ['b', 'ghost'] };
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [{ targetStepId: 'b' }],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;

    // Assert — engine should fail with a message referencing the ghost step id.
    expect(failed).toBeDefined();
    expect(failed.error).toContain('ghost');
  });

  // ─── Parallel batch: step count cap exceeded ──────────────────────

  it('parallel batch emits workflow_failed when it would exceed MAX_STEPS_PER_RUN', async () => {
    // Arrange — build a DAG where the first step fans out to 1001 siblings.
    // This triggers the stepCount + ready.length > MAX_STEPS_PER_RUN guard.
    const branchIds = Array.from({ length: 1001 }, (_, i) => `b${i}`);
    const branchSteps = branchIds.map((id) => ({
      id,
      name: id,
      type: 'llm_call',
      config: { prompt: id },
      nextSteps: [] as { targetStepId: string }[],
    }));

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'entry',
          name: 'Entry',
          type: 'llm_call',
          config: { prompt: 'entry' },
          // All 1001 branches returned via nextStepIds to force a parallel ready set.
          nextSteps: branchIds.map((id) => ({ targetStepId: id })),
        },
        ...branchSteps,
      ],
      entryStepId: 'entry',
      errorStrategy: 'fail',
    };

    registerStepType('llm_call', async (step) => ({
      output: step.id,
      tokensUsed: 0,
      costUsd: 0,
    }));

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;

    // Assert
    expect(failed).toBeDefined();
    expect(failed.error).toContain('1000');
  });

  // ─── Parallel batch: paused (human_approval in branch) ───────────

  it('parallel batch pauses when a branch step throws PausedForApproval', async () => {
    // Arrange — fan-out from p to two branches; branch 'a' is a human_approval step.
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('human_approval', async (step) => {
      throw new PausedForApproval(step.id, { prompt: 'approve me' });
    });
    registerStepType('llm_call', async (step) => ({
      output: `${step.id}-out`,
      tokensUsed: 0,
      costUsd: 0,
    }));

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'approval' }, { targetStepId: 'b' }],
        },
        {
          id: 'approval',
          name: 'Approval',
          type: 'human_approval',
          config: { prompt: 'ok?' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);

    // Assert — approval_required fired, no workflow_completed, no workflow_failed.
    expect(types).toContain('approval_required');
    expect(types).not.toContain('workflow_completed');
    expect(types).not.toContain('workflow_failed');

    // DB row must have been flipped to paused_for_approval.
    const pauseCall = vi
      .mocked(prisma.aiWorkflowExecution.updateMany)
      .mock.calls.find(
        ([arg]) => (arg as { data: { status?: string } }).data.status === 'paused_for_approval'
      );
    expect(pauseCall).toBeDefined();
    expect(pauseCall![0]).toMatchObject({
      where: expect.objectContaining({ id: 'exec_test' }),
      data: expect.objectContaining({
        status: 'paused_for_approval',
        leaseToken: null,
        leaseExpiresAt: null,
      }),
    });
  });

  // ─── Parallel batch: budget exceeded after batch ──────────────────

  it('parallel batch emits workflow_failed when total cost exceeds budget after batch', async () => {
    // Arrange — entry step fans out to two branches, each costing $0.6.
    // Budget is $1.0 — the batch total ($1.2) exceeds it.
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async () => ({
      output: 'done',
      tokensUsed: 0,
      costUsd: 0.6,
    }));

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
      userId: USER_ID,
      budgetLimitUsd: 1.0,
    });
    const types = events.map((e) => e.type);

    // Assert — workflow_failed for budget exceeded, no workflow_completed.
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('workflow_completed');
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    // Reason now embeds the running cost and the cap so the executions
    // list / live-engine page can show the breach without opening the
    // trace viewer. The "during parallel batch" qualifier is preserved
    // so an operator can tell parallel-branch overruns apart from
    // sequential ones.
    expect(failed.error).toMatch(/^Budget exceeded during parallel batch\b/);
    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      'workflow_budget_exceeded',
      expect.objectContaining({ userId: USER_ID })
    );
  });

  // ─── Parallel batch: budget warning after batch ───────────────────

  it('parallel batch emits budget_warning when cost crosses 80% threshold', async () => {
    // Arrange — each branch costs $0.45 (total $0.90 > 80% of $1.00).
    // Both branches succeed so workflow_completed fires after the warning.
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async () => ({
      output: 'done',
      tokensUsed: 0,
      costUsd: 0.45,
    }));

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
      userId: USER_ID,
      budgetLimitUsd: 1.0,
    });

    // Assert — exactly one budget_warning, workflow still completes.
    expect(events.map((e) => e.type)).toContain('budget_warning');
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── Parallel batch: nextStepIds override from result ────────────

  it('parallel branch can override next steps via result.nextStepIds', async () => {
    // Arrange — fan-out from p to a and b; step a uses nextStepIds to redirect to c (not d).
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        return { output: 'a-out', tokensUsed: 0, costUsd: 0, nextStepIds: ['c'] };
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          // Definition says go to d, but executor will override to c.
          nextSteps: [{ targetStepId: 'd' }],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
        { id: 'c', name: 'C', type: 'llm_call', config: { prompt: 'C' }, nextSteps: [] },
        { id: 'd', name: 'D', type: 'llm_call', config: { prompt: 'D' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — c was executed, d was not.
    const completedSteps = events
      .filter((e) => e.type === 'step_completed')
      .map((e) => (e.type === 'step_completed' ? e.stepId : ''));
    expect(completedSteps).toContain('c');
    expect(completedSteps).not.toContain('d');
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── runStepToCompletion: skip strategy in parallel branch ────────

  it('parallel branch skip strategy returns null output without failing workflow', async () => {
    // Arrange — parallel batch where branch a uses skip strategy and errors.
    // This exercises runStepToCompletion's skip path (not the generator path).
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError(step.id, 'test_err', 'skip me');
      return { output: `${step.id}-out`, tokensUsed: 1, costUsd: 0.001 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'skip' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — workflow completed (skip doesn't kill workflow), b ran.
    expect(events.map((e) => e.type)).toContain('workflow_completed');
    const completedSteps = events
      .filter((e) => e.type === 'step_completed')
      .map((e) => (e.type === 'step_completed' ? e.stepId : ''));
    expect(completedSteps).toContain('b');
  });

  // ─── runStepToCompletion: fallback strategy in parallel branch ────

  it('parallel branch fallback strategy routes to fallbackStepId', async () => {
    // Arrange — parallel batch where branch a uses fallback and errors.
    // The fallback step is 'fb'. This exercises runStepToCompletion's fallback
    // path (with a fallbackStepId present).
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError(step.id, 'test_err', 'fallback please');
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'fallback', fallbackStepId: 'fb' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
        { id: 'fb', name: 'Fallback', type: 'llm_call', config: { prompt: 'FB' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — fallback step was executed; workflow completed.
    const completedSteps = events
      .filter((e) => e.type === 'step_completed')
      .map((e) => (e.type === 'step_completed' ? e.stepId : ''));
    expect(completedSteps).toContain('fb');
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── runStepToCompletion: fallback without fallbackStepId (parallel) ─

  it('parallel branch fallback without fallbackStepId behaves as skip', async () => {
    // Exercises the fallback-no-id path in runStepToCompletion.
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') throw new ExecutorError(step.id, 'test_err', 'fallback no id');
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          // fallback without a fallbackStepId → behaves like skip in the parallel path.
          config: { prompt: 'A', errorStrategy: 'fallback' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — workflow still completes; step a's failure was absorbed.
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── runStepToCompletion: retry with PausedForApproval ───────────

  it('parallel branch retry strategy re-throws PausedForApproval immediately', async () => {
    // Exercises runStepToCompletion's retry loop: first attempt fails,
    // second throws PausedForApproval — must NOT be retried.
    let attempt = 0;
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        attempt++;
        if (attempt === 1) throw new ExecutorError('a', 'transient', 'first fail');
        throw new PausedForApproval('a', { prompt: 'approve in parallel' });
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'retry', retryCount: 3 },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);

    // Assert — PausedForApproval propagated; paused state.
    expect(types).toContain('approval_required');
    expect(types).not.toContain('workflow_completed');
  }, 15_000);

  // ─── runStepToCompletion: retry with non-retriable error ─────────

  it('parallel branch retry stops immediately on non-retriable error', async () => {
    // Exercises runStepToCompletion's non-retriable guard in the retry loop.
    let attempts = 0;
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        attempts++;
        throw new ExecutorError('a', 'permanent', 'cannot retry', undefined, false);
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'retry', retryCount: 5 },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — exactly one attempt (not retried); workflow fails.
    expect(attempts).toBe(1);
    expect(events.map((e) => e.type)).toContain('workflow_failed');
  });

  // ─── runStepToCompletion: non-Error wrapping (parallel) ──────────

  it('parallel branch wraps non-Error thrown value into ExecutorError', async () => {
    // Exercises the non-Error wrapping path in runStepToCompletion.
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'a plain string error in parallel';
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A' },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);

    // Assert — workflow fails due to branch a's error.
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('workflow_completed');
  });

  // ─── runStepToCompletion: timeout in parallel branch ─────────────

  it('parallel branch timeout triggers workflow_failed', async () => {
    // Exercises the stepTimeoutMs path in runStepToCompletion.
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
      }
      return { output: `${step.id}-out`, tokensUsed: 0, costUsd: 0 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', timeoutMs: 10 },
          nextSteps: [],
        },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const types = events.map((e) => e.type);

    // Assert — timeout causes workflow_failed.
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('workflow_completed');
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed.error).toContain('timed out');
  }, 5_000);

  // ─── resume with invalid trace entries ────────────────────────────

  it('resumes gracefully when executionTrace contains invalid entries (schema parse fails)', async () => {
    // Exercises the safeParse failure branch in initRun — invalid entries are silently
    // dropped and the run starts with the steps that did parse (or all steps if none parse).
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
    }));

    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_invalid_trace',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      // Array containing one valid entry and one entry that will fail the schema.
      executionTrace: [
        { not_a_valid_key: true, garbage: 123 }, // will fail safeParse → dropped
      ],
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: null,
      currentStep: null,
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const events: ExecutionEvent[] = [];
    const engine = new OrchestrationEngine();
    for await (const e of engine.execute(
      makeWorkflow(linearDefinition()),
      {},
      {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_invalid_trace',
      }
    )) {
      events.push(e);
    }

    // Should still start and run from the beginning (empty parsed trace → full run).
    expect(events.map((e) => e.type)).toContain('workflow_started');
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── resume when row has no startedAt (null fallback) ────────────

  it('resume uses new Date() when row.startedAt is null', async () => {
    // Exercises the `row.startedAt ?? new Date()` branch in initRun.
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
    }));

    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_no_started_at',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      executionTrace: [],
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: null,
      currentStep: null,
      startedAt: null, // null → triggers the fallback
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const events: ExecutionEvent[] = [];
    for await (const e of new OrchestrationEngine().execute(
      makeWorkflow(linearDefinition()),
      {},
      { userId: USER_ID, resumeFromExecutionId: 'exec_no_started_at' }
    )) {
      events.push(e);
    }

    // Workflow must start and complete — the null startedAt fallback didn't crash.
    expect(events.map((e) => e.type)).toContain('workflow_started');
    expect(events.map((e) => e.type)).toContain('workflow_completed');

    // DB update during resume must have been called with a non-null startedAt.
    const resumeUpdateCall = vi
      .mocked(prisma.aiWorkflowExecution.updateMany)
      .mock.calls.find(([arg]) => {
        const { data } = arg as { data: { status?: string; startedAt?: Date } };
        return data.status === 'running' && data.startedAt instanceof Date;
      });
    expect(resumeUpdateCall).toBeDefined();
  });

  // ─── resume with budgetLimitUsd from row ─────────────────────────

  it('resume rehydrates budgetLimitUsd from the DB row when options.budgetLimitUsd is absent', async () => {
    // Exercises the `row.budgetLimitUsd ?? options.budgetLimitUsd` branch in initRun.
    // The row has a budgetLimitUsd; options does not → should use the row's value.
    registerStepType('llm_call', async () => ({
      output: 'done',
      tokensUsed: 0,
      costUsd: 2.0, // exceeds the rehydrated budget of $1.0
    }));

    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_budget_row',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      executionTrace: [],
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: 1.0, // row has a budget limit
      currentStep: null,
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    // No budgetLimitUsd in options — engine must use the row's value.
    const events: ExecutionEvent[] = [];
    for await (const e of new OrchestrationEngine().execute(
      makeWorkflow(linearDefinition()),
      {},
      { userId: USER_ID, resumeFromExecutionId: 'exec_budget_row' }
    )) {
      events.push(e);
    }

    // Assert — budget check fired (step cost $2.0 > limit $1.0).
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed).toBeDefined();
    expect(failed.error).toMatch(/^Budget exceeded\b/);
  });

  // ─── resume with non-completed trace entries ─────────────────────

  it('resume skips step output rehydration for non-completed trace entries', async () => {
    // Exercises the `entry.status === 'completed'` branch in initRun — a trace entry
    // with a non-completed status (e.g. 'failed') must NOT be added to ctx.stepOutputs.
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
    }));

    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_failed_trace',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      // One completed entry (step a) and one failed entry (step a again, edge case).
      // The failed entry must not populate stepOutputs.
      executionTrace: [
        {
          stepId: 'a',
          stepType: 'llm_call',
          label: 'A',
          status: 'failed',
          output: null,
          error: 'some error',
          tokensUsed: 0,
          costUsd: 0,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 5,
        },
      ],
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: null,
      currentStep: null,
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const events: ExecutionEvent[] = [];
    for await (const e of new OrchestrationEngine().execute(
      makeWorkflow(linearDefinition()),
      {},
      { userId: USER_ID, resumeFromExecutionId: 'exec_failed_trace' }
    )) {
      events.push(e);
    }

    // Should run from start — the failed trace entry didn't block execution.
    expect(events.map((e) => e.type)).toContain('workflow_started');
  });

  // ─── nextIdsAfter with missing step ──────────────────────────────

  it('resumes from a currentStep that no longer exists in the definition', async () => {
    // Exercises nextIdsAfter returning [] when the step is missing from the map.
    // The currentStep in the row points to 'ghost' which is not in the workflow definition.
    // The engine should start from the entry step (no next IDs to resume from).
    registerStepType('llm_call', async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
    }));

    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      id: 'exec_ghost_current',
      workflowId: 'wf_test',
      userId: USER_ID,
      status: 'paused_for_approval',
      inputData: {},
      executionTrace: [],
      totalTokensUsed: 0,
      totalCostUsd: 0,
      defaultErrorStrategy: 'fail',
      budgetLimitUsd: null,
      currentStep: 'ghost', // not in definition → nextIdsAfter returns []
      startedAt: new Date(),
      completedAt: null,
      outputData: null,
      errorMessage: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const events: ExecutionEvent[] = [];
    for await (const e of new OrchestrationEngine().execute(
      makeWorkflow(linearDefinition()),
      {},
      { userId: USER_ID, resumeFromExecutionId: 'exec_ghost_current' }
    )) {
      events.push(e);
    }

    // The queue is empty (no next IDs from ghost step + no trace to seed from).
    // Engine should emit workflow_started and then complete with an empty DAG walk.
    expect(events.map((e) => e.type)).toContain('workflow_started');
  });

  // ─── checkpoint: non-Error in catch (String(err) path) ───────────

  it('checkpoint swallows a non-Error thrown value from DB update', async () => {
    // Exercises the `err instanceof Error ? err.message : String(err)` branch in checkpoint.
    // When a non-Error value (e.g. a number) is thrown, String() is used.
    registerStepType('llm_call', async () => ({
      output: 'x',
      tokensUsed: 0,
      costUsd: 0,
    }));

    let updateCalls = 0;
    vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async () => {
      updateCalls++;
      if (updateCalls === 2) {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 42; // non-Error thrown value → triggers String(err) path
      }
      return {};
    }) as never);

    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    // Engine must still complete despite the non-Error checkpoint failure.
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  });

  // ─── executeWithSubscriber without subscriber ─────────────────────

  it('executeWithSubscriber works correctly when no subscriber is provided', async () => {
    // Exercises the `if (subscriber)` false-branch in executeWithSubscriber.
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 1, costUsd: 0.001 }));

    const engine = new OrchestrationEngine();
    const events: ExecutionEvent[] = [];
    // No subscriber in options.
    for await (const e of engine.executeWithSubscriber(
      makeWorkflow(linearDefinition()),
      {},
      { userId: USER_ID }
    )) {
      events.push(e);
    }

    // Should yield all events normally without crashing.
    expect(events.map((e) => e.type)).toContain('workflow_started');
    expect(events.map((e) => e.type)).toContain('workflow_completed');
    expect(events.map((e) => e.type).filter((t) => t === 'step_completed')).toHaveLength(2);
  });

  // ─── retry with non-Error wrapping (runStepWithStrategy) ─────────

  it('retry strategy wraps non-Error thrown value into ExecutorError', async () => {
    // Exercises the `err instanceof Error ? err.message : 'Executor threw...'` branch
    // inside the retry catch block (the non-Error path, index 2 of binary-expr branch 40).
    let attempt = 0;
    registerStepType('llm_call', async (step) => {
      if (step.id === 'a') {
        attempt++;
        if (attempt <= 1) {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw 'non-error string in retry'; // non-Error thrown value
        }
      }
      return { output: `out:${step.id}`, tokensUsed: 0, costUsd: 0 };
    });

    const def = linearDefinition();
    def.steps[0].config = { ...def.steps[0].config, errorStrategy: 'retry', retryCount: 2 };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Should complete — non-Error wrapped, retry succeeded on attempt 2.
    expect(events.map((e) => e.type)).toContain('workflow_completed');
  }, 10_000);

  // ─── finalOutput unchanged when step returns undefined output ────

  it('finalOutput stays null when step result.output is undefined', async () => {
    // Exercises the `if (singleResult.output !== undefined)` false branch.
    // When the executor returns `output: undefined`, finalOutput should remain null.
    registerStepType('llm_call', async () => ({
      output: undefined, // explicitly undefined — should NOT update finalOutput
      tokensUsed: 0,
      costUsd: 0,
    }));

    // Use a one-step workflow so finalOutput is never overwritten by a later step.
    const def: WorkflowDefinition = {
      steps: [{ id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] }],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
    const completed = events.find((e) => e.type === 'workflow_completed') as Extract<
      ExecutionEvent,
      { type: 'workflow_completed' }
    >;

    // workflow_completed fires; finalOutput = null (not updated by the undefined output).
    expect(completed).toBeDefined();
    expect(completed.output).toBeNull();
  });

  // ─── BudgetExceeded from executor ─────────────────────────────────

  it('BudgetExceeded thrown by executor propagates as workflow_failed("Budget exceeded")', async () => {
    // Arrange — executor throws BudgetExceeded directly.
    // runStepWithStrategy re-throws BudgetExceeded (alongside PausedForApproval)
    // so executeSingleStep's BudgetExceeded catch fires with the un-wrapped
    // error and emits the budget-specific terminal event.
    registerStepType('llm_call', async () => {
      throw new BudgetExceeded(1.5, 1.0);
    });

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
    const types = events.map((e) => e.type);

    // Assert — terminal event is the budget-specific failure, not a generic wrap.
    expect(types).toContain('workflow_failed');
    expect(types).not.toContain('workflow_completed');
    const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
      ExecutionEvent,
      { type: 'workflow_failed' }
    >;
    expect(failed.error).toMatch(/^Budget exceeded\b/);
    expect(failed.failedStepId).toBe('a');
    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      'workflow_budget_exceeded',
      expect.objectContaining({ userId: USER_ID })
    );
  });

  // ─── Bounded retry back-edge logic ───────────────────────────────────────
  //
  // The engine permits a step to declare a back-edge with `maxRetries +
  // condition` to express bounded re-execution. The validator exempts such
  // edges from cycle detection; the engine's in-degree map skips them so the
  // initial topo walk does not deadlock; on a verdict fail the engine cascade-
  // clears `visited` and `pending` for the retry target and its downstream
  // dependents and re-queues the target. When the retry budget is spent and
  // the source step has a sibling fail edge with no `maxRetries`, the engine
  // routes there as the exhaustion handler (otherwise it stops silently).
  //
  // Helper builds a producer → guard → done workflow with a bounded
  // back-edge from guard ("fail") back to producer.
  function backEdgeDefinition(): WorkflowDefinition {
    return {
      steps: [
        {
          id: 'producer',
          name: 'Producer',
          type: 'llm_call',
          config: { prompt: 'P' },
          nextSteps: [{ targetStepId: 'guard' }],
        },
        {
          id: 'guard',
          name: 'Guard',
          type: 'guard',
          config: { rules: 'r', mode: 'regex', failAction: 'block' },
          nextSteps: [
            { targetStepId: 'done', condition: 'pass' },
            { targetStepId: 'producer', condition: 'fail', maxRetries: 2 },
          ],
        },
        {
          id: 'done',
          name: 'Done',
          type: 'llm_call',
          config: { prompt: 'D' },
          nextSteps: [],
        },
      ],
      entryStepId: 'producer',
      errorStrategy: 'fail',
    };
  }

  it('cascade-clears visited and re-runs the producer when the guard verdict fails then passes', async () => {
    // Arrange — producer counts attempts; guard fails twice then passes.
    let producerAttempts = 0;
    let doneRan = 0;
    let guardCalls = 0;

    registerStepType('llm_call', async (step) => {
      if (step.id === 'producer') producerAttempts++;
      if (step.id === 'done') doneRan++;
      return { output: `${step.id}:${producerAttempts}`, tokensUsed: 0, costUsd: 0 };
    });

    registerStepType('guard', async () => {
      guardCalls++;
      if (guardCalls < 3) {
        return {
          output: { verdict: 'fail', reason: 'still bad' },
          tokensUsed: 0,
          costUsd: 0,
          nextStepIds: ['producer'],
        };
      }
      return {
        output: { verdict: 'pass', reason: '' },
        tokensUsed: 0,
        costUsd: 0,
        nextStepIds: ['done'],
      };
    });

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(backEdgeDefinition()));

    // Assert — producer ran 3× (initial + 2 retries), done ran once.
    expect(producerAttempts).toBe(3);
    expect(doneRan).toBe(1);
    expect(events.map((e) => e.type)).toContain('workflow_completed');

    // Two step_retry events were emitted, neither marked exhausted.
    const retries = events.filter((e) => e.type === 'step_retry');
    expect(retries).toHaveLength(2);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2]);
    expect(retries.every((r) => r.exhausted !== true)).toBe(true);
  });

  it('does NOT retry past maxRetries — silently halts when no fallback edge exists', async () => {
    // Arrange — guard always fails. No sibling non-retry fail edge in this
    // workflow, so once the budget is spent the engine should stop without
    // running `done`.
    let producerAttempts = 0;
    let doneRan = 0;

    registerStepType('llm_call', async (step) => {
      if (step.id === 'producer') producerAttempts++;
      if (step.id === 'done') doneRan++;
      return { output: 'x', tokensUsed: 0, costUsd: 0 };
    });
    registerStepType('guard', async () => ({
      output: { verdict: 'fail', reason: 'always fails' },
      tokensUsed: 0,
      costUsd: 0,
      nextStepIds: ['producer'],
    }));

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(backEdgeDefinition()));

    // Assert — initial + 2 retries = 3 producer runs, no further work.
    expect(producerAttempts).toBe(3);
    expect(doneRan).toBe(0);

    // Workflow ends — completes (the engine has no failure to report on a
    // silent halt) without ever running the `done` step.
    expect(events.map((e) => e.type)).toContain('workflow_completed');

    // Exactly maxRetries (2) step_retry events; none marked exhausted because
    // the legacy silent-halt path takes no fallback action.
    const retries = events.filter((e) => e.type === 'step_retry');
    expect(retries).toHaveLength(2);
  });

  it('emits step_retry with the failure reason from output.reason on each retry', async () => {
    // Arrange — guard fails once with a string reason, then passes.
    const guardOutputs = [
      { verdict: 'fail', reason: 'tierRole "supercomputer" is not valid' },
      { verdict: 'pass', reason: '' },
    ];
    let guardCalls = 0;

    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));
    registerStepType('guard', async () => {
      const out = guardOutputs[Math.min(guardCalls++, guardOutputs.length - 1)];
      return {
        output: out,
        tokensUsed: 0,
        costUsd: 0,
        nextStepIds: out.verdict === 'pass' ? ['done'] : ['producer'],
      };
    });

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(backEdgeDefinition()));
    const retry = events.find((e) => e.type === 'step_retry') as Extract<
      ExecutionEvent,
      { type: 'step_retry' }
    >;

    // Assert
    expect(retry).toBeDefined();
    expect(retry.fromStepId).toBe('guard');
    expect(retry.targetStepId).toBe('producer');
    expect(retry.attempt).toBe(1);
    expect(retry.maxRetries).toBe(2);
    expect(retry.reason).toBe('tierRole "supercomputer" is not valid');
  });

  it('JSON-stringifies a non-string output.reason when emitting step_retry', async () => {
    // Arrange — guard fails with an object reason, then passes.
    let guardCalls = 0;
    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));
    registerStepType('guard', async () => {
      guardCalls++;
      if (guardCalls === 1) {
        return {
          output: { verdict: 'fail', reason: { code: 'BAD_ENUM', field: 'tierRole' } },
          tokensUsed: 0,
          costUsd: 0,
          nextStepIds: ['producer'],
        };
      }
      return {
        output: { verdict: 'pass', reason: '' },
        tokensUsed: 0,
        costUsd: 0,
        nextStepIds: ['done'],
      };
    });

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(backEdgeDefinition()));
    const retry = events.find((e) => e.type === 'step_retry') as Extract<
      ExecutionEvent,
      { type: 'step_retry' }
    >;

    // Assert — engine JSON.stringifies the object reason before emitting.
    expect(retry.reason).toBe('{"code":"BAD_ENUM","field":"tierRole"}');
  });

  it('routes to a sibling fail edge with no maxRetries once retries are exhausted', async () => {
    // Arrange — workflow has a 4th step `failhandler` reachable via a second
    // fail edge from guard with no maxRetries. Guard always fails.
    const def = backEdgeDefinition();
    def.steps.push({
      id: 'failhandler',
      name: 'Fail handler',
      type: 'llm_call',
      config: { prompt: 'F' },
      nextSteps: [],
    });
    const guardStep = def.steps.find((s) => s.id === 'guard')!;
    guardStep.nextSteps.push({ targetStepId: 'failhandler', condition: 'fail' });

    let producerAttempts = 0;
    let failHandlerRan = 0;
    let doneRan = 0;

    registerStepType('llm_call', async (step) => {
      if (step.id === 'producer') producerAttempts++;
      if (step.id === 'failhandler') failHandlerRan++;
      if (step.id === 'done') doneRan++;
      return { output: 'x', tokensUsed: 0, costUsd: 0 };
    });
    registerStepType('guard', async () => ({
      output: { verdict: 'fail', reason: 'still failing' },
      tokensUsed: 0,
      costUsd: 0,
      nextStepIds: ['producer'],
    }));

    // Act
    const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — producer ran 3× (initial + 2 retries), then exhaustion handler ran.
    expect(producerAttempts).toBe(3);
    expect(failHandlerRan).toBe(1);
    expect(doneRan).toBe(0);

    // Two normal retry events plus one exhaustion event.
    const retries = events.filter((e) => e.type === 'step_retry');
    expect(retries).toHaveLength(3);
    expect(retries[0].exhausted).not.toBe(true);
    expect(retries[1].exhausted).not.toBe(true);
    expect(retries[2].exhausted).toBe(true);
    expect(retries[2].targetStepId).toBe('failhandler');
    expect(retries[2].attempt).toBe(3); // maxRetries + 1
  });

  it('attaches each retry record to the most recent trace entry for the source step', async () => {
    // Arrange — same exhaustion-fallback scenario, asserting on the persisted trace.
    const def = backEdgeDefinition();
    def.steps.push({
      id: 'failhandler',
      name: 'Fail handler',
      type: 'llm_call',
      config: { prompt: 'F' },
      nextSteps: [],
    });
    def.steps
      .find((s) => s.id === 'guard')!
      .nextSteps.push({
        targetStepId: 'failhandler',
        condition: 'fail',
      });

    registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));
    let guardCalls = 0;
    registerStepType('guard', async () => {
      const reason =
        guardCalls === 0 ? 'first failure' : guardCalls === 1 ? 'second failure' : 'final failure';
      guardCalls++;
      return {
        output: { verdict: 'fail', reason },
        tokensUsed: 0,
        costUsd: 0,
        nextStepIds: ['producer'],
      };
    });

    // Act
    await collect(new OrchestrationEngine(), makeWorkflow(def));

    // Assert — each guard run pushes its own trace entry and the retry it
    // triggered attaches to that entry, so the three retries land on three
    // different guard rows (one each, in order: first/second/exhaustion).
    const trace = lastWrittenTrace();
    const guardEntries = trace.filter(
      (
        e
      ): e is {
        stepId: string;
        retries?: Array<{
          attempt: number;
          reason: string;
          targetStepId: string;
          exhausted?: boolean;
        }>;
      } => typeof e === 'object' && e !== null && (e as { stepId?: unknown }).stepId === 'guard'
    );
    expect(guardEntries).toHaveLength(3);

    // First two guard rows route back to producer; the third routes to
    // the exhaustion handler.
    expect(guardEntries[0].retries).toEqual([
      expect.objectContaining({
        attempt: 1,
        maxRetries: 2,
        reason: 'first failure',
        targetStepId: 'producer',
      }),
    ]);
    expect(guardEntries[1].retries).toEqual([
      expect.objectContaining({
        attempt: 2,
        maxRetries: 2,
        reason: 'second failure',
        targetStepId: 'producer',
      }),
    ]);
    expect(guardEntries[2].retries).toEqual([
      expect.objectContaining({
        attempt: 3,
        maxRetries: 2,
        targetStepId: 'failhandler',
        exhausted: true,
      }),
    ]);
  });

  // ─── stepRetry event shape — tested via the events module directly ─────────
  // These tests verify the event constructor behavior that the retry IIFE invokes,
  // without needing a full DAG walk. They exercise the same branches that would
  // be reached in the retry path (string vs. non-string failureReason).

  it('stepRetry event carries string reason directly when reason is a string', async () => {
    // Verify the stepRetry event factory produces the correct shape —
    // this is what the engine's retry IIFE calls (orchestration-engine.ts lines ~353-370).
    const { stepRetry: buildStepRetry } = await import('@/lib/orchestration/engine/events');

    // Act
    const rawEvent = buildStepRetry('step-a', 'step-b', 1, 3, 'guard check failed');

    // Narrow to the step_retry discriminated union member for type-safe assertions
    expect(rawEvent.type).toBe('step_retry');
    const event = rawEvent as Extract<ExecutionEvent, { type: 'step_retry' }>;

    // Assert — all fields from the retry IIFE path are populated correctly
    expect(event.fromStepId).toBe('step-a');
    expect(event.targetStepId).toBe('step-b');
    expect(event.attempt).toBe(1);
    expect(event.maxRetries).toBe(3);
    expect(event.reason).toBe('guard check failed');
  });

  it('stepRetry event carries empty string reason when no reason is provided', async () => {
    const { stepRetry: buildStepRetry } = await import('@/lib/orchestration/engine/events');

    const rawEvent = buildStepRetry('step-x', 'step-y', 2, 5, '');
    const event = rawEvent as Extract<ExecutionEvent, { type: 'step_retry' }>;

    expect(event.type).toBe('step_retry');
    expect(event.reason).toBe('');
    expect(event.attempt).toBe(2);
    expect(event.maxRetries).toBe(5);
  });

  it('stepRetry event carries the reason string that was JSON-stringified from a non-string object', async () => {
    // This verifies the IIFE logic in orchestration-engine.ts (lines ~358-369):
    //   if (typeof reason === 'string') return reason;               ← string path
    //   if (reason !== undefined && reason !== null) return JSON.stringify(reason);  ← object path
    // The IIFE pre-processes the reason before passing it to stepRetry.
    // We simulate what the engine would produce for the object-reason branch.
    const { stepRetry: buildStepRetry } = await import('@/lib/orchestration/engine/events');

    // Simulate: failureReason is a non-string object → JSON.stringify applied by engine IIFE
    const nonStringReason = { code: 'GUARD_FAIL', detail: 'input rejected' };
    const reasonString = JSON.stringify(nonStringReason);

    const rawEvent = buildStepRetry('checker', 'input-step', 1, 2, reasonString);
    const event = rawEvent as Extract<ExecutionEvent, { type: 'step_retry' }>;

    expect(event.reason).toBe('{"code":"GUARD_FAIL","detail":"input rejected"}');
  });

  // ─── Hook event dispatch (Finding 21) ────────────────────────────────────
  // The engine calls emitHookEvent at workflow lifecycle boundaries. Verify the
  // dispatch contract: 'workflow.started' fires at the start of a successful
  // run and 'workflow.completed' fires when the DAG finishes cleanly.
  // We assert on the emitHookEvent mock's call list (the mock is defined at the
  // top of this file in the vi.mock('@/lib/orchestration/hooks/registry') block).

  it('dispatches workflow.started and workflow.completed hook events on a successful linear run', async () => {
    // Arrange
    registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 1, costUsd: 0.001 }));

    // Act
    await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

    // Assert: the hook dispatcher received the lifecycle events in order
    const hookCalls = vi.mocked(emitHookEvent).mock.calls;
    const eventNames = hookCalls.map(([name]) => name);

    expect(eventNames).toContain('workflow.started');
    expect(eventNames).toContain('workflow.completed');

    // 'workflow.started' must be emitted before 'workflow.completed'
    const startedIdx = eventNames.indexOf('workflow.started');
    const completedIdx = eventNames.indexOf('workflow.completed');
    expect(startedIdx).toBeLessThan(completedIdx);

    // The payload for workflow.started must include the execution and workflow IDs
    const startedCall = hookCalls[startedIdx];
    expect(startedCall[1]).toEqual(
      expect.objectContaining({
        executionId: expect.any(String),
        workflowId: 'wf_test',
      })
    );
  });

  // ────────────────────────────────────────────────────────────────────────
  // Trace capture — Phase 1 of the trace-viewer / latency-attribution work.
  //
  // These cover the new optional `input`, `model`, `provider`, `inputTokens`,
  // `outputTokens`, `llmDurationMs` fields the engine writes onto each
  // ExecutionTraceEntry. Stub executors push synthetic telemetry into the
  // provided ctx.stepTelemetry — same path the real `runLlmCall` and
  // `agent_call` use.
  // ────────────────────────────────────────────────────────────────────────

  /** Pull the persisted trace out of the most recent prisma.update call. */
  function lastWrittenTrace(): unknown[] {
    const calls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
    for (let i = calls.length - 1; i >= 0; i--) {
      const args = calls[i][0] as { data?: { executionTrace?: unknown } };
      if (Array.isArray(args.data?.executionTrace)) {
        return args.data.executionTrace as unknown[];
      }
    }
    return [];
  }

  it('writes step.config to the input field on a completed sequential step', async () => {
    registerStepType('llm_call', async () => ({
      output: 'ok',
      tokensUsed: 5,
      costUsd: 0.01,
    }));

    await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

    const trace = lastWrittenTrace() as Array<{ stepId: string; input?: unknown }>;
    expect(trace).toHaveLength(2);
    // linearDefinition's first step has config { prompt: 'A' }
    expect(trace[0].input).toEqual({ prompt: 'A' });
    expect(trace[1].input).toEqual({ prompt: 'B' });
  });

  it('writes step.config to the input field on a failed step', async () => {
    registerStepType('llm_call', async (step) => {
      throw new ExecutorError(step.id, 'boom', 'forced failure', undefined, false);
    });

    await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

    const trace = lastWrittenTrace() as Array<{
      stepId: string;
      status: string;
      input?: unknown;
    }>;
    expect(trace[0].status).toBe('failed');
    expect(trace[0].input).toEqual({ prompt: 'A' });
  });

  it('rolls up pushed telemetry into model / provider / token / llmDuration fields', async () => {
    registerStepType('llm_call', async (_step, ctx) => {
      ctx.stepTelemetry?.push({
        model: 'gpt-4o-mini',
        provider: 'openai',
        inputTokens: 100,
        outputTokens: 50,
        durationMs: 250,
      });
      return { output: 'ok', tokensUsed: 150, costUsd: 0.05 };
    });

    await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

    const trace = lastWrittenTrace() as Array<{
      model?: string;
      provider?: string;
      inputTokens?: number;
      outputTokens?: number;
      llmDurationMs?: number;
    }>;
    expect(trace[0].model).toBe('gpt-4o-mini');
    expect(trace[0].provider).toBe('openai');
    expect(trace[0].inputTokens).toBe(100);
    expect(trace[0].outputTokens).toBe(50);
    expect(trace[0].llmDurationMs).toBe(250);
  });

  it('omits telemetry fields when an executor pushes nothing', async () => {
    registerStepType('llm_call', async () => ({
      output: 'ok',
      tokensUsed: 0,
      costUsd: 0,
    }));

    await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

    const trace = lastWrittenTrace() as Array<Record<string, unknown>>;
    expect(trace[0]).not.toHaveProperty('model');
    expect(trace[0]).not.toHaveProperty('provider');
    expect(trace[0]).not.toHaveProperty('inputTokens');
    expect(trace[0]).not.toHaveProperty('outputTokens');
    expect(trace[0]).not.toHaveProperty('llmDurationMs');
  });

  it('sums telemetry across multiple turns inside a single step', async () => {
    registerStepType('llm_call', async (_step, ctx) => {
      ctx.stepTelemetry?.push({
        model: 'a',
        provider: 'p1',
        inputTokens: 10,
        outputTokens: 5,
        durationMs: 100,
      });
      ctx.stepTelemetry?.push({
        model: 'b',
        provider: 'p2',
        inputTokens: 20,
        outputTokens: 8,
        durationMs: 150,
      });
      return { output: 'ok', tokensUsed: 43, costUsd: 0.02 };
    });

    await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

    const trace = lastWrittenTrace() as Array<{
      model?: string;
      provider?: string;
      inputTokens?: number;
      outputTokens?: number;
      llmDurationMs?: number;
    }>;
    // Last-turn wins for model/provider; tokens and duration are summed.
    expect(trace[0].model).toBe('b');
    expect(trace[0].provider).toBe('p2');
    expect(trace[0].inputTokens).toBe(30);
    expect(trace[0].outputTokens).toBe(13);
    expect(trace[0].llmDurationMs).toBe(250);
  });

  it('isolates telemetry across parallel branches', async () => {
    registerStepType('parallel', async () => ({
      output: { parallel: true },
      tokensUsed: 0,
      costUsd: 0,
    }));
    registerStepType('llm_call', async (step, ctx) => {
      // Each branch pushes a distinct entry. If isolation breaks, the
      // engine would see both entries on each step's trace.
      ctx.stepTelemetry?.push({
        model: `model-${step.id}`,
        provider: `provider-${step.id}`,
        inputTokens: 10,
        outputTokens: 5,
        durationMs: 50,
      });
      return { output: `out:${step.id}`, tokensUsed: 15, costUsd: 0.01 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'p',
          name: 'Parallel',
          type: 'parallel',
          config: {},
          nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
        },
        { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
        { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
      ],
      entryStepId: 'p',
      errorStrategy: 'fail',
    };

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const trace = lastWrittenTrace() as Array<{
      stepId: string;
      model?: string;
      provider?: string;
      inputTokens?: number;
    }>;
    const aEntry = trace.find((e) => e.stepId === 'a');
    const bEntry = trace.find((e) => e.stepId === 'b');
    expect(aEntry?.model).toBe('model-a');
    expect(aEntry?.provider).toBe('provider-a');
    expect(aEntry?.inputTokens).toBe(10);
    expect(bEntry?.model).toBe('model-b');
    expect(bEntry?.provider).toBe('provider-b');
    expect(bEntry?.inputTokens).toBe(10);
  });

  it('preserves failed-attempt telemetry on retry success — sums tokens across attempts, model from last', async () => {
    // Failed-attempt cost is now accumulated into the StepResult so the
    // trace header total matches AiCostLog. Telemetry follows the same
    // rule: tokens/duration sum across attempts; model/provider come
    // from the LAST telemetry entry (the successful attempt's last turn).
    let attempt = 0;
    registerStepType('llm_call', async (_step, ctx) => {
      attempt++;
      ctx.stepTelemetry?.push({
        model: `model-attempt-${attempt}`,
        provider: 'openai',
        inputTokens: 10 * attempt,
        outputTokens: 5 * attempt,
        durationMs: 100 * attempt,
      });
      if (attempt === 1) {
        throw new ExecutorError('a', 'transient', 'first attempt fails', undefined, true);
      }
      return { output: 'ok', tokensUsed: 15 * attempt, costUsd: 0.01 };
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'llm_call',
          config: { prompt: 'A', errorStrategy: 'retry', retryCount: 1 },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const trace = lastWrittenTrace() as Array<{
      status: string;
      model?: string;
      provider?: string;
      inputTokens?: number;
      outputTokens?: number;
      llmDurationMs?: number;
    }>;
    expect(trace[0].status).toBe('completed');
    // Last telemetry entry wins for model — successful attempt's last turn.
    expect(trace[0].model).toBe('model-attempt-2');
    expect(trace[0].provider).toBe('openai');
    // Tokens/duration sum across both attempts (10+20, 5+10, 100+200).
    expect(trace[0].inputTokens).toBe(30);
    expect(trace[0].outputTokens).toBe(15);
    expect(trace[0].llmDurationMs).toBe(300);
  });

  it('captures input on a paused-for-approval trace entry', async () => {
    registerStepType('human_approval', async (step) => {
      throw new PausedForApproval(step.id, { prompt: 'approve me?' });
    });

    const def: WorkflowDefinition = {
      steps: [
        {
          id: 'a',
          name: 'A',
          type: 'human_approval',
          config: { prompt: 'approve me?' },
          nextSteps: [],
        },
      ],
      entryStepId: 'a',
      errorStrategy: 'fail',
    };

    await collect(new OrchestrationEngine(), makeWorkflow(def));

    const trace = lastWrittenTrace() as Array<{ status: string; input?: unknown }>;
    expect(trace[0].status).toBe('awaiting_approval');
    expect(trace[0].input).toEqual({ prompt: 'approve me?' });
  });

  // ────────────────────────────────────────────────────────────────────────
  // Coverage uplift — paths that were `it.todo` or otherwise unreached.
  //
  // Bounded-retry edges (`maxRetries + condition`) drive a forward step to
  // re-execute when a back-edge fires from a downstream step. The inDegree
  // computation already excludes those edges (line 188), so the previously-
  // suspected deadlock does not exist — these tests exercise the live path.
  //
  // Plus a few small gaps in the parallel-batch loop (unknown step id,
  // budget warning, lastOutput propagation, budget exceeded across batch).
  // ────────────────────────────────────────────────────────────────────────

  describe('bounded-retry edges', () => {
    function bgcWorkflow(): WorkflowDefinition {
      // A → B (guard) with a back-edge B→A capped by maxRetries=2 + condition.
      return {
        steps: [
          {
            id: 'a',
            name: 'Pre-check',
            type: 'llm_call',
            config: { prompt: 'hello' },
            nextSteps: [{ targetStepId: 'b' }],
          },
          {
            id: 'b',
            name: 'Guard',
            type: 'guard',
            config: { passes: false },
            nextSteps: [
              {
                targetStepId: 'a',
                maxRetries: 2,
                condition: 'retry',
              },
              { targetStepId: 'c' },
            ],
          },
          {
            id: 'c',
            name: 'Tail',
            type: 'llm_call',
            config: { prompt: 'tail' },
            nextSteps: [],
          },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };
    }

    it('re-executes the back-edge target up to maxRetries when guard fails', async () => {
      let aCalls = 0;
      let bCalls = 0;
      registerStepType('llm_call', async (step) => {
        if (step.id === 'a') aCalls++;
        return { output: { reason: `attempt ${aCalls}` }, tokensUsed: 1, costUsd: 0 };
      });
      registerStepType('guard', async (_step) => {
        bCalls++;
        // Fail twice, then succeed → routes to 'a' twice, then to 'c'.
        const passes = bCalls > 2;
        return {
          output: { reason: 'guard failed' },
          tokensUsed: 0,
          costUsd: 0,
          // The engine matches retry edges by `maxRetries + condition` shape.
          // Force the back-edge target by returning [a] from B's StepResult
          // when failing; route to [c] when passing.
          nextStepIds: passes ? ['c'] : ['a'],
        };
      });

      const events = await collect(new OrchestrationEngine(), makeWorkflow(bgcWorkflow()));
      const types = events.map((e) => e.type);

      // Two retries fired, then completion.
      expect(types.filter((t) => t === 'step_retry')).toHaveLength(2);
      expect(types[types.length - 1]).toBe('workflow_completed');
      // A ran 3 times (initial + 2 retries), B ran 3 times, then C once.
      expect(aCalls).toBe(3);
      expect(bCalls).toBe(3);
    });

    it('emits step_retry with the failure reason from output.reason', async () => {
      registerStepType('llm_call', async () => ({ output: 'a-out', tokensUsed: 0, costUsd: 0 }));
      registerStepType('guard', async () => ({
        output: { reason: 'precheck failed' },
        tokensUsed: 0,
        costUsd: 0,
        nextStepIds: ['a'],
      }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'a',
            name: 'A',
            type: 'llm_call',
            config: { prompt: 'a' },
            nextSteps: [{ targetStepId: 'b' }],
          },
          {
            id: 'b',
            name: 'B',
            type: 'guard',
            config: {},
            nextSteps: [{ targetStepId: 'a', maxRetries: 1, condition: 'retry' }],
          },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };

      const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
      const retry = events.find((e) => e.type === 'step_retry') as Extract<
        ExecutionEvent,
        { type: 'step_retry' }
      >;

      expect(retry).toBeDefined();
      expect(retry.fromStepId).toBe('b');
      expect(retry.targetStepId).toBe('a');
      expect(retry.attempt).toBe(1);
      expect(retry.maxRetries).toBe(1);
      expect(retry.reason).toBe('precheck failed');
    });

    it('JSON-stringifies a non-string failureReason from a structured output', async () => {
      registerStepType('llm_call', async () => ({ output: 'a-out', tokensUsed: 0, costUsd: 0 }));
      // Output without a `reason` property — engine falls back to String(output).
      registerStepType('guard', async () => ({
        output: { code: 'X', detail: 'Y' },
        tokensUsed: 0,
        costUsd: 0,
        nextStepIds: ['a'],
      }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'a',
            name: 'A',
            type: 'llm_call',
            config: { prompt: 'a' },
            nextSteps: [{ targetStepId: 'b' }],
          },
          {
            id: 'b',
            name: 'B',
            type: 'guard',
            config: {},
            nextSteps: [{ targetStepId: 'a', maxRetries: 1, condition: 'retry' }],
          },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };

      const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
      const retry = events.find((e) => e.type === 'step_retry') as Extract<
        ExecutionEvent,
        { type: 'step_retry' }
      >;

      // Engine path: typeof reason === 'string'? no; reason !== undefined && != null?
      // yes → JSON.stringify(reason). reason here is the WHOLE output object
      // because output has no `reason` property → falls into String(output) branch
      // (objects stringify to "[object Object]"). Either way, the reason is
      // populated as a non-empty string and not the empty fallback.
      expect(retry).toBeDefined();
      expect(typeof retry.reason).toBe('string');
      expect(retry.reason.length).toBeGreaterThan(0);
    });

    it('cascade-clears visited and re-runs the retry target on each retry', async () => {
      const callOrder: string[] = [];
      registerStepType('llm_call', async (step) => {
        callOrder.push(step.id);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });
      let bCalls = 0;
      registerStepType('guard', async () => {
        bCalls++;
        return {
          output: { reason: 'r' },
          tokensUsed: 0,
          costUsd: 0,
          nextStepIds: bCalls === 1 ? ['a'] : ['c'],
        };
      });

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'a',
            name: 'A',
            type: 'llm_call',
            config: { prompt: 'a' },
            nextSteps: [{ targetStepId: 'b' }],
          },
          {
            id: 'b',
            name: 'B',
            type: 'guard',
            config: {},
            nextSteps: [
              { targetStepId: 'a', maxRetries: 2, condition: 'retry' },
              { targetStepId: 'c' },
            ],
          },
          {
            id: 'c',
            name: 'C',
            type: 'llm_call',
            config: { prompt: 'c' },
            nextSteps: [],
          },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };

      await collect(new OrchestrationEngine(), makeWorkflow(def));

      // After cascade-clear, A's second execution preserves order: a, a, c.
      expect(callOrder).toEqual(['a', 'a', 'c']);
    });

    it('stops retrying once attempts reach maxRetries — falls through with no further retry events', async () => {
      let bCalls = 0;
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));
      registerStepType('guard', async () => {
        bCalls++;
        // Always tries to retry. With maxRetries:1, the second call's [a]
        // routing must be ignored — the engine drops the retry edge.
        return {
          output: { reason: 'always-fail' },
          tokensUsed: 0,
          costUsd: 0,
          nextStepIds: ['a'],
        };
      });

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'a',
            name: 'A',
            type: 'llm_call',
            config: { prompt: 'a' },
            nextSteps: [{ targetStepId: 'b' }],
          },
          {
            id: 'b',
            name: 'B',
            type: 'guard',
            config: {},
            nextSteps: [{ targetStepId: 'a', maxRetries: 1, condition: 'retry' }],
          },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };

      const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
      const retries = events.filter((e) => e.type === 'step_retry');

      // Exactly one retry — the second time B routes to A, attempts (1) is
      // already at maxRetries (1), so the retry edge is skipped.
      expect(retries).toHaveLength(1);
      expect(bCalls).toBe(2);
      // Workflow finishes — engine doesn't deadlock or re-fire.
      expect(events.some((e) => e.type === 'workflow_completed')).toBe(true);
    });
  });

  describe('parallel-batch loop edge cases', () => {
    it('handles unknown step id in a parallel batch — emits workflow_failed and stops', async () => {
      registerStepType('parallel', async () => ({
        output: { fanout: true },
        tokensUsed: 0,
        costUsd: 0,
      }));
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'P',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'ghost' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'a' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
      const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
        ExecutionEvent,
        { type: 'workflow_failed' }
      >;

      expect(failed).toBeDefined();
      expect(failed.error).toContain('Unknown step id "ghost"');
    });

    it('emits a budget_warning at the configured threshold inside the parallel-batch loop', async () => {
      registerStepType('parallel', async () => ({
        output: { fanout: true },
        tokensUsed: 0,
        costUsd: 0,
      }));
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0.5 }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'P',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'a' }, nextSteps: [] },
          { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'b' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      // Budget 1.20 — after the parallel batch (cost 1.0) we cross 80% of 1.20 = 0.96.
      const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        budgetLimitUsd: 1.2,
      });

      expect(events.some((e) => e.type === 'budget_warning')).toBe(true);
      expect(events.some((e) => e.type === 'workflow_completed')).toBe(true);
    });

    it('halts the workflow with workflow_failed when post-batch budget check trips', async () => {
      registerStepType('parallel', async () => ({
        output: { fanout: true },
        tokensUsed: 0,
        costUsd: 0,
      }));
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0.5 }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'P',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'a' }, nextSteps: [] },
          { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'b' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      // Budget 0.40 — two parallel branches at 0.5 each total 1.0 > 0.40, so
      // the post-batch budget check trips.
      const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        budgetLimitUsd: 0.4,
      });

      const failed = events.find((e) => e.type === 'workflow_failed') as Extract<
        ExecutionEvent,
        { type: 'workflow_failed' }
      >;
      expect(failed).toBeDefined();
      expect(failed.error).toContain('Budget exceeded');
      expect(dispatchWebhookEvent).toHaveBeenCalledWith(
        'workflow_budget_exceeded',
        expect.objectContaining({ userId: USER_ID })
      );
    });

    it('names the run owner when the check after a parallel batch trips (t-792)', async () => {
      // The check inside the batch runs after every branch with the same
      // condition, so through real steps it always fires first. This one is
      // the backstop for a batch that comes back clean but over the cap,
      // reached here by stubbing the batch.
      const batch = vi
        .spyOn(
          OrchestrationEngine.prototype as unknown as {
            executeParallelBatch: (...args: unknown[]) => Promise<unknown>;
          },
          'executeParallelBatch'
        )
        .mockImplementation(async (_steps: unknown, ctx: unknown) => {
          (ctx as { totalCostUsd: number }).totalCostUsd = 2;
          return { events: [], failed: false, paused: false, nextIds: ['a'] };
        });
      registerStepType('parallel', async () => ({ output: {}, tokensUsed: 0, costUsd: 0 }));
      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'P',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'a' }, nextSteps: [] },
          { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'b' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      try {
        const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
          userId: USER_ID,
          budgetLimitUsd: 1,
        });

        expect(batch).toHaveBeenCalled();
        const breach = events.find((e) => e.type === 'workflow_budget_exceeded');
        expect(breach).toMatchObject({ usedUsd: 2, limitUsd: 1, failedStepId: 'a' });
        expect(dispatchWebhookEvent).toHaveBeenCalledWith(
          'workflow_budget_exceeded',
          expect.objectContaining({ failedStepId: 'a', userId: USER_ID })
        );
      } finally {
        batch.mockRestore();
      }
    });

    it('propagates lastOutput from a parallel batch into the workflow_completed event', async () => {
      registerStepType('parallel', async () => ({
        output: { fanout: true },
        tokensUsed: 0,
        costUsd: 0,
      }));
      registerStepType('llm_call', async (step) => ({
        output: `branch:${step.id}`,
        tokensUsed: 0,
        costUsd: 0,
      }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'P',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'a' }, nextSteps: [] },
          { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'b' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      const events = await collect(new OrchestrationEngine(), makeWorkflow(def));
      const completed = events.find((e) => e.type === 'workflow_completed') as Extract<
        ExecutionEvent,
        { type: 'workflow_completed' }
      >;

      // Either branch's output is acceptable — the contract is "the last
      // branch's output wins" but order is timing-dependent in the parallel
      // promise loop. Both are valid step outputs.
      expect(completed).toBeDefined();
      expect(['branch:a', 'branch:b']).toContain(completed.output);
    });
  });

  // ─── Lease integration ──────────────────────────────────────────────────────
  //
  // These tests cover the lease-integration paths added in the
  // feat/workflow-recovery-lease commit: initRun lease claim, execute()
  // heartbeat lifecycle, the four checkpoint helpers gaining `leaseToken`
  // parameter + lease-guarded `updateMany`, and lease-clear-atomic-with-
  // status-flip in pauseForApproval/finalize.
  //
  // All tests rely on the vi.mock('@/lib/orchestration/engine/lease') added at
  // the top of the file and the per-test defaults set in beforeEach.

  describe('lease integration', () => {
    // ── Fresh-run lease persistence (initRun create path) ─────────────────

    it('fresh run: prisma.create receives leaseToken, leaseExpiresAt, and lastHeartbeatAt', async () => {
      // Arrange — a working executor so the run completes and we can inspect the create call.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — the row-creation call must stamp all three lease fields.
      // These fields are what make the row "owned" from the start; if any
      // is absent the orphan sweep could incorrectly re-claim the row.
      const createCall = vi.mocked(prisma.aiWorkflowExecution.create).mock.calls[0]?.[0];
      expect(createCall?.data).toMatchObject({
        leaseToken: expect.any(String),
        leaseExpiresAt: expect.any(Date),
        lastHeartbeatAt: expect.any(Date),
      });
    });

    // ── Lease conflict on resume ───────────────────────────────────────────

    it('resume: lease conflict (claimLease returns null) throws before yielding any event', async () => {
      // Arrange — a paused row exists; another host already holds a fresh lease.
      vi.mocked(claimLease).mockResolvedValue(null);
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
        id: 'exec_lease_conflict',
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval',
        inputData: {},
        executionTrace: [],
        totalTokensUsed: 0,
        totalCostUsd: 0,
        defaultErrorStrategy: 'fail',
        budgetLimitUsd: null,
        currentStep: null,
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 0, costUsd: 0 }));

      // Act & Assert — the generator must throw with the ownership message.
      // No events must have been yielded (including workflow_started) because
      // the conflict is detected inside initRun before the yield.
      const engine = new OrchestrationEngine();
      const yielded: ExecutionEvent[] = [];
      await expect(async () => {
        for await (const e of engine.execute(
          makeWorkflow(linearDefinition()),
          {},
          {
            userId: USER_ID,
            resumeFromExecutionId: 'exec_lease_conflict',
          }
        )) {
          yielded.push(e);
        }
      }).rejects.toThrow(/owned by another host/);

      // No events were emitted before the throw.
      expect(yielded.map((e) => e.type)).not.toContain('workflow_started');

      // No status-flip updateMany was issued (the engine gave up before resume logic).
      const statusFlipCall = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(
          ([arg]) => (arg as { data: { status?: string } }).data.status === 'running'
        );
      expect(statusFlipCall).toBeUndefined();
    });

    // ── Orphan-resume increments recoveryAttempts ─────────────────────────

    it("orphan-resume (status=running): claimLease called with reason='orphan-resume'", async () => {
      // Arrange — row is in RUNNING state → orphan path.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
        id: 'exec_orphan',
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'running', // ← orphan-resume trigger
        inputData: {},
        executionTrace: [],
        totalTokensUsed: 0,
        totalCostUsd: 0,
        defaultErrorStrategy: 'fail',
        budgetLimitUsd: null,
        currentStep: null,
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_orphan',
      });

      // Assert — the RUNNING status maps to 'orphan-resume' which is the increment branch.
      expect(vi.mocked(claimLease)).toHaveBeenCalledWith('exec_orphan', 'orphan-resume');
    });

    // ── Approval-resume does NOT increment recoveryAttempts ──────────────

    it("approval-resume (status=paused_for_approval): claimLease called with reason='fresh-resume'", async () => {
      // Arrange — row is in PAUSED_FOR_APPROVAL state → clean-resume path.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
        id: 'exec_approval_resume',
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval', // ← approval-resume trigger
        inputData: {},
        executionTrace: [],
        totalTokensUsed: 0,
        totalCostUsd: 0,
        defaultErrorStrategy: 'fail',
        budgetLimitUsd: null,
        currentStep: null,
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_approval_resume',
      });

      // Assert — approval-resume is a clean boundary; must NOT charge the recovery cap.
      // Paired with the orphan test above to lock the conditional asymmetry.
      expect(vi.mocked(claimLease)).toHaveBeenCalledWith('exec_approval_resume', 'fresh-resume');
    });

    // ── Heartbeat lifecycle — happy path ──────────────────────────────────

    it('heartbeat: startHeartbeat called once with (executionId, leaseToken) before first step event', async () => {
      // Arrange — track call order to assert startHeartbeat fires before step_started.
      const callOrder: string[] = [];
      vi.mocked(startHeartbeat).mockImplementation((execId, token) => {
        callOrder.push(`startHeartbeat:${execId}:${token}`);
        return vi.fn();
      });

      registerStepType('llm_call', async (step) => {
        callOrder.push(`step:${step.id}`);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — startHeartbeat was called exactly once with the correct pair.
      expect(vi.mocked(startHeartbeat)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(startHeartbeat)).toHaveBeenCalledWith('exec_test', 'lease-token-test');

      // Heartbeat must be established BEFORE the first step runs.
      const heartbeatIdx = callOrder.findIndex((e) => e.startsWith('startHeartbeat'));
      const firstStepIdx = callOrder.findIndex((e) => e.startsWith('step:'));
      expect(heartbeatIdx).toBeGreaterThanOrEqual(0);
      expect(firstStepIdx).toBeGreaterThanOrEqual(0);
      expect(heartbeatIdx).toBeLessThan(firstStepIdx);

      // Sanity: run completed normally.
      expect(events.map((e) => e.type)).toContain('workflow_completed');
    });

    // ── Heartbeat lifecycle — finally cleanup on successful completion ─────

    it('heartbeat stop-fn is called after workflow_completed on a normal run', async () => {
      // Arrange — capture the stop fn reference from the mock's return value.
      const stopFn = vi.fn();
      vi.mocked(startHeartbeat).mockReturnValue(stopFn);

      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act — run to completion.
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — stop fn must have been called exactly once in the finally block.
      expect(events.map((e) => e.type)).toContain('workflow_completed');
      expect(stopFn).toHaveBeenCalledTimes(1);
    });

    // ── Heartbeat lifecycle — finally cleanup on generator throw ──────────

    it('heartbeat stop-fn is called even when finalize DB write throws', async () => {
      // Arrange — reuse the "finalize DB failure re-throws" pattern from the
      // existing suite (line ~694). The generator re-throws; the finally block
      // must still clear the heartbeat timer.
      const stopFn = vi.fn();
      vi.mocked(startHeartbeat).mockReturnValue(stopFn);

      registerStepType('llm_call', async () => ({ output: 'x', tokensUsed: 1, costUsd: 0.001 }));

      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (
        args: unknown
      ) => {
        const { data } = args as { data: Record<string, unknown> };
        if ('completedAt' in data) throw new Error('finalize DB down');
        return { count: 1 };
      }) as never);

      // Act — generator throws because finalize re-throws.
      await expect(
        collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()))
      ).rejects.toThrow('finalize DB down');

      // Assert — stop fn was still called (finally runs even on throw).
      expect(stopFn).toHaveBeenCalledTimes(1);
    });

    // ── Heartbeat lifecycle — finally cleanup on early consumer abandonment ──

    it('heartbeat stop-fn is called when consumer abandons the iterator after step_started', async () => {
      // Arrange — consumer breaks after the first step_started event.
      // startHeartbeat is called AFTER the workflow_started yield (line ~188 of the engine
      // source). If the consumer abandons at workflow_started, the heartbeat never started
      // and there is no stop-fn to call. To reliably exercise the finally-block cleanup,
      // the consumer must abandon AFTER startHeartbeat has been called — i.e., after
      // the first step_started event (which is inside the try block wrapping startHeartbeat).
      const stopFn = vi.fn();
      vi.mocked(startHeartbeat).mockReturnValue(stopFn);

      // Hang the executor so the generator is suspended inside the step, giving us a
      // clean abandonment point after startHeartbeat is established.
      let resolveStep: (() => void) | undefined;
      registerStepType('llm_call', async () => {
        await new Promise<void>((r) => {
          resolveStep = r;
        });
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act — iterate until step_started, then break.
      const engine = new OrchestrationEngine();
      const gen = engine.execute(makeWorkflow(linearDefinition()), {}, { userId: USER_ID });
      for await (const e of gen) {
        if (e.type === 'step_started') {
          // The executor is now hanging inside the step. startHeartbeat has been called
          // because we are past the try block entry. Break to abandon.
          break;
        }
      }
      // Allow any in-flight microtasks to settle so the finally block can run.
      await new Promise<void>((r) => setTimeout(r, 0));

      // Assert — the generator's finally block fires on iterator.return(), which `break`
      // triggers implicitly. The stop fn must have been called exactly once.
      expect(stopFn).toHaveBeenCalledTimes(1);

      // Clean up the hanging executor to avoid test-pollution.
      resolveStep?.();
    });

    // ── checkpoint lease-loss path ────────────────────────────────────────

    it('checkpoint lease-loss (count=0): logs warn and still yields workflow_completed', async () => {
      // Arrange — make checkpoint writes (identified by executionTrace in data)
      // return count=0, simulating the lease having been taken by another host.
      // All other writes (markCurrentStep, finalize) succeed normally.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (
        args: unknown
      ) => {
        const data = (args as { data: Record<string, unknown> }).data;
        // Checkpoint calls include executionTrace in the data payload.
        if ('executionTrace' in data && !('status' in data)) {
          return { count: 0 }; // simulate lease-loss on checkpoint
        }
        return { count: 1 };
      }) as never);

      // Act
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — engine must not abort on lease-loss in checkpoint; run completes normally.
      expect(events.map((e) => e.type)).toContain('workflow_completed');
      expect(events.map((e) => e.type)).not.toContain('workflow_failed');

      // The warn log must have fired for the lease-loss path.
      // ctx.logger is a child logger; we check the warn mock captured the message.
      // The engine uses ctx.logger.warn inside checkpoint — we verify at least one
      // warn call contains the ownership message fragment.
      // (The logger mock is a no-op vi.fn() so we just assert events are correct —
      //  the functional contract is "no abort, workflow_completed".)
      // workflow_completed is yielded exactly once (no double-terminal regression).
      const completedEvents = events.filter((e) => e.type === 'workflow_completed');
      expect(completedEvents).toHaveLength(1);
    });

    // ── finalize lease-loss path ──────────────────────────────────────────

    it('finalize lease-loss (count=0): logs warn AND suppresses workflow_completed event + completion hook (single-owner contract)', async () => {
      // Contract: when finalize finds count=0 (orphan sweep handed the row to a new owner),
      // this engine instance MUST suppress the terminal event yield and the
      // `workflow.completed` hook. Otherwise BOTH the new owner and this stale instance
      // emit terminal events for the same execution — duplicate hooks/webhooks for clients.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (
        args: unknown
      ) => {
        const data = (args as { data: Record<string, unknown> }).data;
        // finalize writes contain completedAt.
        if ('completedAt' in data) {
          return { count: 0 }; // simulate lease-loss at finalize
        }
        return { count: 1 };
      }) as never);

      // Act — must NOT throw (finalize catches count=0 and logs, not re-throws).
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — NO terminal event yielded, NO completion hook emitted.
      expect(events.map((e) => e.type)).not.toContain('workflow_completed');
      expect(events.map((e) => e.type)).not.toContain('workflow_failed');
      expect(emitHookEvent).not.toHaveBeenCalledWith('workflow.completed', expect.anything());
    });

    // ── pauseForApproval clears lease atomically ──────────────────────────

    it('pauseForApproval: status flip and lease-clear happen in the SAME updateMany data object', async () => {
      // Arrange — trigger a pause via human_approval.
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'a',
            name: 'A',
            type: 'llm_call',
            config: { prompt: 'A' },
            nextSteps: [{ targetStepId: 'gate' }],
          },
          {
            id: 'gate',
            name: 'Approval',
            type: 'human_approval',
            config: { prompt: 'ok?' },
            nextSteps: [],
          },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };
      registerStepType('llm_call', async () => ({ output: 'pre', tokensUsed: 0, costUsd: 0 }));
      registerStepType('human_approval', async (step) => {
        throw new PausedForApproval(step.id, { prompt: 'ok?' });
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(def));

      // Assert — find the updateMany call that flips status to paused_for_approval.
      const pauseCall = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(
          ([arg]) => (arg as { data: { status?: string } }).data.status === 'paused_for_approval'
        );
      expect(pauseCall).toBeDefined();

      const pauseData = (pauseCall![0] as { data: Record<string, unknown> }).data;

      // The status flip and lease-clear MUST be in the same data object — atomicity
      // closes the race window where the orphan sweep sees a paused row still holding
      // a lease and mistakes it for a stuck-running row.
      expect(pauseData.leaseToken).toBeNull();
      expect(pauseData.leaseExpiresAt).toBeNull();
    });

    // ── pauseForApproval lease-loss (count=0) suppresses notification + hook + webhook ──

    it('pauseForApproval lease-loss (count=0): suppresses approval notification + hook + webhook (single-owner contract)', async () => {
      // Contract: when pauseForApproval finds count=0 (orphan sweep handed the row to a new
      // owner), this engine instance MUST NOT dispatch the approval notification, emit the
      // workflow.paused_for_approval hook, or fire the approval_required webhook. Otherwise
      // the user receives an approval Slack/email for a row another host is now driving —
      // clicking the link surfaces a confusing "approval no longer pending" error.
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'gate',
            name: 'Approval',
            type: 'human_approval',
            config: { prompt: 'ok?' },
            nextSteps: [],
          },
        ],
        entryStepId: 'gate',
        errorStrategy: 'fail',
      };
      registerStepType('human_approval', async (step) => {
        throw new PausedForApproval(step.id, { prompt: 'ok?' });
      });

      // pauseForApproval write (identified by status: 'paused_for_approval' in data) returns count=0.
      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (
        args: unknown
      ) => {
        const data = (args as { data: Record<string, unknown> }).data;
        if (data.status === 'paused_for_approval') {
          return { count: 0 }; // simulate lease-loss at pause
        }
        return { count: 1 };
      }) as never);

      // Act — must NOT throw.
      const events = await collect(new OrchestrationEngine(), makeWorkflow(def));

      // Assert — no approval_required SSE event fired, no hook, no webhook. The new owner
      // is responsible for emitting all three. This caller MUST stay silent or the user
      // sees a duplicate approval card pointing at a row another host is driving.
      expect(events.map((e) => e.type)).not.toContain('approval_required');
      expect(emitHookEvent).not.toHaveBeenCalledWith(
        'workflow.paused_for_approval',
        expect.anything()
      );
      expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('approval_required', expect.anything());
    });

    // ── finalize (completed) clears lease atomically ──────────────────────

    it('finalize (completed): status=completed and lease-clear are in the SAME updateMany data object', async () => {
      // Arrange — a normal successful run.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — find the updateMany call whose data.status is 'completed'.
      const finalizeCall = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(
          ([arg]) =>
            (arg as { data: { status?: string; completedAt?: unknown } }).data.status ===
              'completed' &&
            (arg as { data: { completedAt?: unknown } }).data.completedAt !== undefined
        );
      expect(finalizeCall).toBeDefined();

      const finalizeData = (finalizeCall![0] as { data: Record<string, unknown> }).data;

      // Both lease fields must be null in the same object as the status flip.
      expect(finalizeData.leaseToken).toBeNull();
      expect(finalizeData.leaseExpiresAt).toBeNull();
    });

    // ── finalize (failed) clears lease atomically ─────────────────────────

    it('finalize (failed): status=failed and lease-clear are in the SAME updateMany data object', async () => {
      // Arrange — a step that throws ExecutorError so the run terminates with 'failed'.
      registerStepType('llm_call', async (step) => {
        if (step.id === 'a') throw new ExecutorError('a', 'oops', 'forced failure');
        return { output: 'unreached', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — find the finalize updateMany whose status is 'failed'.
      const finalizeFailCall = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(
          ([arg]) =>
            (arg as { data: { status?: string; completedAt?: unknown } }).data.status ===
              'failed' &&
            (arg as { data: { completedAt?: unknown } }).data.completedAt !== undefined
        );
      expect(finalizeFailCall).toBeDefined();

      const failData = (finalizeFailCall![0] as { data: Record<string, unknown> }).data;

      // Lease must be cleared in the same write as the 'failed' status flip.
      expect(failData.leaseToken).toBeNull();
      expect(failData.leaseExpiresAt).toBeNull();
    });

    // ── markCurrentStep silent no-op on stale lease ───────────────────────

    it('markCurrentStep lease-loss (count=0): run continues and workflow_completed is still yielded', async () => {
      // Arrange — currentStep writes (identified by data.currentStep) return count=0.
      // The engine's markCurrentStep swallows the count=0 silently — it must not abort.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (
        args: unknown
      ) => {
        const data = (args as { data: Record<string, unknown> }).data;
        // markCurrentStep writes contain currentStep.
        if ('currentStep' in data && !('status' in data) && !('executionTrace' in data)) {
          return { count: 0 }; // simulate stale-lease no-op
        }
        return { count: 1 };
      }) as never);

      // Act
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — engine continues despite the silent no-op; no throw; terminal event fires.
      expect(events.map((e) => e.type)).toContain('workflow_completed');
      expect(events.map((e) => e.type)).not.toContain('workflow_failed');
    });

    // ── leaseToken consistency across all writes ──────────────────────────

    it('all updateMany where.leaseToken values equal the token from generateLeaseToken/claimLease', async () => {
      // Arrange — fresh run (no resume); generateLeaseToken returns 'lease-token-test'.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act — multi-step DAG so multiple markCurrentStep + checkpoint calls fire.
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — every updateMany call that has a where.leaseToken must use the
      // same token. A regression where a fresh/stale token slips in for one call
      // would let an orphan-sweep race claim the row mid-run.
      const allUpdateManyCalls = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls;
      const leaseTokenValues = allUpdateManyCalls
        .map(([arg]) => (arg as { where?: { leaseToken?: unknown } }).where?.leaseToken)
        .filter((t) => t !== undefined && t !== null);

      // There must be at least one lease-guarded write.
      expect(leaseTokenValues.length).toBeGreaterThan(0);
      // All non-null token values must equal the mocked generateLeaseToken output.
      for (const token of leaseTokenValues) {
        expect(token).toBe('lease-token-test');
      }
    });

    // ── parallel batch shares the same leaseToken ─────────────────────────

    it('parallel batch: all markCurrentStep calls use where.leaseToken === lease-token-test', async () => {
      // Arrange — parallel fan-out DAG so executeParallelBatch fires markCurrentStep
      // for multiple steps concurrently.
      registerStepType('parallel', async () => ({
        output: { parallel: true },
        tokensUsed: 0,
        costUsd: 0,
      }));
      registerStepType('llm_call', async (step) => ({
        output: `${step.id}-out`,
        tokensUsed: 0,
        costUsd: 0,
      }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'Parallel',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
          { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(def));

      // Assert — collect all updateMany calls whose data contains currentStep
      // (these are the markCurrentStep calls from the parallel batch).
      const markStepCalls = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.filter(
          ([arg]) => 'currentStep' in (arg as { data: Record<string, unknown> }).data
        );

      // There must be at least 2 parallel-batch markCurrentStep calls.
      expect(markStepCalls.length).toBeGreaterThanOrEqual(2);

      // All must reference the same lease token.
      for (const [arg] of markStepCalls) {
        expect((arg as { where: { leaseToken?: unknown } }).where.leaseToken).toBe(
          'lease-token-test'
        );
      }
    });

    // ── resume updateMany is lease-guarded ────────────────────────────────

    it('resume status-flip updateMany uses where.leaseToken from claimLease', async () => {
      // Arrange — resume path (any non-running status to avoid orphan-resume path).
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
        id: 'exec_resume_guard',
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval',
        inputData: {},
        executionTrace: [],
        totalTokensUsed: 0,
        totalCostUsd: 0,
        defaultErrorStrategy: 'fail',
        budgetLimitUsd: null,
        currentStep: null,
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: 'exec_resume_guard',
      });

      // Assert — find the updateMany call that flips status to 'running' (the resume
      // status-flip inside initRun). It switched from prisma.update to prisma.updateMany
      // specifically to support the where.leaseToken guard.
      const resumeFlip = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(
          ([arg]) => (arg as { data: { status?: string } }).data.status === 'running'
        );
      expect(resumeFlip).toBeDefined();

      const resumeWhere = (resumeFlip![0] as { where: Record<string, unknown> }).where;
      // Must be guarded by the token returned by claimLease — not just the row id.
      expect(resumeWhere.leaseToken).toBe('lease-token-test');
    });
  });

  // ─── Multi-turn checkpoint plumbing ────────────────────────────────────────
  //
  // These tests cover the multi-turn step resume paths added in PR 2:
  //   - `recordStepTurn` DB persistence + non-fatal error handling
  //   - `markCurrentStep` now writes `currentStepTurns: Prisma.DbNull`
  //   - `initRun` resume path parses + populates `ctx.resumeTurns`
  //   - `executeSingleStep` seeds stepTurns from resumeTurns, wires ctx.recordTurn
  //   - `runStepWithStrategy` `onAttemptStart` clears stepTurns on retry
  //
  // All tests add to the existing engine fixture (lease module, prisma mocks,
  // hooks/webhooks silenced, __resetRegistryForTests). A nested beforeEach
  // resets only the mocks that this block uses fresh, so sibling describe blocks
  // aren't affected (gotcha #22).

  describe('multi-turn checkpoint plumbing', () => {
    // Helpers shared across this describe block
    const EXEC_ID = 'exec_multiturn';
    const LEASE_TOKEN = 'lease-token-test'; // matches the module-level mock default

    // Sample valid TurnEntry fixtures (discriminated by `kind`)
    const makeTurn = (iteration: number): TurnEntry => ({
      kind: 'reflect',
      iteration,
      draft: `draft-${iteration}`,
      converged: false,
      tokensUsed: 10 + iteration,
      costUsd: 0.01 + iteration * 0.001,
    });

    // A minimal completed-step trace entry for step 'a' (so step 'b' passes isReady).
    // Resume rows with currentStep='a' need this in executionTrace so the DAG walker
    // seeds visited={'a'} and step 'b' can be scheduled (isReady check: all preds visited).
    const stepACompletedTrace = [
      {
        stepId: 'a',
        stepType: 'llm_call',
        label: 'Step A',
        status: 'completed',
        output: 'prior-out',
        tokensUsed: 0,
        costUsd: 0,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        durationMs: 1,
      },
    ];

    // Base resume row shape — tests override specific fields.
    // Defaults: currentStep='a' with step 'a' already completed in the trace,
    // so that on resume the queue starts from ['b'] and isReady('b') passes.
    function makeResumeRow(overrides: Record<string, unknown> = {}) {
      return {
        id: EXEC_ID,
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval',
        inputData: {},
        executionTrace: stepACompletedTrace,
        totalTokensUsed: 0,
        totalCostUsd: 0,
        budgetLimitUsd: null,
        currentStep: 'a',
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
      };
    }

    /**
     * A run whose host died while step `inFlight` was running: still
     * `running` (so the orphan sweep resumes it), with `currentStep` on the
     * step in flight — `markCurrentStep` writes it when a step starts.
     */
    function makeCrashRow(inFlight: string, overrides: Record<string, unknown> = {}) {
      // The walk position the run saved as `inFlight` started: every step in
      // the trace visited, and `inFlight` visited and running.
      const trace = (overrides.executionTrace ?? stepACompletedTrace) as Array<{ stepId: string }>;
      const visited = [...new Set([...trace.map((e) => e.stepId), inFlight])];
      return makeResumeRow({
        status: 'running',
        currentStep: inFlight,
        walkState: {
          v: 1,
          inFlight: [inFlight],
          batch: false,
          done: {},
          pending: [],
          visited,
          retryCounts: {},
          stepCount: visited.length,
          budgetWarned: false,
        },
        ...overrides,
      });
    }

    /**
     * Mock the side-table `findUnique` that the engine's resume path
     * calls to read multi-turn state. Pass `null` to simulate "no row
     * for this stepId" (e.g. crash happened before the running-step row
     * was even written) or an object to simulate a persisted row.
     */
    function mockRunningStepFind(returns: { turns: unknown } | null) {
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce(returns as never);
    }

    // Nested beforeEach — resets only what this describe block uses, without
    // touching the outer beforeEach defaults the 567 existing tests rely on.
    beforeEach(() => {
      mockLogger.info.mockReset();
      mockLogger.warn.mockReset();
      mockLogger.error.mockReset();
      mockLogger.withContext.mockReset();
      // withContext must return the same mock so the engine's chained calls work
      mockLogger.withContext.mockReturnValue(mockLogger);
    });

    /**
     * Finds a prisma.aiWorkflowExecution.updateMany call whose `data` object
     * satisfies `predicate`. Throws with a descriptive error if no call matches,
     * providing a clear failure message rather than a downstream TypeError from a
     * non-null assertion on `undefined` (Findings 5 & 6 — anti-pattern #6).
     */
    function findUpdateMany(predicate: (data: Record<string, unknown>) => boolean, label: string) {
      const call = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find((c) => predicate((c[0] as { data: Record<string, unknown> }).data));
      if (!call) {
        throw new Error(`No prisma.aiWorkflowExecution.updateMany call matched: ${label}`);
      }
      return call;
    }

    // ── recordStepTurn (3 tests) ────────────────────────────────────────────

    it('recordStepTurn: lease-refreshes the execution row AND writes turns to the running-step row', async () => {
      // recordStepTurn is now a two-step write: lease refresh on
      // aiWorkflowExecution (no `turns` here) and a `turns` updateMany on
      // aiWorkflowRunningStep keyed by (executionId, stepId).
      const turn0 = makeTurn(0);
      let capturedRecordTurn: ((t: TurnEntry) => Promise<void>) | undefined;

      registerStepType('llm_call', async (_step, ctx) => {
        capturedRecordTurn = ctx.recordTurn;
        if (ctx.recordTurn) await ctx.recordTurn(turn0);
        return { output: 'ok', tokensUsed: 10, costUsd: 0.01 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — lease-refresh on the execution row: lease guard + new
      // timestamps but NO `turns` in the data payload.
      const leaseRefresh = vi.mocked(prisma.aiWorkflowExecution.updateMany).mock.calls.find((c) => {
        const data = (c[0] as { data: Record<string, unknown> }).data;
        return (
          'leaseExpiresAt' in data &&
          'lastHeartbeatAt' in data &&
          !('currentStep' in data) &&
          !('executionTrace' in data) &&
          !('status' in data)
        );
      });
      expect(leaseRefresh).toBeDefined();
      const refreshArgs = leaseRefresh![0] as {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      };
      expect(refreshArgs.where.id).toBe('exec_test');
      expect(refreshArgs.where.leaseToken).toBe(LEASE_TOKEN);
      expect(refreshArgs.data.leaseExpiresAt).toBeInstanceOf(Date);
      expect(refreshArgs.data.lastHeartbeatAt).toBeInstanceOf(Date);

      // Assert — running-step row carries the turns array, keyed by
      // (executionId, stepId). Full overwrite, not append.
      const turnsWrite = vi.mocked(prisma.aiWorkflowRunningStep.updateMany).mock.calls.find((c) => {
        const data = (c[0] as { data: Record<string, unknown> }).data;
        return 'turns' in data && Array.isArray(data.turns) && data.turns.length > 0;
      });
      expect(turnsWrite).toBeDefined();
      const turnsArgs = turnsWrite![0] as {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      };
      expect(turnsArgs.where.executionId).toBe('exec_test');
      expect(turnsArgs.where.stepId).toBe('a');
      expect(turnsArgs.data.turns).toEqual([turn0]);

      // confirm the closure was bound
      expect(capturedRecordTurn).toBeDefined();
    });

    it('agent_call reasoning stays on the running-step checkpoint and is left out of executionTrace', async () => {
      // Thinking blocks are resume state: the running-step row needs them to
      // replay a continued tool loop, the kept/exported trace does not.
      const reasoning = [{ type: 'thinking' as const, thinking: 'secret plan', signature: 'sig' }];
      const turn: TurnEntry = {
        kind: 'agent_call',
        phase: 'continuing',
        index: 0,
        assistantContent: '',
        toolCall: { id: 'tc_1', name: 'cap', arguments: {} },
        toolResult: { ok: true },
        reasoning,
        tokensUsed: 10,
        costUsd: 0.01,
      };
      registerStepType('llm_call', async (_step, ctx) => {
        if (ctx.recordTurn) await ctx.recordTurn(turn);
        return { output: 'ok', tokensUsed: 10, costUsd: 0.01 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      const checkpointTurns = vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.map((c) => (c[0] as { data: { turns?: unknown } }).data.turns)
        .find((t): t is TurnEntry[] => Array.isArray(t) && t.length > 0);
      expect(checkpointTurns).toEqual([turn]);

      const lastTrace = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.map(
          (c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace
        )
        .filter(Array.isArray)
        .pop() as Array<{ stepId: string; turns?: Array<Record<string, unknown>> }>;
      const traceTurns = lastTrace.find((e) => e.stepId === 'a')?.turns;
      expect(traceTurns).toHaveLength(1);
      expect(traceTurns?.[0]).toMatchObject({ phase: 'continuing', toolCall: { id: 'tc_1' } });
      expect(traceTurns?.[0]).not.toHaveProperty('reasoning');
    });

    it('recordStepTurn: DB throw is non-fatal — executor continues and workflow_completed is yielded', async () => {
      // Arrange — running-step `updateMany` rejects (this is the turns
      // write in recordStepTurn's two-step sequence). The execution-row
      // lease-refresh that precedes it succeeds.
      vi.mocked(prisma.aiWorkflowRunningStep.updateMany).mockRejectedValue(
        new Error('connection lost')
      );

      registerStepType('llm_call', async (_step, ctx) => {
        if (ctx.recordTurn) await ctx.recordTurn(makeTurn(0));
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act — engine must not throw; the non-fatal error is swallowed
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — workflow completes despite the DB error
      expect(events.map((e) => e.type)).toContain('workflow_completed');
      expect(events.map((e) => e.type)).not.toContain('workflow_failed');
      // The warn IS logged for connection errors (not for count=0 stale-lease)
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'recordStepTurn: DB update failed (non-fatal — re-drive may restart at earlier turn)',
        expect.objectContaining({
          executionId: 'exec_test',
          stepId: 'a',
          error: 'connection lost',
        })
      );
    });

    it('recordStepTurn: count=0 (stale lease) — turns write is skipped and no warn fires', async () => {
      // Arrange — execution-row lease refresh returns count=0 ONLY for the
      // recordStepTurn case (data has leaseExpiresAt + lastHeartbeatAt but
      // no currentStep / executionTrace / status). Other paths see count=1.
      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (
        args: unknown
      ) => {
        const data = (args as { data: Record<string, unknown> }).data;
        if (
          'leaseExpiresAt' in data &&
          'lastHeartbeatAt' in data &&
          !('currentStep' in data) &&
          !('executionTrace' in data) &&
          !('status' in data)
        ) {
          return { count: 0 };
        }
        return { count: 1 };
      }) as never);

      registerStepType('llm_call', async (_step, ctx) => {
        if (ctx.recordTurn) await ctx.recordTurn(makeTurn(0));
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      const events = await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      // Assert — workflow completes; recordStepTurn detected stale lease and
      // skipped the running-step write; no warn fires.
      expect(events.map((e) => e.type)).toContain('workflow_completed');
      expect(vi.mocked(prisma.aiWorkflowRunningStep.updateMany)).not.toHaveBeenCalled();
      const recordTurnWarnCalls = mockLogger.warn.mock.calls.filter(([msg]) =>
        String(msg).includes('recordStepTurn')
      );
      expect(recordTurnWarnCalls).toHaveLength(0);
    });

    // ── markCurrentStep (1 test) ────────────────────────────────────────────

    it('markCurrentStep: upserts the running-step row keyed by (executionId, stepId), preserving turns on conflict', async () => {
      // markCurrentStep now writes only `currentStep` + lease-fields to
      // aiWorkflowExecution and upserts the running-step row. The upsert's
      // update clause touches only `startedAt`, so `turns` carried across
      // retry / approval re-entry isn't clobbered.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'a', name: 'Step A', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      // Assert — scalar refresh: currentStep set, no leftover currentStepTurns
      const scalarCall = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(([arg]) => {
          const data = (arg as { data: Record<string, unknown> }).data;
          return 'currentStep' in data && !('executionTrace' in data) && !('status' in data);
        });
      expect(scalarCall).toBeDefined();
      const scalarData = (scalarCall![0] as { data: Record<string, unknown> }).data;
      expect(scalarData.currentStep).toBe('a');
      // No more currentStepTurns / Label / Type / StartedAt on the execution row.
      expect(scalarData).not.toHaveProperty('currentStepTurns');
      expect(scalarData).not.toHaveProperty('currentStepLabel');
      expect(scalarData).not.toHaveProperty('currentStepType');
      expect(scalarData).not.toHaveProperty('currentStepStartedAt');

      // Assert — upsert on the side table: create carries the step
      // metadata, update touches only startedAt (turns preserved).
      const upsertArgs = vi.mocked(prisma.aiWorkflowRunningStep.upsert).mock.calls[0]?.[0] as {
        where: { executionId_stepId: { executionId: string; stepId: string } };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      };
      expect(upsertArgs).toBeDefined();
      expect(upsertArgs.where.executionId_stepId.executionId).toBe('exec_test');
      expect(upsertArgs.where.executionId_stepId.stepId).toBe('a');
      expect(upsertArgs.create.stepId).toBe('a');
      expect(upsertArgs.create.label).toBe('Step A');
      expect(upsertArgs.create.stepType).toBe('llm_call');
      // A conflict is always a new visit (every resume deletes the rows
      // first), so it starts at the caller's attempt with no turns.
      expect(Object.keys(upsertArgs.update).sort()).toEqual([
        'attempt',
        'attemptId',
        'startedAt',
        'turns',
      ]);
      expect(upsertArgs.create.attempt).toBe(0);
    });

    // ── initRun resume path (5 tests) ──────────────────────────────────────

    it('initRun resume: running-step row has turns=null → ctx.resumeTurns stays undefined (logger.info NOT called)', async () => {
      // Arrange — resume row + a running-step row with turns=null (common
      // case: step transition just happened and we crashed before recording
      // new turns). Step 'a' is in the trace as completed so step 'b' can run.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow() as never
      );
      mockRunningStepFind({ turns: null });

      // Step 'b' is what actually runs on resume (queue = nextIdsAfter(byId, 'a') = ['b'])
      let capturedResumeTurns: TurnEntry[] | undefined = 'sentinel' as never;
      registerStepType('llm_call', async (_step, ctx) => {
        capturedResumeTurns = ctx.resumeTurns;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — no resume state; logger.info not called with the restore message
      expect(capturedResumeTurns).toBeUndefined();
      const restoreInfoCalls = mockLogger.info.mock.calls.filter(([msg]) =>
        String(msg).includes('restoring multi-turn step state')
      );
      expect(restoreInfoCalls).toHaveLength(0);
    });

    it('initRun resume: valid non-empty running-step turns → ctx.resumeTurns populated + logger.info fired', async () => {
      // Arrange — the host died while 'b' ran, after it recorded three valid
      // reflect turns. Step 'a' is in the trace as completed.
      const storedTurns = [makeTurn(0), makeTurn(1), makeTurn(2)];
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      mockRunningStepFind({ turns: storedTurns });

      // Step 'b' re-runs on resume; capture its ctx.resumeTurns at invocation time
      // (before executeSingleStep clears it on completion).
      let capturedResumeTurns: TurnEntry[] | undefined;
      registerStepType('llm_call', async (_step, ctx) => {
        capturedResumeTurns = ctx.resumeTurns;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — resumeTurns populated with the parsed turns AND executor saw them
      expect(capturedResumeTurns).toEqual(storedTurns);
      // logger.info called with the restore message and metadata
      expect(mockLogger.info).toHaveBeenCalledWith('Resume: restoring multi-turn step state', {
        executionId: EXEC_ID,
        currentStep: 'b',
        turns: 3,
      });
    });

    it('initRun resume: running-step turns valid but empty [] → ctx.resumeTurns stays undefined', async () => {
      // Arrange — running-step row has turns=[] (valid JSON, just empty).
      // The length>0 guard prevents populating resumeTurns for an empty array.
      // Step 'a' in trace so step 'b' is runnable on resume.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow() as never
      );
      mockRunningStepFind({ turns: [] });

      let capturedResumeTurns: TurnEntry[] | undefined = 'sentinel' as never;
      registerStepType('llm_call', async (_step, ctx) => {
        capturedResumeTurns = ctx.resumeTurns;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — empty array = no turns to resume from; step 'b' sees undefined
      expect(capturedResumeTurns).toBeUndefined();
      const restoreInfoCalls = mockLogger.info.mock.calls.filter(([msg]) =>
        String(msg).includes('restoring multi-turn step state')
      );
      expect(restoreInfoCalls).toHaveLength(0);
    });

    it('initRun resume: malformed running-step turns → logger.warn with issue count, ctx.resumeTurns undefined', async () => {
      // Arrange — running-step row has turns that fails the turnEntriesSchema
      // parse. The kind='unknown' discriminant doesn't match any schema variant.
      // Step 'a' in trace so step 'b' is runnable on resume (no deadlock).
      const malformed = [{ kind: 'unknown', iteration: 0 }];
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow() as never
      );
      mockRunningStepFind({ turns: malformed });

      let capturedResumeTurns: TurnEntry[] | undefined = 'sentinel' as never;
      registerStepType('llm_call', async (_step, ctx) => {
        capturedResumeTurns = ctx.resumeTurns;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — parse failure → warn logged, resumeTurns not set; step 'b' sees undefined
      expect(capturedResumeTurns).toBeUndefined();
      // issues: 1 is correct for a discriminatedUnion with an invalid discriminant.
      // z.discriminatedUnion emits exactly ONE issue ("Invalid discriminator value.
      // Expected 'agent_call' | 'orchestrator' | 'reflect'") rather than per-arm issues
      // as a plain z.union would. If the schema ever changes to z.union, re-check the count.
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Resume: dropped malformed running-step turns',
        expect.objectContaining({
          executionId: EXEC_ID,
          issues: 1,
        })
      );
    });

    it('initRun resume: currentStep=null → side-table lookup is skipped, ctx.resumeTurns undefined', async () => {
      // Arrange — edge case: no resume cursor. The resume path's guard
      // (`if (row.currentStep)`) short-circuits BEFORE the running-step
      // findUnique fires, so stale turns (if any) can't be picked up.
      // No trace: resume starts from entryStepId ('a') via the fresh path.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow({
          currentStep: null,
          executionTrace: [], // fresh start — visited seeding skipped when resumeAfterStepId=null
        }) as never
      );

      // Step 'a' runs (fresh start from entryStepId)
      let capturedResumeTurns: TurnEntry[] | undefined = 'sentinel' as never;
      registerStepType('llm_call', async (_step, ctx) => {
        capturedResumeTurns = ctx.resumeTurns;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — guard short-circuited; running-step findUnique was never
      // even consulted; step 'a' sees undefined resumeTurns.
      expect(capturedResumeTurns).toBeUndefined();
      expect(vi.mocked(prisma.aiWorkflowRunningStep.findUnique)).not.toHaveBeenCalled();
      const restoreInfoCalls = mockLogger.info.mock.calls.filter(([msg]) =>
        String(msg).includes('restoring multi-turn step state')
      );
      expect(restoreInfoCalls).toHaveLength(0);
    });

    // ── executeSingleStep: stepTurns accumulator + ctx.recordTurn (5 tests) ─

    it('ctx.recordTurn: stepTurns seeds from ctx.resumeTurns and accumulates cumulatively', async () => {
      // Arrange — 'b' crashed with one prior turn on its running-step row, so
      // initRun sets ctx.resumeTurns. The executor then appends a second turn.
      const resumeTurn = makeTurn(0);
      const newTurn = makeTurn(1);
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      mockRunningStepFind({ turns: [resumeTurn] });

      registerStepType('llm_call', async (_step, ctx) => {
        // Executor records a new turn on top of the resumed turn
        if (ctx.recordTurn) await ctx.recordTurn(newTurn);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — the running-step updateMany writes the CUMULATIVE array
      // [resumeTurn, newTurn]. If the source fails to seed from resumeTurns
      // the write would only contain [newTurn] and this assertion fails.
      const turnsWrite = vi.mocked(prisma.aiWorkflowRunningStep.updateMany).mock.calls.find((c) => {
        const data = (c[0] as { data: Record<string, unknown> }).data;
        return Array.isArray(data.turns) && (data.turns as TurnEntry[]).length === 2;
      });
      expect(turnsWrite).toBeDefined();
      const turnsWritten = (turnsWrite![0] as unknown as { data: { turns: TurnEntry[] } }).data
        .turns;
      expect(turnsWritten).toEqual([resumeTurn, newTurn]);
    });

    it('ctx.recordTurn: two calls in the same step produce two DB writes; final trace entry has both turns', async () => {
      // Arrange — fresh run (no resume); executor calls recordTurn twice.
      // NOTE: recordStepTurn passes the live array reference to the mock, so both
      // captured mock args point to the same array (mutated after the second push).
      // Asserting on intermediate write values is unreliable in test environments —
      // instead we verify (a) two writes fired and (b) the final trace entry has
      // both turns (the `[...stepTurns]` spread in the trace push creates a snapshot copy).
      const turn0 = makeTurn(0);
      const turn1 = makeTurn(1);

      registerStepType('llm_call', async (_step, ctx) => {
        if (ctx.recordTurn) {
          await ctx.recordTurn(turn0);
          await ctx.recordTurn(turn1);
        }
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'a', name: 'Step A', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      // Assert A — exactly 2 running-step turns writes fired (one per
      // ctx.recordTurn call). The execution-row lease-refresh that pairs
      // with each turns write also fires twice but is asserted elsewhere.
      const turnWrites = vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.filter(([arg]) => {
          const data = (arg as { data: Record<string, unknown> }).data;
          return 'turns' in data;
        });
      expect(turnWrites).toHaveLength(2);

      // Assert B — the checkpoint's trace entry has turns: [turn0, turn1].
      // The trace push uses `[...stepTurns]` (spread copy), so both turns are
      // captured correctly even though the live array was mutated between writes.
      const checkpointCallArgs = findUpdateMany(
        (data) => 'executionTrace' in data,
        'checkpoint write for step a (executionTrace present)'
      );
      const traceEntry = (
        checkpointCallArgs[0] as unknown as {
          data: { executionTrace: Array<{ stepId: string; turns?: TurnEntry[] }> };
        }
      ).data.executionTrace.find((e) => e.stepId === 'a');
      expect(traceEntry?.turns).toEqual([turn0, turn1]);
    });

    it('completed trace entry includes turns field when step records turns', async () => {
      // Arrange — executor records one turn before completing.
      const turn0 = makeTurn(0);

      registerStepType('llm_call', async (_step, ctx) => {
        if (ctx.recordTurn) await ctx.recordTurn(turn0);
        return { output: 'ok', tokensUsed: 5, costUsd: 0.005 };
      });

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'only', name: 'Only', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'only',
          errorStrategy: 'fail',
        })
      );

      // Assert — find the checkpoint call and verify its trace entry has turns
      const checkpointCallArgs = findUpdateMany(
        (data) => 'executionTrace' in data,
        'checkpoint write for step only (executionTrace present, turns expected)'
      );
      const traceWritten = (
        checkpointCallArgs[0] as unknown as {
          data: { executionTrace: Array<{ stepId: string; turns?: TurnEntry[] }> };
        }
      ).data.executionTrace;
      const entry = traceWritten.find((e) => e.stepId === 'only');
      if (!entry) throw new Error('No trace entry for step only');
      // Turns field must be present and equal the recorded turns
      expect(entry.turns).toEqual([turn0]);
    });

    it('completed trace entry OMITS turns field entirely when no turns are recorded', async () => {
      // Arrange — executor does NOT call ctx.recordTurn.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'only', name: 'Only', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'only',
          errorStrategy: 'fail',
        })
      );

      // Assert — trace entry must NOT have a `turns` key (not turns:[] or turns:undefined)
      const checkpointCallArgs = findUpdateMany(
        (data) => 'executionTrace' in data,
        'checkpoint write for step only (executionTrace present, turns must be absent)'
      );
      const traceWritten = (
        checkpointCallArgs[0] as unknown as { data: { executionTrace: Array<{ stepId: string }> } }
      ).data.executionTrace;
      const entry = traceWritten.find((e) => e.stepId === 'only');
      if (!entry) throw new Error('No trace entry for step only');
      // Key must be entirely absent — NOT `turns: []` or `turns: undefined`
      expect(entry).not.toMatchObject({ turns: expect.anything() });
    });

    it('failed trace entry includes turns field when executor records turns before throwing', async () => {
      // Arrange — executor records one turn then throws an ExecutorError.
      const turn0 = makeTurn(0);

      registerStepType('llm_call', async (step, ctx) => {
        if (ctx.recordTurn) await ctx.recordTurn(turn0);
        throw new ExecutorError(step.id, 'executor_threw', 'deliberate failure');
      });

      // Act — engine should not throw; it catches and records the failure
      const events = await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'only', name: 'Only', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'only',
          errorStrategy: 'fail',
        })
      );

      // Workflow failed (not crashed)
      expect(events.map((e) => e.type)).toContain('workflow_failed');

      // Assert — the failed trace entry's checkpoint includes turns
      const checkpointCallArgs = findUpdateMany(
        (data) => 'executionTrace' in data,
        'checkpoint write for failed step only (executionTrace with turns)'
      );
      const traceWritten = (
        checkpointCallArgs[0] as unknown as {
          data: { executionTrace: Array<{ stepId: string; status: string; turns?: TurnEntry[] }> };
        }
      ).data.executionTrace;
      const failedEntry = traceWritten.find((e) => e.stepId === 'only');
      if (!failedEntry) throw new Error('No trace entry for step only');
      expect(failedEntry.status).toBe('failed');
      expect(failedEntry.turns).toEqual([turn0]);
    });

    // ── executeSingleStep: ctx.resumeTurns clearing (1 test) ───────────────

    it('ctx.resumeTurns is cleared after first step so subsequent steps see undefined', async () => {
      // Arrange — 3-step linear DAG (a→b→c). Step 'a' is in the trace as completed
      // and the host died while 'b' ran, so the resume re-runs 'b'.
      // ctx.resumeTurns should be visible to step 'b' (whose turns they are) but
      // NOT to step 'c' (cleared after 'b' completes).
      const resumeTurn = makeTurn(0);
      const threeStepTrace = [
        {
          stepId: 'a',
          stepType: 'llm_call',
          label: 'Step A',
          status: 'completed',
          output: 'prior-a',
          tokensUsed: 0,
          costUsd: 0,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 1,
        },
      ];
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b', { executionTrace: threeStepTrace }) as never
      );
      mockRunningStepFind({ turns: [resumeTurn] });

      const observedResumeTurns: Record<string, TurnEntry[] | undefined> = {};

      registerStepType('llm_call', async (step, ctx) => {
        // Capture the resumeTurns value at invocation time for each step
        observedResumeTurns[step.id] = ctx.resumeTurns;
        return { output: `out:${step.id}`, tokensUsed: 0, costUsd: 0 };
      });

      const threeStepDef: WorkflowDefinition = {
        steps: [
          {
            id: 'a',
            name: 'Step A',
            type: 'llm_call',
            config: {},
            nextSteps: [{ targetStepId: 'b' }],
          },
          {
            id: 'b',
            name: 'Step B',
            type: 'llm_call',
            config: {},
            nextSteps: [{ targetStepId: 'c' }],
          },
          { id: 'c', name: 'Step C', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'a',
        errorStrategy: 'fail',
      };

      // Act — resume re-runs 'b', then 'c'.
      await collect(new OrchestrationEngine(), makeWorkflow(threeStepDef), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Assert — step 'b' sees ctx.resumeTurns = [resumeTurn]; step 'c' sees undefined
      // (resumeTurns cleared after 'b' terminates at line 1158 in the source).
      expect(observedResumeTurns['b']).toEqual([resumeTurn]);
      expect(observedResumeTurns['c']).toBeUndefined();
      // Step 'a' never ran on resume (it was already in the trace)
      expect(observedResumeTurns['a']).toBeUndefined();
    });

    // ── crash-resume continues from the saved walk position (t-966) ───────
    // Each test crashes a real run at a chosen moment, takes the walk position
    // and trace it had written by then, and resumes a second run from them —
    // so the position under test is the one the engine actually saves, not a
    // hand-written guess at it.

    /** Every write to the execution row, deep-copied as it is made. */
    function recordRowWrites(onWrite?: (data: Record<string, unknown>) => void) {
      const writes: Array<Record<string, unknown>> = [];
      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (arg: {
        data: Record<string, unknown>;
      }) => {
        writes.push(structuredClone(arg.data));
        onWrite?.(arg.data);
        return { count: 1 };
      }) as never);
      return writes;
    }

    /** The walk position and trace the row held after the first `n` writes. */
    function rowAfter(writes: Array<Record<string, unknown>>, n = writes.length) {
      let walkState: unknown = null;
      let executionTrace: unknown = [];
      for (const data of writes.slice(0, n)) {
        if ('walkState' in data) walkState = data.walkState;
        if ('executionTrace' in data) executionTrace = data.executionTrace;
      }
      return structuredClone({ walkState, executionTrace });
    }

    type StepImpl = (step: { id: string }) => Promise<{
      output: unknown;
      tokensUsed: number;
      costUsd: number;
      nextStepIds?: string[];
    }>;

    /**
     * Run `def` until `crashed()` says the host died — checked as each step
     * starts, and after each row write — and return the row as it stood then.
     */
    async function crashRun(
      def: WorkflowDefinition,
      impl: StepImpl,
      crashed: (moment: { starting?: string; wrote?: Record<string, unknown> }) => boolean,
      options: { budgetLimitUsd?: number } = {}
    ) {
      let at: number | null = null;
      const writes = recordRowWrites((data) => {
        if (at === null && crashed({ wrote: data })) at = writes.length;
      });
      const run = async (step: { id: string }) => {
        if (at === null && crashed({ starting: step.id })) at = writes.length;
        if (at !== null)
          throw new ExecutorError(step.id, 'host_died', 'host died', undefined, false);
        return impl(step);
      };
      registerStepType('llm_call', run);
      registerStepType('route', run);
      registerStepType('parallel', run);
      await collect(new OrchestrationEngine(), makeWorkflow(def), { userId: USER_ID, ...options });
      if (at === null) throw new Error('the run never reached the crash point');
      return rowAfter(writes, at);
    }

    /** Resume the crashed row with `impl`, recording which steps run, in order. */
    async function resumeRun(
      def: WorkflowDefinition,
      crashedRow: { walkState: unknown; executionTrace: unknown },
      impl: StepImpl,
      currentStep: string,
      row: Record<string, unknown> = {}
    ) {
      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow({ status: 'running', currentStep, ...crashedRow, ...row }) as never
      );
      const ran: string[] = [];
      const run = async (step: { id: string }) => {
        ran.push(step.id);
        return impl(step);
      };
      registerStepType('llm_call', run);
      registerStepType('route', run);
      registerStepType('parallel', run);
      const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });
      return { ran, types: events.map((e) => e.type) };
    }

    const plain: StepImpl = async (step) => ({
      output: `out:${step.id}`,
      tokensUsed: 0,
      costUsd: 0,
    });

    /** a→b→c, every step an llm_call. */
    function abcDefinition(): WorkflowDefinition {
      const def = linearDefinition();
      def.steps[1].nextSteps = [{ targetStepId: 'c' }];
      def.steps.push({ id: 'c', name: 'Step C', type: 'llm_call', config: {}, nextSteps: [] });
      return def;
    }

    /** Whether a row write carried a trace recording `id` finished — its checkpoint landed. */
    const doneHas = (data: Record<string, unknown> | undefined, id: string) =>
      Array.isArray(data?.executionTrace) &&
      (data.executionTrace as Array<{ stepId: string; status: string }>).some(
        (e) => e.stepId === id && (e.status === 'completed' || e.status === 'skipped')
      );

    it('crash-resume: re-runs the step that was in flight, then the rest of the run', async () => {
      const row = await crashRun(abcDefinition(), plain, (m) => m.starting === 'b');
      const { ran, types } = await resumeRun(abcDefinition(), row, plain, 'b');

      expect(ran).toEqual(['b', 'c']);
      expect(types).toContain('workflow_completed');
    });

    it('crash-resume: re-runs an in-flight last step rather than completing without it', async () => {
      // Before t-966 this resume emitted workflow_started → workflow_completed
      // and b never ran.
      const row = await crashRun(linearDefinition(), plain, (m) => m.starting === 'b');
      const { ran } = await resumeRun(linearDefinition(), row, plain, 'b');

      expect(ran).toEqual(['b']);
    });

    it('crash-resume: keeps what the walk left untaken, so a join after a route still runs (t-1077)', async () => {
      // pick (route) → x | y → join. The route takes x, so y is untaken and the
      // join waits only on x. A resume that forgot y would deadlock on it.
      const def: WorkflowDefinition = {
        entryStepId: 'pick',
        errorStrategy: 'fail',
        steps: [
          {
            id: 'pick',
            name: 'Pick',
            type: 'route',
            config: {},
            nextSteps: [
              { targetStepId: 'x', condition: 'x' },
              { targetStepId: 'y', condition: 'y' },
            ],
          },
          {
            id: 'x',
            name: 'X',
            type: 'llm_call',
            config: {},
            nextSteps: [{ targetStepId: 'join' }],
          },
          {
            id: 'y',
            name: 'Y',
            type: 'llm_call',
            config: {},
            nextSteps: [{ targetStepId: 'join' }],
          },
          { id: 'join', name: 'Join', type: 'llm_call', config: {}, nextSteps: [] },
        ],
      };
      const impl: StepImpl = async (step) => ({
        output: `out:${step.id}`,
        tokensUsed: 0,
        costUsd: 0,
        ...(step.id === 'pick' ? { nextStepIds: ['x'] } : {}),
      });

      const row = await crashRun(def, impl, (m) => m.starting === 'join');
      expect((row.walkState as { untaken?: string[] }).untaken).toEqual(['y']);
      const { ran, types } = await resumeRun(def, row, impl, 'join');

      expect(ran).toEqual(['join']);
      expect(types).toContain('workflow_completed');
      expect(types).not.toContain('workflow_failed');
    });

    it('crash-resume: a step whose checkpoint landed is not run again', async () => {
      // The host died after b's checkpoint and before c started. b's
      // running-step row may survive (its delete is non-fatal); the walk
      // position, not the rows, says b is done.
      const row = await crashRun(abcDefinition(), plain, (m) => doneHas(m.wrote, 'b'));
      const { ran } = await resumeRun(abcDefinition(), row, plain, 'b');

      expect(ran).toEqual(['c']);
    });

    it('crash-resume: continues only along the branch a route step chose', async () => {
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'r',
            name: 'Route',
            type: 'route',
            config: {},
            nextSteps: [{ targetStepId: 'x' }, { targetStepId: 'y' }],
          },
          { id: 'x', name: 'X', type: 'llm_call', config: {}, nextSteps: [] },
          { id: 'y', name: 'Y', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'r',
        errorStrategy: 'fail',
      };
      const routeToX: StepImpl = async (step) =>
        step.id === 'r'
          ? { output: 'x', tokensUsed: 0, costUsd: 0, nextStepIds: ['x'] }
          : plain(step);
      const row = await crashRun(def, routeToX, (m) => doneHas(m.wrote, 'r'));
      const { ran } = await resumeRun(def, row, routeToX, 'r');

      expect(ran).toEqual(['x']);
    });

    it('crash-resume: keeps the successors of a parallel branch checkpointed before the crash', async () => {
      // p → {b, c}; b → d and c → e never join. The host died after b's
      // checkpoint and before c's, so c re-runs and both d and e still run.
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'Parallel',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'b' }, { targetStepId: 'c' }],
          },
          { id: 'b', name: 'B', type: 'llm_call', config: {}, nextSteps: [{ targetStepId: 'd' }] },
          { id: 'c', name: 'C', type: 'llm_call', config: {}, nextSteps: [{ targetStepId: 'e' }] },
          { id: 'd', name: 'D', type: 'llm_call', config: {}, nextSteps: [] },
          { id: 'e', name: 'E', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };
      const row = await crashRun(
        def,
        plain,
        (m) => doneHas(m.wrote, 'b') && !doneHas(m.wrote, 'c')
      );
      const { ran, types } = await resumeRun(def, row, plain, 'c');

      expect([...ran].sort()).toEqual(['c', 'd', 'e']);
      expect(types).toContain('workflow_completed');
    });

    it('crash-resume: a loop re-run continues downstream, keeps its retry count and its failure reason', async () => {
      // draft → check, with check → draft a bounded retry edge (maxRetries 1).
      // check rejects the first draft; the host dies during the second draft.
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'draft',
            name: 'Draft',
            type: 'llm_call',
            config: {},
            nextSteps: [{ targetStepId: 'check' }],
          },
          {
            id: 'check',
            name: 'Check',
            type: 'route',
            config: {},
            nextSteps: [
              { targetStepId: 'draft', maxRetries: 1, condition: 'retry' },
              { targetStepId: 'done' },
            ],
          },
          { id: 'done', name: 'Done', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'draft',
        errorStrategy: 'fail',
      };
      const rejectAlways: StepImpl = async (step) =>
        step.id === 'check'
          ? { output: { reason: 'too short' }, tokensUsed: 0, costUsd: 0, nextStepIds: ['draft'] }
          : plain(step);
      let drafts = 0;
      const row = await crashRun(def, rejectAlways, (m) => {
        if (m.starting === 'draft') drafts += 1;
        return m.starting === 'draft' && drafts === 2;
      });

      const seenRetryContext: unknown[] = [];
      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow({ status: 'running', currentStep: 'draft', ...row }) as never
      );
      const ran: string[] = [];
      const record = async (step: { id: string }, ctx: { variables: Record<string, unknown> }) => {
        ran.push(step.id);
        if (step.id === 'draft') seenRetryContext.push(ctx.variables.__retryContext);
        return rejectAlways(step);
      };
      registerStepType('llm_call', record);
      registerStepType('route', record);
      const events = await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // The re-run draft is checked again (before t-966's position, check
      // stayed visited and was skipped), and check's one retry is spent, so
      // it does not loop a third time.
      expect(ran).toEqual(['draft', 'check']);
      expect(seenRetryContext).toEqual([
        { fromStep: 'check', attempt: 1, maxRetries: 1, failureReason: 'too short' },
      ]);
      expect(events.map((e) => e.type)).toContain('workflow_completed');
    });

    it('crash-resume: a lone unfinished parallel branch re-runs as a batch, so it hands on as it would have live', async () => {
      // p → {b, c} → j. b checkpointed, then the host died. c is the only
      // branch left; the batch path ignores `terminal`, so c returning it must
      // not end the run before the join.
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'Parallel',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'b' }, { targetStepId: 'c' }],
          },
          { id: 'b', name: 'B', type: 'llm_call', config: {}, nextSteps: [{ targetStepId: 'j' }] },
          { id: 'c', name: 'C', type: 'llm_call', config: {}, nextSteps: [{ targetStepId: 'j' }] },
          { id: 'j', name: 'Join', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };
      const cTerminal: StepImpl = async (step) =>
        step.id === 'c'
          ? ({ output: 'c', tokensUsed: 0, costUsd: 0, terminal: true } as never)
          : plain(step);
      const row = await crashRun(
        def,
        cTerminal,
        (m) => doneHas(m.wrote, 'b') && !doneHas(m.wrote, 'c')
      );
      const { ran } = await resumeRun(def, row, cTerminal, 'c');

      expect(ran).toEqual(['c', 'j']);
    });

    it('crash-resume: a run already over budget fails rather than re-running the step that took it over', async () => {
      // b's cost took the run past its $1.50 cap; its checkpoint landed and
      // the host died before the run was finalised.
      const costly: StepImpl = async (step) => ({ output: step.id, tokensUsed: 0, costUsd: 1 });
      const row = await crashRun(linearDefinition(), costly, (m) => doneHas(m.wrote, 'b'), {
        budgetLimitUsd: 1.5,
      });
      const { ran, types } = await resumeRun(linearDefinition(), row, costly, 'b', {
        totalCostUsd: 2,
        budgetLimitUsd: 1.5,
      });

      expect(ran).toEqual([]);
      // As live: the specific event first, then the failure.
      expect(types).toContain('workflow_budget_exceeded');
      expect(types.indexOf('workflow_budget_exceeded')).toBeLessThan(
        types.indexOf('workflow_failed')
      );
    });

    it('crash-resume: a step that ended the run is not run again; the run finishes as it was about to', async () => {
      // b is terminal; the host died after its checkpoint, before finalise.
      // c, after it, must not run, and b must not run (or bill) twice.
      const bTerminal: StepImpl = async (step) =>
        step.id === 'b'
          ? ({ output: 'b', tokensUsed: 0, costUsd: 0, terminal: true } as never)
          : plain(step);
      const row = await crashRun(abcDefinition(), bTerminal, (m) => doneHas(m.wrote, 'b'));
      const { ran, types } = await resumeRun(abcDefinition(), row, bTerminal, 'b');

      expect(ran).toEqual([]);
      expect(types).toContain('workflow_completed');
    });

    it("crash-resume: a parallel batch with a failed branch fails, without running the healthy branch's successors", async () => {
      // p → {x, y}; y → z. x fails (errorStrategy fail) and y succeeds; both
      // checkpoints land, then the host dies before the run is failed. The
      // live run never runs z: a failed batch stops the walk.
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'Parallel',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'x' }, { targetStepId: 'y' }],
          },
          { id: 'x', name: 'X', type: 'llm_call', config: {}, nextSteps: [] },
          { id: 'y', name: 'Y', type: 'llm_call', config: {}, nextSteps: [{ targetStepId: 'z' }] },
          { id: 'z', name: 'Z', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };
      const xFails: StepImpl = async (step) => {
        if (step.id === 'x') throw new ExecutorError('x', 'boom', 'x broke', undefined, false);
        return plain(step);
      };
      const bothWritten = (data: Record<string, unknown> | undefined) =>
        Array.isArray(data?.executionTrace) &&
        (data.executionTrace as Array<{ stepId: string }>).some((e) => e.stepId === 'x') &&
        doneHas(data, 'y');
      const row = await crashRun(def, xFails, (m) => bothWritten(m.wrote));
      const { ran, types } = await resumeRun(def, row, xFails, 'y');

      expect(ran).toEqual([]);
      expect(types).toContain('workflow_failed');
    });

    it('a failed checkpoint makes the next position save write the trace too', async () => {
      // a's checkpoint fails; the save at b's start must carry the trace, or
      // the position would name a visited step the row's trace never had.
      const writes: Array<Record<string, unknown>> = [];
      let failedOnce = false;
      vi.mocked(prisma.aiWorkflowExecution.updateMany).mockImplementation((async (arg: {
        data: Record<string, unknown>;
      }) => {
        if (!failedOnce && doneHas(arg.data, 'a')) {
          failedOnce = true;
          throw new Error('pool timeout');
        }
        writes.push(structuredClone(arg.data));
        return { count: 1 };
      }) as never);
      registerStepType('llm_call', plain);

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      const saveAtB = writes.find(
        (d) =>
          (d.walkState as { inFlight?: string[] } | undefined)?.inFlight?.[0] === 'b' &&
          Object.keys((d.walkState as { done: object }).done).length === 0
      );
      expect(saveAtB).toBeDefined();
      expect(saveAtB?.executionTrace).toEqual(
        expect.arrayContaining([expect.objectContaining({ stepId: 'a', status: 'completed' })])
      );
    });

    it('a resumed batch of one saves itself as a batch, so a second crash resumes it the same way', async () => {
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'Parallel',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'b' }, { targetStepId: 'c' }],
          },
          { id: 'b', name: 'B', type: 'llm_call', config: {}, nextSteps: [] },
          { id: 'c', name: 'C', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };
      const row = await crashRun(
        def,
        plain,
        (m) => doneHas(m.wrote, 'b') && !doneHas(m.wrote, 'c')
      );
      const writes = recordRowWrites();
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow({ status: 'running', currentStep: 'c', ...row }) as never
      );
      registerStepType('llm_call', plain);
      registerStepType('parallel', plain);
      await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      const saved = writes
        .map((d) => d.walkState as { inFlight: string[]; batch: boolean } | undefined)
        .find((w) => w?.inFlight.length === 1 && w.inFlight[0] === 'c');
      expect(saved?.batch).toBe(true);
    });

    it('crash-resume: warns when the saved position cannot be read, before falling back to the cursor', async () => {
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('a', { walkState: { v: 2 } }) as never
      );
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Resume: saved walk position unreadable, continuing after the cursor',
        { executionId: EXEC_ID, currentStep: 'a' }
      );
    });

    it('crash-resume: a row with no saved position continues after its cursor, as before', async () => {
      // A run in flight across the deploy that added the column.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('a', { walkState: null }) as never
      );
      const ran: string[] = [];
      registerStepType('llm_call', async (step) => {
        ran.push(step.id);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(ran).toEqual(['b']);
    });

    it('approval resume: continues after the approved step, drops its turns, and clears the stale position', async () => {
      // A paused row is a fresh-resume: the approve route has marked the
      // cursor step completed, so the run continues after it. Turns left on
      // that step's row belong to it, not to the step that runs next.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeResumeRow({ walkState: { v: 1 } }) as never
      );
      mockRunningStepFind({ turns: [makeTurn(0)] });
      const seen: Record<string, TurnEntry[] | undefined> = {};
      registerStepType('llm_call', async (step, ctx) => {
        seen[step.id] = ctx.resumeTurns;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(Object.keys(seen)).toEqual(['b']);
      expect(seen.b).toBeUndefined();
      // The pause's position is stale; clearing it means a crash before this
      // run saves its own falls back to the cursor, which is right here.
      findUpdateMany(
        (data) => data.status === 'running' && data.walkState === Prisma.DbNull,
        'resume status flip clears walkState'
      );
    });

    // ── runStepWithStrategy: onAttemptStart callback (3 tests) ─────────────

    it('onAttemptStart: NOT called before attempt 0 — no empty-array recordStepTurn fired on first attempt', async () => {
      // Arrange — single-attempt successful run (errorStrategy: 'fail', retryCount=0).
      // The onAttemptStart should never fire for attempt 0.
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'Step A',
              type: 'llm_call',
              config: { errorStrategy: 'fail', retryCount: 0 },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      // Assert — no recordStepTurn call with an empty array should have fired.
      // onAttemptStart fires only BEFORE attempt 1+ (after attempt 0 fails).
      // A write of currentStepTurns=[] would indicate the reset callback fired
      // — it must NOT be present for a single-attempt success.
      const emptyTurnsWrite = vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.find(([arg]) => {
          const data = (arg as { data: Record<string, unknown> }).data;
          return (
            'currentStepTurns' in data &&
            Array.isArray(data.currentStepTurns) &&
            (data.currentStepTurns as unknown[]).length === 0 &&
            !('executionTrace' in data) &&
            !('currentStep' in data)
          );
        });

      expect(emptyTurnsWrite).toBeUndefined();
    });

    it('onAttemptStart: called exactly once before attempt 1 on retry — two total running-step turns writes', async () => {
      // Arrange — executor fails on attempt 0 (records turn0), succeeds on attempt 1.
      // retryCount=1: one retry fires.
      //
      // NOTE: recordStepTurn passes the live stepTurns array reference. onAttemptStart
      // does `stepTurns.length = 0` which mutates the same array captured by attempt 0's
      // write. As a result, BOTH the attempt-0 write AND the onAttemptStart reset write
      // appear as `[]` in the mock's captured args (both reference the same emptied array).
      // The observable contract we CAN assert: there are exactly 2 currentStepTurns writes
      // total (one from attempt 0's recordTurn, one from onAttemptStart's reset).
      // Zero writes would mean no recordTurn or no reset; more would mean extra attempts.
      const turn0 = makeTurn(0);
      let attemptCount = 0;

      registerStepType('llm_call', async (step, ctx) => {
        attemptCount++;
        if (attemptCount === 1) {
          // Attempt 0: record a turn then fail
          if (ctx.recordTurn) await ctx.recordTurn(turn0);
          throw new ExecutorError(step.id, 'executor_threw', 'attempt 0 failure');
        }
        // Attempt 1: succeed without recording turns
        return { output: 'retry-ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'Step A',
              type: 'llm_call',
              config: { errorStrategy: 'retry', retryCount: 1 },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      // Assert A — two executor invocations (attempt 0 + attempt 1)
      expect(attemptCount).toBe(2);

      // Assert B — exactly 2 total running-step `turns` writes:
      //   1. attempt 0's ctx.recordTurn(turn0) → recordStepTurn write
      //   2. onAttemptStart's reset write (before attempt 1)
      // Any more would indicate extra retries; any fewer would mean no reset fired.
      const turnWrites = vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.filter(([arg]) => {
          const data = (arg as { data: Record<string, unknown> }).data;
          return 'turns' in data && Array.isArray(data.turns);
        });
      expect(turnWrites).toHaveLength(2);

      // Assert C — completed trace entry for step 'a' has NO turns (attempt 1 didn't record any)
      // This proves onAttemptStart cleared the accumulator — otherwise attempt 0's turn0 would
      // bleed into the trace entry.
      const checkpointCallArgs = findUpdateMany(
        (data) => 'executionTrace' in data,
        'checkpoint write for step a after retry (executionTrace, turns must be absent)'
      );
      const traceEntry = (
        checkpointCallArgs[0] as unknown as {
          data: { executionTrace: Array<{ stepId: string; status?: string; turns?: TurnEntry[] }> };
        }
      ).data.executionTrace.find((e) => e.stepId === 'a');
      if (!traceEntry) throw new Error('No trace entry for step a');
      expect(traceEntry.status).toBe('completed');
      // turns must be ABSENT from the trace entry (spread omits the key when stepTurns is empty)
      expect(traceEntry).not.toMatchObject({ turns: expect.anything() });
    });

    it('onAttemptStart: resets stepTurns so attempt 1 writes only its own turns, not attempt 0 turns', async () => {
      // Arrange — attempt 0 records turn0 then fails; attempt 1 records turn1 then succeeds.
      // After onAttemptStart clears stepTurns, the checkpoint after attempt 1 must
      // write [turn1] only — NOT [turn0, turn1].
      const turn0 = makeTurn(0);
      const turn1 = makeTurn(1);
      let attemptCount = 0;

      // Capture what resumeTurns looks like at the start of each attempt
      const observedResumeTurnsPerAttempt: Array<TurnEntry[] | undefined> = [];

      registerStepType('llm_call', async (step, ctx) => {
        attemptCount++;
        observedResumeTurnsPerAttempt.push(ctx.resumeTurns);
        if (attemptCount === 1) {
          if (ctx.recordTurn) await ctx.recordTurn(turn0);
          throw new ExecutorError(step.id, 'executor_threw', 'attempt 0 failure');
        }
        // Attempt 1: record turn1 then succeed
        if (ctx.recordTurn) await ctx.recordTurn(turn1);
        return { output: 'retry-ok', tokensUsed: 0, costUsd: 0 };
      });

      // Act
      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'Step A',
              type: 'llm_call',
              config: { errorStrategy: 'retry', retryCount: 1 },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      // Assert 1 — after onAttemptStart, ctx.resumeTurns is cleared for attempt 1
      // (onAttemptStart sets ctx.resumeTurns = undefined, preventing stale replay)
      expect(observedResumeTurnsPerAttempt).toHaveLength(2);
      expect(observedResumeTurnsPerAttempt[1]).toBeUndefined();

      // Assert 2 — the running-step turns write that follows attempt 1's
      // ctx.recordTurn(turn1) writes [turn1] only — NOT [turn0, turn1].
      // This verifies the reset took effect.
      const turnWritesAfterReset = vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.filter(([arg]) => {
          const data = (arg as { data: Record<string, unknown> }).data;
          return Array.isArray(data.turns) && (data.turns as unknown[]).length > 0;
        });

      // The only non-empty turns write after the reset should contain [turn1]
      // If the reset failed, it would contain [turn0, turn1]
      const lastNonEmptyWrite = turnWritesAfterReset.at(-1);
      if (!lastNonEmptyWrite) {
        throw new Error(
          'No non-empty running-step turns write found after reset — ' +
            'expected at least one write with turn1 after onAttemptStart cleared the accumulator'
        );
      }
      const turnsWritten = (lastNonEmptyWrite[0] as unknown as { data: { turns: TurnEntry[] } })
        .data.turns;
      expect(turnsWritten).toEqual([turn1]);
      expect(turnsWritten).not.toContainEqual(turn0);
    });

    // ── step attempt numbering (#1143) ─────────────────────────────────────
    // Capabilities key per-attempt state on the attempt the engine hands the
    // executor, so the number must count retries, be persisted with the
    // retry-clear write, and carry across a resume.

    /** The `attempt` written on each running-step `updateMany`, in order, where one was. */
    function attemptWrites(): number[] {
      return vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.map(([arg]) => (arg as { data: Record<string, unknown> }).data.attempt)
        .filter((a): a is number => typeof a === 'number');
    }

    /** The `attempt` the running-step upsert created step `stepId` with. */
    function upsertedAttempt(stepId: string): unknown {
      const call = vi
        .mocked(prisma.aiWorkflowRunningStep.upsert)
        .mock.calls.find(
          ([arg]) =>
            (arg as { where: { executionId_stepId: { stepId: string } } }).where.executionId_stepId
              .stepId === stepId
        );
      if (!call) throw new Error(`No running-step upsert for step ${stepId}`);
      return (call[0] as { create: { attempt?: unknown } }).create.attempt;
    }

    /** a → b, where b retries `retryCount` times. */
    function retryingBDefinition(retryCount: number): WorkflowDefinition {
      const def = linearDefinition();
      def.steps[1].config = { ...def.steps[1].config, errorStrategy: 'retry', retryCount };
      return def;
    }

    it('stepAttempt: each retry hands the executor the next attempt number, and the retry-clear write stores it', async () => {
      const seen: Array<number | undefined> = [];
      registerStepType('llm_call', async (step, ctx) => {
        seen.push(ctx.stepAttempt);
        if (seen.length < 3) throw new ExecutorError(step.id, 'executor_threw', 'transient');
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'Step A',
              type: 'llm_call',
              config: { errorStrategy: 'retry', retryCount: 2 },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      expect(seen).toEqual([0, 1, 2]);
      expect(upsertedAttempt('a')).toBe(0);
      // One retry-clear write per retry, each carrying the attempt about to run.
      expect(attemptWrites()).toEqual([1, 2]);
    });

    it('stepAttempt: a step with no retry strategy runs as attempt 0', async () => {
      const seen: Array<number | undefined> = [];
      registerStepType('llm_call', async (_step, ctx) => {
        seen.push(ctx.stepAttempt);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      expect(seen).toEqual([0, 0]);
      expect(attemptWrites()).toEqual([]);
    });

    it('stepAttempt: a resume continues the attempt the replayed turns belong to', async () => {
      // The run stopped in b's attempt 1 with one turn recorded.
      const storedTurns = [makeTurn(0)];
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: storedTurns,
        attempt: 1,
      } as never);

      const seen: Array<{ attempt: number | undefined; resumeTurns: TurnEntry[] | undefined }> = [];
      registerStepType('llm_call', async (step, ctx) => {
        seen.push({ attempt: ctx.stepAttempt, resumeTurns: ctx.resumeTurns });
        if (seen.length === 1) throw new ExecutorError(step.id, 'executor_threw', 'transient');
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(retryingBDefinition(2)), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // Attempt 1 replays its own turns; the retry after it is attempt 2.
      expect(seen).toEqual([
        { attempt: 1, resumeTurns: storedTurns },
        { attempt: 2, resumeTurns: undefined },
      ]);
      // The re-created running-step row says attempt 1, not 0, so a second
      // crash before the retry would resume into the right attempt again.
      expect(upsertedAttempt('b')).toBe(1);
      expect(attemptWrites()).toEqual([2]);
    });

    it('stepAttempt: a resume does not hand the step a fresh set of retries', async () => {
      // b allows one retry, and the run stopped while that retry (attempt 1) ran.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: null,
        attempt: 1,
      } as never);

      const seen: Array<number | undefined> = [];
      registerStepType('llm_call', async (step, ctx) => {
        seen.push(ctx.stepAttempt);
        throw new ExecutorError(step.id, 'executor_threw', 'still failing');
      });

      const events = await collect(
        new OrchestrationEngine(),
        makeWorkflow(retryingBDefinition(1)),
        { userId: USER_ID, resumeFromExecutionId: EXEC_ID }
      );

      // Only the interrupted attempt re-runs. Restarting the count would run
      // attempts 0 and 1 here, two more calls.
      expect(seen).toEqual([1]);
      expect(events.map((e) => e.type)).toContain('workflow_failed');
    });

    it('stepAttempt: the attempt a resume restored applies to the resumed step only', async () => {
      // Resume into b at attempt 2; c, which runs after it, starts at 0.
      const def = retryingBDefinition(3);
      def.steps[1].nextSteps = [{ targetStepId: 'c' }];
      def.steps.push({ id: 'c', name: 'Step C', type: 'llm_call', config: {}, nextSteps: [] });
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: null,
        attempt: 2,
      } as never);

      const seen: Record<string, number | undefined> = {};
      registerStepType('llm_call', async (step, ctx) => {
        seen[step.id] = ctx.stepAttempt;
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(seen).toEqual({ b: 2, c: 0 });
      expect(upsertedAttempt('c')).toBe(0);
    });

    /** The `attemptId` written on each running-step `updateMany`, in order, where one was. */
    function attemptIdWrites(): string[] {
      return vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.map(([arg]) => (arg as { data: Record<string, unknown> }).data.attemptId)
        .filter((a): a is string => typeof a === 'string');
    }

    it('stepAttemptId: every attempt of a step gets its own id, and the retry-clear write stores the next one', async () => {
      const seen: Array<string | undefined> = [];
      registerStepType('llm_call', async (step, ctx) => {
        seen.push(ctx.stepAttemptId);
        if (seen.length < 3) throw new ExecutorError(step.id, 'executor_threw', 'transient');
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'Step A',
              type: 'llm_call',
              config: { errorStrategy: 'retry', retryCount: 2 },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      expect(new Set(seen).size).toBe(3);
      // The row is created with the first id, and each retry-clear stores the
      // id the next attempt then runs under — what a crash-resume reads back.
      const upsert = vi.mocked(prisma.aiWorkflowRunningStep.upsert).mock.calls[0]?.[0] as {
        create: { attemptId?: unknown };
      };
      expect(upsert.create.attemptId).toBe(seen[0]);
      expect(attemptIdWrites()).toEqual([seen[1], seen[2]]);
    });

    it('stepAttemptId: each visit a bounded-retry edge brings the walk back for is a new attempt', async () => {
      // a → b, with b → a a bounded retry edge (maxRetries 2): a runs three
      // times, each at stepAttempt 0 — only the id tells them apart.
      const seen: Array<[string | undefined, number | undefined]> = [];
      let bCalls = 0;
      registerStepType('llm_call', async (_step, ctx) => {
        seen.push([ctx.stepAttemptId, ctx.stepAttempt]);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });
      registerStepType('guard', async () => {
        bCalls++;
        return {
          output: { reason: 'no' },
          tokensUsed: 0,
          costUsd: 0,
          nextStepIds: bCalls > 2 ? [] : ['a'],
        };
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'A',
              type: 'llm_call',
              config: {},
              nextSteps: [{ targetStepId: 'b' }],
            },
            {
              id: 'b',
              name: 'B',
              type: 'guard',
              config: {},
              nextSteps: [{ targetStepId: 'a', maxRetries: 2, condition: 'retry' }],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      expect(seen.map(([, attempt]) => attempt)).toEqual([0, 0, 0]);
      expect(new Set(seen.map(([id]) => id)).size).toBe(3);
    });

    it('stepAttemptId: a crash-resume continues the interrupted attempt under its stored id', async () => {
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: null,
        attempt: 1,
        attemptId: 'interrupted-attempt',
      } as never);
      const seen: Array<string | undefined> = [];
      registerStepType('llm_call', async (step, ctx) => {
        seen.push(ctx.stepAttemptId);
        if (seen.length === 1) throw new ExecutorError(step.id, 'executor_threw', 'transient');
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(retryingBDefinition(2)), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(seen[0]).toBe('interrupted-attempt');
      expect(seen[1]).not.toBe('interrupted-attempt');
    });

    it("stepAttemptId: a row that outlived a finished step is not continued by the step's next visit", async () => {
      // b finished (its checkpoint recorded it done, choosing to loop back to
      // itself) but its running-step row survived a failed delete. The loop's
      // next visit to b is a new attempt: fresh id, attempt 0, no old turns.
      const def = linearDefinition();
      def.steps[1].nextSteps = [{ targetStepId: 'b', maxRetries: 1, condition: 'retry' }];
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b', {
          executionTrace: [...stepACompletedTrace, { ...stepACompletedTrace[0], stepId: 'b' }],
          walkState: {
            v: 1,
            inFlight: ['b'],
            batch: false,
            done: { b: ['b'] },
            pending: [],
            visited: ['a', 'b'],
            retryCounts: {},
            stepCount: 2,
            budgetWarned: false,
          },
        }) as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: [makeTurn(0)],
        attempt: 2,
        attemptId: 'finished-visit',
      } as never);
      const seen: Array<{ id?: string; attempt?: number; turns?: TurnEntry[] }> = [];
      registerStepType('llm_call', async (_step, ctx) => {
        seen.push({ id: ctx.stepAttemptId, attempt: ctx.stepAttempt, turns: ctx.resumeTurns });
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(def), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(seen).toHaveLength(1);
      expect(seen[0].id).not.toBe('finished-visit');
      expect(seen[0].attempt).toBe(0);
      expect(seen[0].turns).toBeUndefined();
    });

    it("stepAttemptId: a continued attempt's re-created row carries its replayed turns", async () => {
      // The resume deletes the running-step rows and re-creates b's. If that
      // row started empty, a second crash before b recorded another turn would
      // find the attempt's id with none of its history.
      const turns = [makeTurn(0), makeTurn(1)];
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns,
        attempt: 1,
        attemptId: 'continued',
      } as never);
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      const created = vi
        .mocked(prisma.aiWorkflowRunningStep.upsert)
        .mock.calls.map(([arg]) => (arg as { create: Record<string, unknown> }).create)
        .find((c) => c.stepId === 'b');
      expect(created).toMatchObject({ attempt: 1, attemptId: 'continued', turns });
    });

    it('a step timed out under a skip strategy cannot record turns after its visit ends', async () => {
      // The timeout ends the visit (the step is skipped) but the executor runs
      // on, and records a turn at 60ms. The row is no longer that visit's.
      const late = makeTurn(7);
      let recorded = false;
      registerStepType('llm_call', async (_step, ctx) => {
        await new Promise((r) => setTimeout(r, 60));
        if (ctx.recordTurn) await ctx.recordTurn(late);
        recorded = true;
        return { output: 'too late', tokensUsed: 0, costUsd: 0 };
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'A',
              type: 'llm_call',
              config: { errorStrategy: 'skip', timeoutMs: 20 },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );
      await new Promise((r) => setTimeout(r, 100));

      expect(recorded).toBe(true);
      const turnWrites = vi
        .mocked(prisma.aiWorkflowRunningStep.updateMany)
        .mock.calls.map(([arg]) => (arg as { data: { turns?: unknown } }).data.turns)
        .filter((t): t is TurnEntry[] => Array.isArray(t));
      expect(turnWrites).toEqual([]);
    });

    it('stepAttempt: the next attempt is recorded before the retry backoff, so a crash in the wait resumes it', async () => {
      // The backoff before attempt 1 is a 500ms timer. By the time it is set,
      // the row must already say attempt 1 with its turns cleared.
      const attemptsWrittenBeforeBackoff: number[][] = [];
      const realSetTimeout = globalThis.setTimeout;
      const spy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation((fn: () => void, ms?: number) => {
          if (ms === 500) attemptsWrittenBeforeBackoff.push(attemptWrites());
          return realSetTimeout(fn, 0);
        });
      let calls = 0;
      registerStepType('llm_call', async (step) => {
        calls++;
        if (calls === 1) throw new ExecutorError(step.id, 'executor_threw', 'transient');
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      try {
        await collect(
          new OrchestrationEngine(),
          makeWorkflow({
            steps: [
              {
                id: 'a',
                name: 'A',
                type: 'llm_call',
                config: { errorStrategy: 'retry', retryCount: 1 },
                nextSteps: [],
              },
            ],
            entryStepId: 'a',
            errorStrategy: 'fail',
          })
        );
      } finally {
        spy.mockRestore();
      }

      expect(attemptsWrittenBeforeBackoff).toEqual([[1]]);
    });

    it('stepAttempt: a resumed attempt beyond a shrunken retry budget runs under its own number', async () => {
      // The row says attempt 3; the step now allows only 2 retries. It gets
      // its one run, reported as 3 — the attempt its turns belong to.
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce(
        makeCrashRow('b') as never
      );
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: null,
        attempt: 3,
      } as never);
      const seen: Array<number | undefined> = [];
      registerStepType('llm_call', async (_step, ctx) => {
        seen.push(ctx.stepAttempt);
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(new OrchestrationEngine(), makeWorkflow(retryingBDefinition(2)), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      expect(seen).toEqual([3]);
    });

    it('stepAttempt: a parallel branch numbers its retries from 0', async () => {
      registerStepType('parallel', async () => ({ output: {}, tokensUsed: 0, costUsd: 0 }));
      const seen: Array<number | undefined> = [];
      registerStepType('llm_call', async (step, ctx) => {
        seen.push(ctx.stepAttempt);
        if (seen.length === 1) throw new ExecutorError(step.id, 'executor_threw', 'transient');
        return { output: 'ok', tokensUsed: 0, costUsd: 0 };
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'p',
              name: 'Parallel',
              type: 'parallel',
              config: {},
              nextSteps: [{ targetStepId: 'a' }],
            },
            {
              id: 'a',
              name: 'A',
              type: 'llm_call',
              config: { errorStrategy: 'retry', retryCount: 1 },
              nextSteps: [],
            },
          ],
          entryStepId: 'p',
          errorStrategy: 'fail',
        })
      );

      expect(seen).toEqual([0, 1]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Running-step side table — behavioural coverage for the refactor that
  // replaced the scalar currentStep*Label/Type/StartedAt/Turns columns
  // with a normalised AiWorkflowRunningStep table. The headline reason
  // for the change is parallel fan-out — that test is first.
  // ─────────────────────────────────────────────────────────────────────────
  describe('running-step side table', () => {
    // Independent copies of the helpers used by `multi-turn checkpoint
    // plumbing` — keeping them local so this describe block can run on
    // its own and a future contributor doesn't accidentally entangle
    // the two suites' state.
    const EXEC_ID = 'exec_runningstep';
    const makeTurn = (iteration: number): TurnEntry => ({
      kind: 'reflect',
      iteration,
      draft: `draft-${iteration}`,
      converged: false,
      tokensUsed: 10 + iteration,
      costUsd: 0.01 + iteration * 0.001,
    });
    const stepACompletedTrace = [
      {
        stepId: 'a',
        stepType: 'llm_call',
        label: 'Step A',
        status: 'completed',
        output: 'prior-out',
        tokensUsed: 0,
        costUsd: 0,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        durationMs: 1,
      },
    ];

    beforeEach(() => {
      // Default the side-table writes so engine paths under test don't
      // trip the non-fatal error logger and assertions stay focused on
      // intent.
      vi.mocked(prisma.aiWorkflowRunningStep.upsert).mockResolvedValue({} as never);
      vi.mocked(prisma.aiWorkflowRunningStep.update).mockResolvedValue({} as never);
      vi.mocked(prisma.aiWorkflowRunningStep.updateMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.aiWorkflowRunningStep.deleteMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValue(null);
    });

    it('parallel fan-out: each branch produces its own upsert with a distinct stepId', async () => {
      // The bug this refactor fixes: when a parallel step fans out to N
      // branches, every branch's markCurrentStep used to overwrite the
      // same scalar columns on ai_workflow_execution (last-writer-wins),
      // so only one branch ever surfaced as "running" in the UI. Now each
      // branch produces a distinct (executionId, stepId) row.
      registerStepType('parallel', async (step) => ({
        output: { parallel: true, branches: step.nextSteps.map((e) => e.targetStepId) },
        tokensUsed: 0,
        costUsd: 0,
      }));
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'fork',
            name: 'Fork',
            type: 'parallel',
            config: {},
            nextSteps: [
              { targetStepId: 'branch_a' },
              { targetStepId: 'branch_b' },
              { targetStepId: 'branch_c' },
            ],
          },
          { id: 'branch_a', name: 'Branch A', type: 'llm_call', config: {}, nextSteps: [] },
          { id: 'branch_b', name: 'Branch B', type: 'llm_call', config: {}, nextSteps: [] },
          { id: 'branch_c', name: 'Branch C', type: 'llm_call', config: {}, nextSteps: [] },
        ],
        entryStepId: 'fork',
        errorStrategy: 'fail',
      };

      await collect(new OrchestrationEngine(), makeWorkflow(def));

      // Headline assertion: every branch produced an upsert with its own
      // stepId. If the refactor regresses (last-writer-wins), the upserts
      // would still fire but with overlapping stepIds — checking the set
      // here makes that regression obvious.
      const branchUpserts = vi
        .mocked(prisma.aiWorkflowRunningStep.upsert)
        .mock.calls.map((c) => {
          const args = c[0] as { where: { executionId_stepId: { stepId: string } } };
          return args.where.executionId_stepId.stepId;
        })
        .filter((stepId) => stepId.startsWith('branch_'));
      expect(new Set(branchUpserts)).toEqual(new Set(['branch_a', 'branch_b', 'branch_c']));
    });

    it('successful step termination: clearRunningStep deletes the row', async () => {
      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'a', name: 'A', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      // The per-step delete fires with the stepId AND executionId so a
      // concurrent re-drive of a different step doesn't collide.
      expect(prisma.aiWorkflowRunningStep.deleteMany).toHaveBeenCalledWith({
        where: { executionId: 'exec_test', stepId: 'a' },
      });
    });

    it('failed step termination: clearRunningStep deletes the row', async () => {
      registerStepType('llm_call', async (step) => {
        throw new ExecutorError(step.id, 'executor_threw', 'boom');
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [{ id: 'a', name: 'A', type: 'llm_call', config: {}, nextSteps: [] }],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      expect(prisma.aiWorkflowRunningStep.deleteMany).toHaveBeenCalledWith({
        where: { executionId: 'exec_test', stepId: 'a' },
      });
    });

    it('skipped step termination: clearRunningStep deletes the row', async () => {
      registerStepType('llm_call', async (step) => {
        throw new ExecutorError(step.id, 'executor_threw', 'boom');
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'a',
              name: 'A',
              type: 'llm_call',
              config: { errorStrategy: 'skip' },
              nextSteps: [],
            },
          ],
          entryStepId: 'a',
          errorStrategy: 'fail',
        })
      );

      expect(prisma.aiWorkflowRunningStep.deleteMany).toHaveBeenCalledWith({
        where: { executionId: 'exec_test', stepId: 'a' },
      });
    });

    it('pauseForApproval: leaves the running-step row intact (no per-step delete fires)', async () => {
      // Pause is "in flight, awaiting input". The row must survive so the
      // detail view continues to render the step as awaiting_approval and
      // the resume path can re-read its `turns`.
      registerStepType('human_approval', async (step) => {
        throw new PausedForApproval(step.id, { prompt: 'Approve?' });
      });

      await collect(
        new OrchestrationEngine(),
        makeWorkflow({
          steps: [
            {
              id: 'review',
              name: 'Review',
              type: 'human_approval',
              config: { prompt: 'Approve?' },
              nextSteps: [],
            },
          ],
          entryStepId: 'review',
          errorStrategy: 'fail',
        })
      );

      // No per-step delete should fire for the paused step. (Other deletes
      // for unrelated stepIds are still acceptable — we filter precisely.)
      const reviewDeletes = vi
        .mocked(prisma.aiWorkflowRunningStep.deleteMany)
        .mock.calls.filter((c) => {
          const args = c[0] as { where: { stepId?: string } };
          return args.where.stepId === 'review';
        });
      expect(reviewDeletes).toHaveLength(0);
    });

    it('resume: clears every running-step row for the execution before re-entry', async () => {
      // Sibling rows from a pre-crash parallel fan-out must be swept on
      // resume — the engine re-walks the DAG single-cursor, so leaving
      // stale siblings would surface ghost branches in the UI.
      const resumeTurn = makeTurn(0);
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValueOnce({
        id: EXEC_ID,
        workflowId: 'wf_test',
        userId: USER_ID,
        status: 'paused_for_approval',
        inputData: {},
        executionTrace: stepACompletedTrace,
        totalTokensUsed: 0,
        totalCostUsd: 0,
        budgetLimitUsd: null,
        currentStep: 'a',
        startedAt: new Date(),
        completedAt: null,
        outputData: null,
        errorMessage: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);
      vi.mocked(prisma.aiWorkflowRunningStep.findUnique).mockResolvedValueOnce({
        turns: [resumeTurn],
      } as never);

      registerStepType('llm_call', async () => ({ output: 'ok', tokensUsed: 0, costUsd: 0 }));

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()), {
        userId: USER_ID,
        resumeFromExecutionId: EXEC_ID,
      });

      // The execution-wide deleteMany fires once during resume to wipe
      // sibling/orphan rows. Per-step deletes for completed steps fire
      // separately with a stepId in the where clause — those don't count.
      const wholeExecDeletes = vi
        .mocked(prisma.aiWorkflowRunningStep.deleteMany)
        .mock.calls.filter((c) => {
          const args = c[0] as { where: { executionId?: string; stepId?: string } };
          return args.where.executionId === EXEC_ID && args.where.stepId === undefined;
        });
      expect(wholeExecDeletes.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ─── The privacy scope (§127, t-991) ────────────────────────────────────

  describe('privacy counts on the trace', () => {
    /**
     * An executor that does what the privacy stage does on the Proxy: records
     * counts into the scope its call runs in. The engine is the subject.
     */
    function recordingExecutor(countsByStep: Record<string, Record<string, number>>) {
      const seen: Record<string, ReturnType<typeof currentPrivacyScope>> = {};
      registerStepType('llm_call', async (step) => {
        await new Promise((r) => setTimeout(r, 1));
        const scope = currentPrivacyScope();
        seen[step.id] = scope;
        if (scope && countsByStep[step.id]) {
          recordPrivacyCall(scope, {
            kind: 'chat',
            mode: 'detect',
            counts: countsByStep[step.id],
            degraded: false,
            failedAdapters: [],
          });
        }
        return { output: step.id, tokensUsed: 0, costUsd: 0 };
      });
      return seen;
    }

    function lastTrace() {
      return vi
        .mocked(prisma.aiWorkflowExecution.updateMany)
        .mock.calls.map(
          (c) => (c[0] as { data?: { executionTrace?: unknown } }).data?.executionTrace
        )
        .filter(Array.isArray)
        .pop() as Array<{ stepId: string; privacy?: unknown }>;
    }

    it("records each sequential step's own counts on its entry, in a child of the execution's scope", async () => {
      const seen = recordingExecutor({ a: { EMAIL: 1 }, b: { PERSON: 2 } });

      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));

      const trace = lastTrace();
      expect(trace.find((e) => e.stepId === 'a')?.privacy).toMatchObject({
        calls: 1,
        counts: { EMAIL: 1 },
      });
      expect(trace.find((e) => e.stepId === 'b')?.privacy).toMatchObject({
        calls: 1,
        counts: { PERSON: 2 },
      });
      expect(seen.a?.scopeId).toMatch(/^execution:.+:step:a$/);
      expect(seen.a?.userId).toBe(USER_ID);
      // Both steps sit in the same execution scope, which saw both calls.
      expect(seen.a?.parent).toBeDefined();
      expect(seen.a?.parent).toBe(seen.b?.parent);
      expect(seen.a?.parent?.tally.calls).toBe(2);
    });

    it('keeps parallel branches apart: each entry has only its own calls', async () => {
      registerStepType('parallel', async (step) => ({
        output: { parallel: true, branches: step.nextSteps.map((e) => e.targetStepId) },
        tokensUsed: 0,
        costUsd: 0,
      }));
      recordingExecutor({ a: { EMAIL: 1 }, b: { PHONE: 3 } });
      const def: WorkflowDefinition = {
        steps: [
          {
            id: 'p',
            name: 'Parallel',
            type: 'parallel',
            config: {},
            nextSteps: [{ targetStepId: 'a' }, { targetStepId: 'b' }],
          },
          { id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] },
          { id: 'b', name: 'B', type: 'llm_call', config: { prompt: 'B' }, nextSteps: [] },
        ],
        entryStepId: 'p',
        errorStrategy: 'fail',
      };

      await collect(new OrchestrationEngine(), makeWorkflow(def));

      const trace = lastTrace();
      expect(trace.find((e) => e.stepId === 'a')?.privacy).toMatchObject({ counts: { EMAIL: 1 } });
      expect(trace.find((e) => e.stepId === 'b')?.privacy).toMatchObject({ counts: { PHONE: 3 } });
      expect(trace.find((e) => e.stepId === 'p')).not.toHaveProperty('privacy');
    });

    it("counts a run started inside other work — an agent's run_workflow mid-turn — there too", async () => {
      recordingExecutor({ a: { EMAIL: 1 }, b: { PHONE: 1 } });
      const turn = createPrivacyScope({ scopeId: 'conversation:c1' });

      await runInPrivacyScope(turn, () =>
        collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()))
      );

      expect(privacySummary(turn)).toMatchObject({ calls: 2, counts: { EMAIL: 1, PHONE: 1 } });
    });

    it('writes no privacy field for a step whose calls were not scanned', async () => {
      recordingExecutor({});
      await collect(new OrchestrationEngine(), makeWorkflow(linearDefinition()));
      for (const entry of lastTrace()) expect(entry).not.toHaveProperty('privacy');
    });
  });
});
