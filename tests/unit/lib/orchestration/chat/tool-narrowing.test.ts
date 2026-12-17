/**
 * Tests for the tool-narrowing seam — a fork chooses which of an agent's tools
 * each person is offered in chat. A narrower only ever NARROWS, and every
 * failure fails closed (no tools), never open (every tool).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/app/tool-narrowers', () => ({
  initAppToolNarrowers: vi.fn(),
}));

const { logger } = await import('@/lib/logging');
const { initAppToolNarrowers } = await import('@/lib/app/tool-narrowers');
const {
  registerToolNarrower,
  narrowOfferedTools,
  __resetToolNarrowersForTests,
  TOOL_NARROWER_TIMEOUT_MS,
  narrowWorkflowStepTools,
  readPersistedToolNarrowing,
  narrowingPersonOf,
} = await import('@/lib/orchestration/chat/tool-narrowing');

const loggerError = logger.error as ReturnType<typeof vi.fn>;
const initMock = initAppToolNarrowers as ReturnType<typeof vi.fn>;

const defs = [{ name: 'search' }, { name: 'refund' }, { name: 'escalate' }];
const turn = { agentId: 'agent-1', agentSlug: 'helper', userId: 'u1', conversationId: 'c1' };

const names = (list: readonly { name: string }[]) => list.map((d) => d.name);

beforeEach(() => {
  vi.clearAllMocks();
  initMock.mockImplementation(() => {});
  __resetToolNarrowersForTests();
});

describe('narrowOfferedTools', () => {
  it('returns the same list when nothing is registered', async () => {
    const result = await narrowOfferedTools(defs, turn);

    expect(result).toBe(defs);
    expect(loggerError).not.toHaveBeenCalled();
  });

  it('keeps only the names the narrower returned, in the original order', async () => {
    registerToolNarrower('roles', () => ['escalate', 'search']);

    expect(names(await narrowOfferedTools(defs, turn))).toEqual(['search', 'escalate']);
  });

  it('hands the narrower the turn and the agent’s bound names', async () => {
    const narrower = vi.fn(() => ['search']);
    registerToolNarrower('roles', narrower);

    await narrowOfferedTools(defs, { ...turn, scope: { module: 'billing' } });

    expect(narrower).toHaveBeenCalledWith({
      ...turn,
      scope: { module: 'billing' },
      offered: ['search', 'refund', 'escalate'],
    });
  });

  it('drops a name the agent does not bind, so a narrower cannot grant a tool', async () => {
    registerToolNarrower('greedy', () => ['search', 'run_workflow']);

    expect(names(await narrowOfferedTools(defs, turn))).toEqual(['search']);
  });

  it('offers what every narrower kept when several are registered', async () => {
    registerToolNarrower('roles', () => ['search', 'refund']);
    registerToolNarrower('page', async () => ['refund', 'escalate']);

    expect(names(await narrowOfferedTools(defs, turn))).toEqual(['refund']);
  });

  it('replaces a narrower registered again under the same key', async () => {
    registerToolNarrower('roles', () => []);
    registerToolNarrower('roles', () => ['refund']);

    expect(names(await narrowOfferedTools(defs, turn))).toEqual(['refund']);
  });

  it('offers no tools and logs when a narrower throws', async () => {
    registerToolNarrower('fine', () => ['search', 'refund', 'escalate']);
    registerToolNarrower('broken', () => {
      throw new Error('role lookup failed');
    });

    expect(await narrowOfferedTools(defs, turn)).toEqual([]);
    expect(loggerError).toHaveBeenCalledWith(
      'tool-narrowing: narrower failed or timed out — offering no tools',
      expect.objectContaining({ narrowerKey: 'broken', error: 'role lookup failed' })
    );
  });

  it('offers no tools when a narrower rejects', async () => {
    registerToolNarrower('broken', () => Promise.reject(new Error('timeout')));

    expect(await narrowOfferedTools(defs, turn)).toEqual([]);
  });

  it('offers no tools and logs when a narrower never settles', async () => {
    vi.useFakeTimers();
    try {
      registerToolNarrower('fine', () => ['search']);
      registerToolNarrower('hung', () => new Promise<string[]>(() => {}));

      const pending = narrowOfferedTools(defs, turn);
      await vi.advanceTimersByTimeAsync(TOOL_NARROWER_TIMEOUT_MS);

      expect(await pending).toEqual([]);
      expect(loggerError).toHaveBeenCalledWith(
        'tool-narrowing: narrower failed or timed out — offering no tools',
        expect.objectContaining({
          narrowerKey: 'hung',
          error: `tool narrower 'hung' timed out after ${TOOL_NARROWER_TIMEOUT_MS} ms`,
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers no tools when a narrower returns something other than a name list', async () => {
    registerToolNarrower('wrong', () => 'search' as unknown as string[]);

    expect(await narrowOfferedTools(defs, turn)).toEqual([]);
    expect(loggerError).toHaveBeenCalledWith(
      'tool-narrowing: narrower returned something other than a name list',
      expect.objectContaining({ narrowerKey: 'wrong' })
    );
  });

  it('runs the fork init once, before the first turn', async () => {
    initMock.mockImplementation(() => registerToolNarrower('from-init', () => ['refund']));

    expect(names(await narrowOfferedTools(defs, turn))).toEqual(['refund']);
    await narrowOfferedTools(defs, turn);
    expect(initMock).toHaveBeenCalledTimes(1);
  });

  it('offers no tools on every turn after the fork init threw', async () => {
    // Rolling back to an empty registry would offer every bound tool — the
    // widening the fork registered a narrower to prevent.
    initMock.mockImplementation(() => {
      registerToolNarrower('partial', () => ['search', 'refund', 'escalate']);
      throw new Error('bad config');
    });

    expect(await narrowOfferedTools(defs, turn)).toEqual([]);
    expect(await narrowOfferedTools(defs, turn)).toEqual([]);
    expect(initMock).toHaveBeenCalledTimes(1);
    expect(loggerError).toHaveBeenCalledWith(
      'tool-narrowing: app init failed earlier — offering no tools',
      expect.objectContaining({ agentId: 'agent-1' })
    );
  });
});

describe('a workflow started from chat (t-1266)', () => {
  const run = {
    userId: 'u1',
    conversationId: 'c1',
    contextType: 'order',
    contextId: 'o-9',
    scope: { module: 'billing' },
    startedBy: { agentId: 'agent-chat', agentSlug: 'front-desk' },
    workflowSlug: 'refund-flow',
  };
  const step = { executionId: 'exec-1', stepId: 'lookup' };

  describe('narrowWorkflowStepTools', () => {
    it('returns the same list for a run not started from chat, without asking a narrower', async () => {
      const narrower = vi.fn(() => []);
      registerToolNarrower('roles', narrower);

      const result = await narrowWorkflowStepTools(defs, undefined, step);

      expect(result).toBe(defs);
      expect(narrower).not.toHaveBeenCalled();
    });

    it('asks the narrowers for the saved person, as the step agent, with the workflow set', async () => {
      const narrower = vi.fn(() => ['search']);
      registerToolNarrower('roles', narrower);

      const result = await narrowWorkflowStepTools(defs, run, {
        ...step,
        agent: { id: 'agent-step', slug: 'researcher' },
      });

      expect(names(result)).toEqual(['search']);
      expect(narrower).toHaveBeenCalledWith({
        agentId: 'agent-step',
        agentSlug: 'researcher',
        userId: 'u1',
        conversationId: 'c1',
        contextType: 'order',
        contextId: 'o-9',
        scope: { module: 'billing' },
        offered: ['search', 'refund', 'escalate'],
        workflow: { slug: 'refund-flow', executionId: 'exec-1', stepId: 'lookup' },
      });
    });

    it('asks as the agent that started the run when the step has no agent', async () => {
      const narrower = vi.fn(() => ['refund']);
      registerToolNarrower('roles', narrower);

      await narrowWorkflowStepTools([{ name: 'refund' }], run, step);

      expect(narrower).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'agent-chat', agentSlug: 'front-desk' })
      );
    });

    it('passes an embed visitor on as one', async () => {
      const narrower = vi.fn(() => ['search']);
      registerToolNarrower('roles', narrower);

      await narrowWorkflowStepTools(
        defs,
        { ...run, userId: 'embed_abc', embedVisitorId: 'embed_abc' },
        step
      );

      expect(narrower).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'embed_abc', embedVisitorId: 'embed_abc' })
      );
    });

    it('offers no tools and logs the step when a narrower throws', async () => {
      registerToolNarrower('roles', () => {
        throw new Error('role lookup down');
      });

      expect(await narrowWorkflowStepTools(defs, run, step)).toEqual([]);
      expect(loggerError).toHaveBeenCalledWith(
        expect.stringContaining('narrower failed'),
        expect.objectContaining({ executionId: 'exec-1', stepId: 'lookup' })
      );
    });

    it('offers no tools when the saved narrowing was unreadable, even with nothing registered', async () => {
      expect(await narrowWorkflowStepTools(defs, 'unreadable', step)).toEqual([]);
      expect(loggerError).toHaveBeenCalledWith(
        expect.stringContaining('unreadable'),
        expect.objectContaining({ executionId: 'exec-1', stepId: 'lookup' })
      );
    });
  });

  describe('readPersistedToolNarrowing', () => {
    it('reads no value as a run not started from chat', () => {
      expect(readPersistedToolNarrowing(null, 'exec-1')).toBeUndefined();
      expect(readPersistedToolNarrowing(undefined, 'exec-1')).toBeUndefined();
    });

    it('reads a saved value back as it was written', () => {
      expect(readPersistedToolNarrowing(JSON.parse(JSON.stringify(run)), 'exec-1')).toEqual(run);
    });

    it('reads a malformed value as unreadable and logs it, never as un-narrowed', () => {
      expect(readPersistedToolNarrowing({ userId: 'u1' }, 'exec-1')).toBe('unreadable');
      expect(readPersistedToolNarrowing({ ...run, extra: 1 }, 'exec-1')).toBe('unreadable');
      expect(readPersistedToolNarrowing('u1', 'exec-1')).toBe('unreadable');
      expect(loggerError).toHaveBeenCalledWith(
        expect.stringContaining('malformed'),
        expect.objectContaining({ executionId: 'exec-1' })
      );
    });
  });

  it('narrowingPersonOf leaves out the run’s slug and starting agent', () => {
    expect(narrowingPersonOf(run)).toEqual({
      userId: 'u1',
      conversationId: 'c1',
      contextType: 'order',
      contextId: 'o-9',
      scope: { module: 'billing' },
    });
  });
});
