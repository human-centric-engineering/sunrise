/**
 * A workflow execution and the prepaid balance (§144 t-1216): whether the
 * engine runs an execution as admitted work, which the balance never stops.
 * A resumed execution and one started inside admitted work are admitted; a
 * new one is admitted when `mayStartWork` allows it; at rest no balance is read.
 *
 * @see lib/orchestration/engine/orchestration-engine.ts — `admissionFor`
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

vi.mock('@/lib/billing/balance/gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/gate')>()),
  prepaidCharging: vi.fn(() => null),
  balanceShortfall: vi.fn(async () => null),
}));

import { OrchestrationEngine } from '@/lib/orchestration/engine/orchestration-engine';
import {
  __resetRegistryForTests,
  registerStepType,
} from '@/lib/orchestration/engine/executor-registry';
import { claimLease, startHeartbeat } from '@/lib/orchestration/engine/lease';
import {
  balanceShortfall,
  isAdmittedWork,
  prepaidCharging,
  withAdmittedWork,
} from '@/lib/billing/balance/gate';
import { prisma } from '@/lib/db/client';
import type { WorkflowDefinition } from '@/types/orchestration';

const definition: WorkflowDefinition = {
  steps: [{ id: 'a', name: 'A', type: 'llm_call', config: { prompt: 'A' }, nextSteps: [] }],
  entryStepId: 'a',
  errorStrategy: 'fail',
};

const ROW = {
  id: 'exec_test',
  workflowId: 'wf_test',
  userId: 'u1',
  status: 'running',
  inputData: {},
  executionTrace: [],
  totalTokensUsed: 0,
  totalCostUsd: 0,
  defaultErrorStrategy: 'fail',
  budgetLimitUsd: null,
  currentStep: null,
  scope: null,
  startedAt: new Date(),
  completedAt: null,
  outputData: null,
  errorMessage: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

/** Run the workflow and answer whether its step ran as admitted work. */
async function stepWasAdmitted(options: { resumeFromExecutionId?: string } = {}): Promise<boolean> {
  let seen: boolean | null = null;
  registerStepType('llm_call', async () => {
    seen = isAdmittedWork();
    return { output: 'x', tokensUsed: 1, costUsd: 0 };
  });
  for await (const _event of new OrchestrationEngine().execute(
    { id: 'wf_test', definition },
    {},
    { userId: 'u1', ...options }
  )) {
    // drain
  }
  if (seen === null) throw new Error('the step did not run');
  return seen;
}

const prepaid = { way: 'prepaid_unit' } as unknown as ReturnType<typeof prepaidCharging>;

beforeEach(() => {
  vi.clearAllMocks();
  __resetRegistryForTests();
  vi.mocked(prepaidCharging).mockImplementation(() => null);
  vi.mocked(balanceShortfall).mockResolvedValue(null);
  vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue(ROW as never);
  vi.mocked(prisma.aiWorkflowExecution.create).mockResolvedValue(ROW as never);
  vi.mocked(prisma.aiWorkflowExecution.updateMany).mockResolvedValue({ count: 1 });
  vi.mocked(claimLease).mockResolvedValue('lease-token-test');
  vi.mocked(startHeartbeat).mockReturnValue(vi.fn());
});

afterEach(() => {
  __resetRegistryForTests();
});

describe('a workflow execution’s admission (§144 t-1216)', () => {
  const SHORT = { balanceMicros: 0n, reserveMicros: 5_000_000n };

  it('admits every execution at rest, asking nothing', async () => {
    expect(await stepWasAdmitted()).toBe(true);
    expect(balanceShortfall).not.toHaveBeenCalled();
  });

  it('admits a new execution the balance allows', async () => {
    vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
    expect(await stepWasAdmitted()).toBe(true);
    expect(balanceShortfall).toHaveBeenCalledTimes(1);
  });

  it('refuses to start a new execution below the reserve, before any row is made', async () => {
    vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
    vi.mocked(balanceShortfall).mockResolvedValue(SHORT);
    await expect(stepWasAdmitted()).rejects.toMatchObject({
      cap: 'balance',
      code: 'balance_too_low',
    });
    expect(prisma.aiWorkflowExecution.create).not.toHaveBeenCalled();
  });

  it('logs the refusal and tells it as a terminal event before throwing (t-1243)', async () => {
    vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
    vi.mocked(balanceShortfall).mockResolvedValue(SHORT);
    const events: unknown[] = [];
    await expect(
      (async () => {
        for await (const event of new OrchestrationEngine().execute(
          { id: 'wf_test', definition },
          {},
          { userId: 'u1' }
        )) {
          events.push(event);
        }
      })()
    ).rejects.toMatchObject({ cap: 'balance' });
    expect(events).toEqual([
      { type: 'workflow_failed', error: expect.stringContaining('prepaid balance') },
    ]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('refused before it started'),
      expect.objectContaining({ cap: 'balance', code: 'balance_too_low' })
    );
  });

  it('refuses the first run of a pending row a schedule or trigger made, which did nothing yet', async () => {
    vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
    vi.mocked(balanceShortfall).mockResolvedValue(SHORT);
    vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
      ...ROW,
      status: 'pending',
      executionTrace: [],
    } as never);
    await expect(stepWasAdmitted({ resumeFromExecutionId: 'exec_test' })).rejects.toMatchObject({
      cap: 'balance',
    });
  });

  it.each([
    ['running', []],
    ['paused_for_approval', [{ stepId: 'x' }]],
    // An approval or a retried step sets the row to pending; it has done work.
    ['pending', [{ stepId: 'x' }]],
  ])(
    'admits a resumed %s execution that did work without asking the balance',
    async (status, executionTrace) => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      vi.mocked(balanceShortfall).mockResolvedValue(SHORT);
      vi.mocked(prisma.aiWorkflowExecution.findUnique).mockResolvedValue({
        ...ROW,
        status,
        executionTrace,
      } as never);
      expect(await stepWasAdmitted({ resumeFromExecutionId: 'exec_test' })).toBe(true);
    }
  );

  it('belongs to the admitted work it starts in, without asking', async () => {
    vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
    expect(await withAdmittedWork(() => stepWasAdmitted())).toBe(true);
    expect(balanceShortfall).not.toHaveBeenCalled();
  });
});
