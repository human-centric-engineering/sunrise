/**
 * Tests for `RunWorkflowCapability`.
 *
 * Mocks prisma + the OrchestrationEngine + approval-tokens. The engine
 * mock is constructed per-test with a controllable async generator so
 * we can drive the capability through completed / paused / failed
 * paths without reaching into engine internals.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ExecutionEvent, WorkflowDefinition } from '@/types/orchestration';

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgentCapability: { findFirst: vi.fn() },
    aiWorkflow: { findFirst: vi.fn() },
    // Capability spawns a child execution and resolves the effective
    // cap via `resolveMaxCostPerExecution`. Default null = no org cap.
    aiOrchestrationSettings: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockEngineExecute =
  vi.fn<(arg: unknown, input: unknown, opts: unknown) => AsyncIterable<ExecutionEvent>>();

vi.mock('@/lib/orchestration/engine/orchestration-engine', () => ({
  OrchestrationEngine: class MockOrchestrationEngine {
    execute(...args: unknown[]): AsyncIterable<ExecutionEvent> {
      return mockEngineExecute(args[0], args[1], args[2]);
    }
  },
}));

vi.mock('@/lib/orchestration/approval-tokens', () => ({
  generateApprovalToken: vi.fn(
    (executionId: string, action: 'approve' | 'reject', expiresInMinutes?: number) => ({
      token: `mock-${action}-${executionId}-${expiresInMinutes ?? 'default'}`,
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    })
  ),
}));

const { prisma } = await import('@/lib/db/client');
const { RunWorkflowCapability } =
  await import('@/lib/orchestration/capabilities/built-in/run-workflow');

const findBinding = prisma.aiAgentCapability.findFirst as ReturnType<typeof vi.fn>;
const findWorkflow = prisma.aiWorkflow.findFirst as ReturnType<typeof vi.fn>;

const context = { userId: 'user-1', agentId: 'agent-1' };

function bindCustomConfig(config: unknown): void {
  findBinding.mockResolvedValue({ customConfig: config });
}

function noBinding(): void {
  findBinding.mockResolvedValue(null);
}

function existingWorkflow(
  slug: string,
  definition?: Partial<WorkflowDefinition>
): { id: string; slug: string; definition: WorkflowDefinition } {
  const fullDefinition: WorkflowDefinition = {
    entryStepId: 'step-1',
    errorStrategy: 'fail',
    steps: [
      {
        id: 'step-1',
        name: 'First step',
        type: 'human_approval',
        config: { prompt: 'Confirm this action' },
        nextSteps: [],
      },
    ],
    ...definition,
  };
  // The capability now resolves the definition from the published version
  // relation, not from a top-level workflowDefinition column.
  const row = {
    id: `wf-${slug}`,
    slug,
    // Required by the capability's cap resolver. Default null = no
    // workflow-level cap; tests that exercise the cap path can mutate.
    maxCostPerExecutionUsd: null,
    publishedVersion: { id: `wfv-${slug}`, snapshot: fullDefinition },
  };
  findWorkflow.mockResolvedValue(row);
  return { id: row.id, slug, definition: fullDefinition };
}

function workflowEvents(events: ExecutionEvent[]): void {
  mockEngineExecute.mockImplementation(async function* () {
    for (const e of events) yield e;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RunWorkflowCapability', () => {
  describe('args validation', () => {
    it('rejects missing workflowSlug', () => {
      const cap = new RunWorkflowCapability();
      expect(() => cap.validate({})).toThrow();
    });

    it('rejects empty workflowSlug', () => {
      const cap = new RunWorkflowCapability();
      expect(() => cap.validate({ workflowSlug: '' })).toThrow();
    });

    it('accepts a valid args object with optional input', () => {
      const cap = new RunWorkflowCapability();
      const args = cap.validate({ workflowSlug: 'refund-flow', input: { orderId: 'o1' } });
      expect(args.workflowSlug).toBe('refund-flow');
      expect(args.input).toEqual({ orderId: 'o1' });
    });
  });

  describe('customConfig handling', () => {
    it('fails closed (invalid_binding) when no customConfig is set', async () => {
      noBinding();
      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'x' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('invalid_binding');
    });

    it('fails closed (invalid_binding) when customConfig is malformed', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: 'not-an-array' });
      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'x' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('invalid_binding');
    });

    it('rejects (workflow_not_allowed) when slug is not in allowedWorkflowSlugs', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'something-else' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('workflow_not_allowed');
    });
  });

  describe('workflow lookup', () => {
    beforeEach(() => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
    });

    it('returns workflow_not_found when DB has no row', async () => {
      findWorkflow.mockResolvedValue(null);
      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('workflow_not_found');
    });

    it('returns workflow_malformed when the definition fails Zod', async () => {
      findWorkflow.mockResolvedValue({
        id: 'wf-1',
        slug: 'refund-flow',
        maxCostPerExecutionUsd: null,
        publishedVersion: {
          id: 'wfv-1',
          snapshot: { entryStepId: 'x' /* missing steps */ },
        },
      });
      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('workflow_malformed');
    });
  });

  describe('engine drain — intermediate events ignored', () => {
    it('ignores step_started/step_completed/budget_warning between workflow_started and the terminal event', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-noise', workflowId: 'wf-1' },
        { type: 'step_started', stepId: 'step-1', stepType: 'human_approval', label: 'Approve' },
        { type: 'budget_warning', usedUsd: 0.4, limitUsd: 0.5 },
        {
          type: 'approval_required',
          stepId: 'step-1',
          payload: { prompt: 'Approve?', timeoutMinutes: 60 },
        },
      ]);

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);
      expect(result.success).toBe(true);
      expect((result.data as { status: string }).status).toBe('pending_approval');
    });
  });

  describe('engine drain — completed', () => {
    it('returns status:completed with output and totals', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-1', workflowId: 'wf-1' },
        {
          type: 'workflow_completed',
          output: { refundId: 'r-99' },
          totalCostUsd: 0.0123,
          totalTokensUsed: 456,
        },
      ]);

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);

      expect(result.success).toBe(true);
      expect(result.skipFollowup).toBeUndefined();
      expect(result.data).toEqual({
        status: 'completed',
        executionId: 'exec-1',
        output: { refundId: 'r-99' },
        totalCostUsd: 0.0123,
        totalTokensUsed: 456,
      });
    });
  });

  describe('engine drain — paused (approval required)', () => {
    it('returns status:pending_approval with prompt + tokens, sets skipFollowup', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-2', workflowId: 'wf-1' },
        {
          type: 'approval_required',
          stepId: 'step-1',
          payload: { prompt: 'Refund £42.50?', timeoutMinutes: 30 },
        },
      ]);

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);

      expect(result.success).toBe(true);
      expect(result.skipFollowup).toBe(true);
      expect(result.data).toMatchObject({
        status: 'pending_approval',
        executionId: 'exec-2',
        stepId: 'step-1',
        prompt: 'Refund £42.50?',
        approveToken: 'mock-approve-exec-2-30',
        rejectToken: 'mock-reject-exec-2-30',
      });
    });

    it('falls back to step.config.prompt when payload prompt is missing', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow', {
        steps: [
          {
            id: 'step-1',
            name: 'First',
            type: 'human_approval',
            config: { prompt: 'Definition-level prompt' },
            nextSteps: [],
          },
        ],
      });
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-3', workflowId: 'wf-1' },
        {
          type: 'approval_required',
          stepId: 'step-1',
          payload: {}, // no prompt
        },
      ]);

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);

      expect(result.success).toBe(true);
      expect((result.data as { prompt: string }).prompt).toBe('Definition-level prompt');
    });
  });

  describe('engine drain — failed', () => {
    it('returns capability error workflow_failed when the engine yields workflow_failed', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-4', workflowId: 'wf-1' },
        { type: 'workflow_failed', error: 'Provider down', failedStepId: 'step-1' },
      ]);

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('workflow_failed');
      expect(result.error?.message).toContain('exec-4');
      expect(result.error?.message).toContain('step-1');
      expect(result.error?.message).toContain('Provider down');
    });
  });

  describe('engine error paths', () => {
    beforeEach(() => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
    });

    it('returns workflow_dispatch_failed when the engine throws mid-stream', async () => {
      mockEngineExecute.mockImplementation(async function* () {
        yield { type: 'workflow_started', executionId: 'exec-5', workflowId: 'wf-1' };
        throw new Error('boom');
      });

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('workflow_dispatch_failed');
      expect(result.error?.message).toContain('boom');
    });

    it('returns workflow_no_terminal when the engine drains without a terminal event', async () => {
      mockEngineExecute.mockImplementation(async function* () {
        yield { type: 'workflow_started', executionId: 'exec-6', workflowId: 'wf-1' };
        // no completed / failed / approval_required
      });

      const cap = new RunWorkflowCapability();
      const result = await cap.execute({ workflowSlug: 'refund-flow' }, context);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('workflow_no_terminal');
    });
  });

  describe('budget forwarding', () => {
    it('forwards defaultBudgetUsd to the engine when set', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'], defaultBudgetUsd: 1.5 });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-7', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute({ workflowSlug: 'refund-flow' }, context);

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.budgetLimitUsd).toBe(1.5);
    });

    it('omits budgetLimitUsd when defaultBudgetUsd is not set', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-8', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute({ workflowSlug: 'refund-flow' }, context);

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.budgetLimitUsd).toBeUndefined();
    });
  });

  describe('the child execution’s owner (#705, t-765)', () => {
    function completes(): void {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);
    }

    it('runs the child as the calling user', async () => {
      completes();

      await new RunWorkflowCapability().execute({ workflowSlug: 'refund-flow' }, context);

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.userId).toBe('user-1');
    });

    it('runs the child unowned for an embed visitor, who is not a User', async () => {
      // `AiWorkflowExecution.userId` is a FK to `user`. The owner ruled the
      // child runs unowned, as a scheduled run does, rather than being refused.
      completes();

      const result = await new RunWorkflowCapability().execute(
        { workflowSlug: 'refund-flow' },
        { userId: 'embed_deadbeefdeadbeef', agentId: 'agent-1' }
      );

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.userId).toBeNull();
      expect(result.success).toBe(true);
    });
  });

  describe('tool narrowing (t-1266)', () => {
    function completingRun(): void {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);
    }

    it('hands the chat turn’s person to the run it starts, with the workflow slug', async () => {
      completingRun();
      const person = {
        userId: 'embed_abc',
        embedVisitorId: 'embed_abc',
        conversationId: 'conv-1',
        contextType: 'order',
        contextId: 'o-9',
        scope: { module: 'billing' },
        startedBy: { agentId: 'agent-1', agentSlug: 'front-desk' },
      };

      const cap = new RunWorkflowCapability();
      await cap.execute({ workflowSlug: 'refund-flow' }, { ...context, toolNarrowing: person });

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.toolNarrowing).toEqual({ ...person, workflowSlug: 'refund-flow' });
    });

    it('starts an un-narrowed run when no chat turn started the call', async () => {
      completingRun();

      const cap = new RunWorkflowCapability();
      await cap.execute({ workflowSlug: 'refund-flow' }, context);

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts).not.toHaveProperty('toolNarrowing');
    });
  });

  describe('scope inheritance', () => {
    it("forwards the parent's scope into the child execution", async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute(
        { workflowSlug: 'refund-flow' },
        { ...context, scope: { projectId: 'proj-42' }, scopeIsAuthoritative: true }
      );

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.scope).toEqual({ projectId: 'proj-42' });
    });

    it("forwards the parent's cost tags into the child execution", async () => {
      // An evaluation whose subject workflow contains a `run_workflow` step
      // tagged the parent's rows and none of the child's. Unlike `scope`
      // above, this forwards wholesale — there is no authority to launder,
      // and each child executor spreads `stepId` last so the parent's cannot
      // misattribute a child row (#600).
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute(
        { workflowSlug: 'refund-flow' },
        { ...context, costLogMetadata: { evaluationRunId: 'run_7', role: 'subject' } }
      );

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.costLogMetadata).toEqual({ evaluationRunId: 'run_7', role: 'subject' });
    });

    it("strips the parent's stepId so it cannot land on a child row", async () => {
      // Every child EXECUTOR spreads `stepId` last and would overwrite it —
      // but `judge_call` hands the metadata to the chat handler, which writes
      // `metadata: request.costLogMetadata` verbatim with no merge and no
      // `stepId`. So a parent step id would survive into a cost row belonging
      // to a different execution. Stripped here rather than relied upon (#600).
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute(
        { workflowSlug: 'refund-flow' },
        {
          ...context,
          costLogMetadata: { evaluationRunId: 'run_7', stepId: 'parent_step' },
        }
      );

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts.costLogMetadata).toEqual({ evaluationRunId: 'run_7' });
      expect(opts.costLogMetadata).not.toHaveProperty('stepId');
    });

    it('omits cost tags when the parent carried only a stepId', async () => {
      // Nothing left after stripping, so the key is absent rather than `{}` —
      // an empty object would make every child row carry a meaningless tag.
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute(
        { workflowSlug: 'refund-flow' },
        { ...context, costLogMetadata: { stepId: 'parent_step' } }
      );

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts).not.toHaveProperty('costLogMetadata');
    });

    it('omits cost tags entirely when the parent has none', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-9', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute({ workflowSlug: 'refund-flow' }, context);

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts).not.toHaveProperty('costLogMetadata');
    });

    it('drops a scope the parent held only as a hint', async () => {
      // `ExecuteOptions` carries no authority field: the engine persists
      // `options.scope` onto `AiWorkflowExecution.scope`, and `createContext`
      // later reads that column back as authoritative by construction. Passing
      // a hint scope here would launder an untrusted consumer's
      // `ChatRequest.scope` into a durable, trusted column — and every
      // crash-resume would re-bless it. Dropping the value IS the guard; an
      // earlier version tried to forward a flag that `ExecuteOptions` discards.
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-11', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute(
        { workflowSlug: 'refund-flow' },
        { ...context, scope: { projectId: 'attacker-chosen' } }
      );

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts).not.toHaveProperty('scope');
    });

    it('omits scope from the child when the parent is unscoped', async () => {
      bindCustomConfig({ allowedWorkflowSlugs: ['refund-flow'] });
      existingWorkflow('refund-flow');
      workflowEvents([
        { type: 'workflow_started', executionId: 'exec-10', workflowId: 'wf-1' },
        { type: 'workflow_completed', output: null, totalCostUsd: 0, totalTokensUsed: 0 },
      ]);

      const cap = new RunWorkflowCapability();
      await cap.execute({ workflowSlug: 'refund-flow' }, context);

      const opts = mockEngineExecute.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(opts).not.toHaveProperty('scope');
    });
  });

  describe('redactProvenance', () => {
    it('declares processesPii=true', () => {
      expect(new RunWorkflowCapability().processesPii).toBe(true);
    });

    it('redacts the workflow input and keeps the slug verbatim', () => {
      const cap = new RunWorkflowCapability();
      const redacted = cap.redactProvenance(
        {
          workflowSlug: 'refund-flow',
          input: { customerEmail: 'alice@example.com', orderId: 'ord-99', amount: 5000 },
        },
        {
          success: true,
          data: {
            status: 'completed',
            executionId: 'exec-1',
            output: { refundId: 'rf_x' },
            totalCostUsd: 0.05,
            totalTokensUsed: 1234,
          },
        }
      );
      const safeArgs = redacted.args as { workflowSlug: string; input: string };
      expect(safeArgs.workflowSlug).toBe('refund-flow');
      expect(safeArgs.input).toBe('<redacted: workflow-input>');
    });

    it('redacts the workflow output in resultPreview but keeps executionId + totals', () => {
      const cap = new RunWorkflowCapability();
      const redacted = cap.redactProvenance(
        { workflowSlug: 'refund-flow' },
        {
          success: true,
          data: {
            status: 'completed',
            executionId: 'exec-1',
            output: { refundId: 'rf_x', customerEmail: 'alice@example.com' },
            totalCostUsd: 0.05,
            totalTokensUsed: 1234,
          },
        }
      );
      expect(redacted.resultPreview).toContain('"executionId":"exec-1"');
      expect(redacted.resultPreview).toContain('"totalCostUsd":0.05');
      expect(redacted.resultPreview).toContain('<redacted: workflow-output>');
      expect(redacted.resultPreview).not.toContain('alice@example.com');
      expect(redacted.resultPreview).not.toContain('rf_x');
    });

    it('passes pending_approval envelopes through (prompt/tokens are not PII)', () => {
      const cap = new RunWorkflowCapability();
      const redacted = cap.redactProvenance(
        { workflowSlug: 'refund-flow' },
        {
          success: true,
          data: {
            status: 'pending_approval',
            executionId: 'exec-1',
            stepId: 'step-2',
            prompt: 'Approve refund of $50?',
            expiresAt: '2026-05-18T08:00:00Z',
            approveToken: 'hmac-approve',
            rejectToken: 'hmac-reject',
          },
        }
      );
      expect(redacted.resultPreview).toContain('pending_approval');
      expect(redacted.resultPreview).toContain('hmac-approve');
    });

    it('passes failure envelopes through unchanged', () => {
      const cap = new RunWorkflowCapability();
      const redacted = cap.redactProvenance(
        { workflowSlug: 'refund-flow' },
        { success: false, error: { code: 'workflow_failed', message: 'step X failed' } }
      );
      expect(redacted.resultPreview).toContain('workflow_failed');
    });
  });
});
