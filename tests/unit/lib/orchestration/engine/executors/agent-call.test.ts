// @vitest-environment happy-dom

/**
 * Tests for `lib/orchestration/engine/executors/agent-call.ts`.
 *
 * Covers:
 *   - Happy path: valid agentSlug + message → output with content/tokens/cost
 *   - Missing agentSlug: throws ExecutorError('missing_agent_slug')
 *   - Missing message: throws ExecutorError('missing_message')
 *   - Agent not found: throws ExecutorError('agent_not_found')
 *   - Provider unavailable: throws ExecutorError('provider_unavailable')
 *   - LLM call failure: throws ExecutorError('agent_call_failed')
 *   - Tool use loop: dispatches capability, appends result, loops back
 *   - Tool skipFollowup: returns tool result as output
 *   - Message interpolation: {{input}} is resolved
 *   - Cost tracking: accumulates across multi-turn tool loops
 *
 * @see lib/orchestration/engine/executors/agent-call.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks (declared before imports) ────────────────────────────────────────

vi.mock('@/lib/orchestration/engine/executor-registry', () => ({
  registerStepType: vi.fn(),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: { findFirst: vi.fn() },
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@/lib/orchestration/llm/provider-manager', () => ({
  // The platform's key, never an org's own (§137).
  usesOrgOwnKey: () => false,
  getProviderWithFallbacks: vi.fn(),
}));

vi.mock('@/lib/orchestration/llm/agent-resolver', () => ({
  resolveAgentProviderAndModel: vi.fn(),
}));

// Routing for confidential content (§130 t-1038) is proved in its own tests;
// here it keeps the binding unless a test says otherwise.
vi.mock('@/lib/orchestration/llm/confidential-route', () => ({
  routeConfidentialTurn: vi.fn(async ({ binding }: { binding: unknown }) => ({
    kind: 'stay',
    binding,
    found: [],
  })),
}));

vi.mock('@/lib/orchestration/llm/cost-tracker', () => ({
  calculateCost: vi.fn(),
  logCost: vi.fn(),
}));

vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: vi.fn(),
}));

vi.mock('@/lib/orchestration/capabilities/registry', () => ({
  registerBuiltInCapabilities: vi.fn(),
  getCapabilityDefinitions: vi.fn(),
}));

vi.mock('@/lib/orchestration/hooks/registry', () => ({
  emitHookEvent: vi.fn(),
}));

vi.mock('@/lib/orchestration/capabilities/dispatcher', () => ({
  capabilityDispatcher: { dispatch: vi.fn() },
}));

vi.mock('@/lib/orchestration/engine/llm-runner', () => ({
  interpolatePrompt: vi.fn(),
}));

// ─── Imports (after mocks) ───────────────────────────────────────────────────

import { executeAgentCall } from '@/lib/orchestration/engine/executors/agent-call';
import { prisma } from '@/lib/db/client';
import { getProviderWithFallbacks } from '@/lib/orchestration/llm/provider-manager';
import { resolveAgentProviderAndModel } from '@/lib/orchestration/llm/agent-resolver';
import { calculateCost, logCost } from '@/lib/orchestration/llm/cost-tracker';
import { getCapabilityDefinitions } from '@/lib/orchestration/capabilities/registry';
import { capabilityDispatcher } from '@/lib/orchestration/capabilities/dispatcher';
import { interpolatePrompt } from '@/lib/orchestration/engine/llm-runner';
import { getOrchestrationSettings } from '@/lib/orchestration/settings';
import { routeConfidentialTurn } from '@/lib/orchestration/llm/confidential-route';
import type { TurnEntry, WorkflowStep } from '@/types/orchestration';
import type { ExecutionContext } from '@/lib/orchestration/engine/context';
import { MockTracer } from '@/tests/helpers/mock-tracer';
import { registerTracer, resetTracer } from '@/lib/orchestration/tracing/registry';
import { SPAN_AGENT_CALL_TURN } from '@/lib/orchestration/tracing/attributes';
import { createContext } from '@/lib/orchestration/engine/context';
import { logger } from '@/lib/logging';
import { ProviderCallRefusedError } from '@/lib/orchestration/llm/provider-eligibility';
import { turnEntriesSchema } from '@/lib/validations/orchestration';
import {
  createPrivacyScope,
  currentPrivacyScope,
  runInPrivacyScope,
} from '@/lib/orchestration/privacy/scope';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeCtx(overrides?: Partial<ExecutionContext>): ExecutionContext {
  return {
    executionId: 'exec_1',
    workflowId: 'wf_1',
    userId: 'user_1',
    inputData: { query: 'hello' },
    stepOutputs: {},
    variables: {},
    totalTokensUsed: 0,
    totalCostUsd: 0,
    defaultErrorStrategy: 'fail',
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      withContext: vi.fn().mockReturnThis(),
    } as unknown as ExecutionContext['logger'],
    ...overrides,
  };
}

function makeStep(configOverrides?: Record<string, unknown>): WorkflowStep {
  return {
    id: 'step1',
    name: 'Test Agent Call',
    type: 'agent_call',
    config: { agentSlug: 'summarizer', message: 'Summarize: {{input}}', ...configOverrides },
    nextSteps: [],
  };
}

const MOCK_AGENT = {
  id: 'agent_1',
  slug: 'summarizer',
  name: 'Summarizer',
  model: 'claude-sonnet-4-20250514',
  provider: 'anthropic',
  fallbackProviders: [],
  systemInstructions: 'You are a summarizer.',
  temperature: 0.3,
  maxTokens: 1000,
  reasoningEffort: null as 'minimal' | 'low' | 'medium' | 'high' | null,
  isActive: true,
};

const mockChat = vi.fn();
const mockProvider = { chat: mockChat };

function setupDefaultMocks(): void {
  vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(MOCK_AGENT as never);
  vi.mocked(resolveAgentProviderAndModel).mockImplementation(async (agent) => ({
    providerSlug: agent.provider || 'anthropic',
    model: agent.model || 'claude-sonnet-4-20250514',
    fallbacks: agent.fallbackProviders ?? [],
  }));
  vi.mocked(getProviderWithFallbacks).mockResolvedValue({
    provider: mockProvider as never,
    usedSlug: 'anthropic',
  });
  // Advertise the tools these tests have their models emit. #559 added the
  // advertised-set check the chat handler always had, so a model naming a tool
  // the agent was never granted is now refused — which is what an empty list
  // means. The fixtures were only ever green because nothing checked.
  vi.mocked(getCapabilityDefinitions).mockResolvedValue(
    ['search-knowledge', 'get-cost', 'search', 'cap'].map((name) => ({
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: {} },
    }))
  );
  vi.mocked(interpolatePrompt).mockReturnValue('Summarize: hello');
  vi.mocked(calculateCost).mockReturnValue({
    totalCostUsd: 0.01,
    isLocal: false,
    inputCostUsd: 0.004,
    outputCostUsd: 0.006,
  });
  vi.mocked(logCost).mockResolvedValue(undefined as never);
  vi.mocked(getOrchestrationSettings).mockResolvedValue({
    defaultMaxCostPerTurnUsd: null,
  } as never);
  mockChat.mockResolvedValue({
    content: 'Summary result',
    usage: { inputTokens: 100, outputTokens: 50 },
    finishReason: 'stop',
    model: 'claude-sonnet-4-20250514',
  });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('executeAgentCall', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('happy path: returns output, tokensUsed, costUsd', async () => {
    const result = await executeAgentCall(makeStep(), makeCtx());

    expect(result).toEqual({
      output: 'Summary result',
      tokensUsed: 150,
      costUsd: 0.01,
    });
  });

  it('pushes a telemetry entry per provider.chat() turn into ctx.stepTelemetry', async () => {
    const telemetry: import('@/types/orchestration').LlmTelemetryEntry[] = [];
    await executeAgentCall(makeStep(), makeCtx({ stepTelemetry: telemetry }));

    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]).toMatchObject({
      model: 'claude-sonnet-4-20250514',
      provider: 'anthropic',
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(telemetry[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('loads the agent by slug', async () => {
    await executeAgentCall(makeStep(), makeCtx());

    expect(prisma.aiAgent.findFirst).toHaveBeenCalledWith({
      where: { slug: 'summarizer', isActive: true },
      include: { profile: true },
    });
  });

  it("loads a platform slug's system instance only (§116 t-725)", async () => {
    // An org's own agent that took a platform slug before it was reserved must
    // not answer a workflow step in the platform agent's place.
    await executeAgentCall(makeStep({ agentSlug: 'eval-judge-relevance' }), makeCtx());

    expect(prisma.aiAgent.findFirst).toHaveBeenCalledWith({
      where: { slug: 'eval-judge-relevance', isActive: true, isSystem: true },
      include: { profile: true },
    });
  });

  describe('privacy scope (§127 t-1010)', () => {
    it("runs the agent's calls in a scope carrying its id, inside the step's", async () => {
      const step = createPrivacyScope({ scopeId: 'execution:exec_1:step:step1', orgId: 'org_1' });
      const seen: { agentId?: string; orgId?: string; parent?: unknown }[] = [];
      mockChat.mockImplementation(async () => {
        const s = currentPrivacyScope();
        seen.push({ agentId: s?.agentId, orgId: s?.orgId, parent: s?.parent });
        return { content: 'done', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' };
      });

      await runInPrivacyScope(step, () => executeAgentCall(makeStep(), makeCtx()));

      // What the stage hands the resolvers as `PolicyInput.agentId` and `orgId`.
      expect(seen).toEqual([{ agentId: MOCK_AGENT.id, orgId: 'org_1', parent: step }]);
      // The step's own scope is not bound to the agent.
      expect(step.agentId).toBeUndefined();
    });

    it('keeps two agents apart when an orchestrator runs them at once on one step scope', async () => {
      const step = createPrivacyScope({ scopeId: 'execution:exec_1:step:orch' });
      vi.mocked(prisma.aiAgent.findFirst).mockImplementation((async (query: {
        where: { slug: string };
      }) => ({ ...MOCK_AGENT, id: `agent_${query.where.slug}`, slug: query.where.slug })) as never);
      const seen = new Map<string, string | undefined>();
      mockChat.mockImplementation(async (messages: { content: string }[]) => {
        // Let the other delegation start before this one reads its scope.
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.set(messages[messages.length - 1].content, currentPrivacyScope()?.agentId);
        return { content: 'done', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' };
      });
      vi.mocked(interpolatePrompt).mockImplementation((template: string) => template);

      await runInPrivacyScope(step, () =>
        Promise.all([
          executeAgentCall(makeStep({ agentSlug: 'hr', message: 'to hr' }), makeCtx()),
          executeAgentCall(makeStep({ agentSlug: 'faq', message: 'to faq' }), makeCtx()),
        ])
      );

      expect(seen.get('to hr')).toBe('agent_hr');
      expect(seen.get('to faq')).toBe('agent_faq');
    });
  });

  it('passes system instructions as first message', async () => {
    await executeAgentCall(makeStep(), makeCtx());

    const messages = mockChat.mock.calls[0][0];
    // composeSections wraps systemInstructions in an `[Instructions]` block
    // (see lib/orchestration/agents/resolve-effective-prompt.ts:composeSections).
    expect(messages[0]).toEqual({
      role: 'system',
      content: '[Instructions]\nYou are a summarizer.',
    });
    expect(messages[1]).toEqual({ role: 'user', content: 'Summarize: hello' });
  });

  it('uses agent model and temperature in chat options', async () => {
    await executeAgentCall(makeStep(), makeCtx());

    const options = mockChat.mock.calls[0][1];
    expect(options.model).toBe('claude-sonnet-4-20250514');
    expect(options.temperature).toBe(0.3);
    expect(options.maxTokens).toBe(1000);
  });

  // ── reasoningEffort precedence ─────────────────────────────────────────
  //
  // Resolution order: step config > agent column > undefined. The same
  // resolved value is forwarded to provider.chat() AND recorded on the
  // telemetry requestParams snapshot, so the trace reflects what was
  // actually sent.

  it('reasoningEffort: uses the agent column when the step config does not set it', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      reasoningEffort: 'low',
    } as never);

    await executeAgentCall(makeStep(), makeCtx());

    expect(mockChat.mock.calls[0][1].reasoningEffort).toBe('low');
  });

  it('reasoningEffort: step config overrides the agent column when both are set', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      reasoningEffort: 'low',
    } as never);

    await executeAgentCall(makeStep({ reasoningEffort: 'high' }), makeCtx());

    expect(mockChat.mock.calls[0][1].reasoningEffort).toBe('high');
  });

  it('reasoningEffort: omits the field entirely when neither step nor agent sets it', async () => {
    // Default MOCK_AGENT has reasoningEffort: null and the step has none.
    await executeAgentCall(makeStep(), makeCtx());

    expect(mockChat.mock.calls[0][1].reasoningEffort).toBeUndefined();
  });

  it('reasoningEffort: step config beats the agent column in BOTH directions (high→low and low→high)', async () => {
    // Bidirectional sanity check — one direction (low→high) on its own
    // is consistent with "always pick the larger bucket"; the inverse
    // direction confirms the resolution is genuinely "step value wins"
    // and not some max() or precedence-by-magnitude.
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      reasoningEffort: 'high',
    } as never);
    await executeAgentCall(makeStep({ reasoningEffort: 'low' }), makeCtx());
    expect(mockChat.mock.calls[0][1].reasoningEffort).toBe('low');
  });

  it('interpolates the message template', async () => {
    const ctx = makeCtx();
    await executeAgentCall(makeStep(), ctx);

    expect(interpolatePrompt).toHaveBeenCalledWith('Summarize: {{input}}', ctx);
  });

  it('throws missing_agent_slug when agentSlug is undefined', async () => {
    await expect(
      executeAgentCall(makeStep({ agentSlug: undefined }), makeCtx())
    ).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'missing_agent_slug',
      stepId: 'step1',
    });
  });

  it('throws missing_agent_slug when agentSlug is empty', async () => {
    await expect(executeAgentCall(makeStep({ agentSlug: '' }), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'missing_agent_slug',
    });
  });

  it('throws missing_message when message is undefined', async () => {
    await expect(
      executeAgentCall(makeStep({ message: undefined }), makeCtx())
    ).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'missing_message',
    });
  });

  it('throws missing_message when message is empty', async () => {
    await expect(executeAgentCall(makeStep({ message: '' }), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'missing_message',
    });
  });

  it('throws agent_not_found when agent does not exist', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(null);

    await expect(executeAgentCall(makeStep(), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'agent_not_found',
    });
  });

  it('throws provider_unavailable when provider fails', async () => {
    vi.mocked(getProviderWithFallbacks).mockRejectedValue(new Error('No provider'));

    await expect(executeAgentCall(makeStep(), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'provider_unavailable',
    });
  });

  it('resolves empty agent provider/model via resolveAgentProviderAndModel before calling provider manager', async () => {
    // Regression: system-seeded agents (e.g. provider-model-auditor) ship with
    // empty provider/model strings that must be resolved from settings before
    // the executor touches the provider manager. Prior to the fix, the empty
    // slug was passed straight to getProviderWithFallbacks and threw
    // `Provider "" unavailable …`.
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      provider: '',
      model: '',
    } as never);
    vi.mocked(resolveAgentProviderAndModel).mockResolvedValue({
      providerSlug: 'openai',
      model: 'gpt-4o-mini',
      fallbacks: ['anthropic'],
      provenance: { task: 'chat', primary: 'primary', fallbacks: 'system' },
    });

    await executeAgentCall(makeStep(), makeCtx());

    expect(resolveAgentProviderAndModel).toHaveBeenCalled();
    // The binding's provenance travels with it, so the call-time gate tells the
    // eligibility rule the primary was auto-picked and the fallbacks are the fill.
    expect(getProviderWithFallbacks).toHaveBeenCalledWith('openai', ['anthropic'], {
      task: 'chat',
      primary: 'primary',
      fallbacks: 'system',
    });
    expect(mockChat.mock.calls[0][1].model).toBe('gpt-4o-mini');
  });

  it('throws agent_call_failed when chat throws', async () => {
    mockChat.mockRejectedValue(new Error('Rate limited'));

    await expect(executeAgentCall(makeStep(), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'agent_call_failed',
      message: 'Rate limited',
    });
  });

  it('codes a call-time gate refusal provider_not_permitted and does not retry it (§120 t-741)', async () => {
    mockChat.mockRejectedValue(new ProviderCallRefusedError('openai'));

    await expect(executeAgentCall(makeStep(), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'provider_not_permitted',
      retriable: false,
    });
  });

  it('carries partial tokens/cost on ExecutorError when a later turn fails', async () => {
    // Turn 1 succeeds and asks for a tool — its tokens/cost are real and
    // billed via AiCostLog. Turn 2 throws. Without partial-cost on the
    // ExecutorError, those billed tokens become invisible at the row level
    // and the trace header diverges from the per-call cost sub-table.
    mockChat
      .mockResolvedValueOnce({
        content: 'Let me search…',
        toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { q: 'x' } }],
        usage: { inputTokens: 100, outputTokens: 50 },
        finishReason: 'tool_use',
      })
      .mockRejectedValueOnce(new Error('Provider 503'));

    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: ['anything'] },
    });
    // calculateCost was set up with $0.01 per call in the test fixture.
    await expect(executeAgentCall(makeStep(), makeCtx())).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'agent_call_failed',
      tokensUsed: 150, // 100 + 50 from the successful first turn
      costUsd: 0.01, // single calculateCost call before the failure
    });
  });

  // ── #559: the advertised-set guard ────────────────────────────────────────
  //
  // `agent_call` dispatched whatever the model named, and a MISSING pivot row
  // synthesizes a default-ALLOW binding — so an injected knowledge document,
  // tool result or upstream step output naming any globally-registered slug
  // ran it unrestricted. #476 closed this on chat only.

  it('refuses a tool the agent was never advertised', async () => {
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search',
        description: 'search tool',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    mockChat.mockResolvedValueOnce({
      content: 'Let me use that...',
      toolCalls: [{ id: 'tc_1', name: 'apply_audit_changes', arguments: { x: 1 } }],
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'I could not use that tool.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    await executeAgentCall(makeStep(), makeCtx());

    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the whole point is that the un-granted capability never runs
  });

  it('emits the security hook so a fork sees workflow refusals too', async () => {
    // The chat handler emits this and the docs call it a security signal. A
    // subscriber would otherwise see chat refusals and be blind to workflow
    // ones — the more reachable surface, since the name can arrive in injected
    // content rather than from an admin.
    const { emitHookEvent } = await import('@/lib/orchestration/hooks/registry');
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search',
        description: 'search tool',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    mockChat.mockResolvedValueOnce({
      content: 'Let me use that...',
      toolCalls: [{ id: 'tc_1', name: 'apply_audit_changes', arguments: {} }],
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'Done.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    await executeAgentCall(makeStep(), makeCtx());

    // Assert the WHOLE payload, including the two workflow-side correlation
    // ids this PR documents in `hooks.md` and `hooks/types.ts`. Checking only
    // toolName/agentId/advertised left them free to be dropped, which would
    // make both of those documents wrong with the suite still green.
    expect(vi.mocked(emitHookEvent)).toHaveBeenCalledWith(
      'capability.refused_not_advertised',
      expect.objectContaining({
        executionId: 'exec_1',
        stepId: 'step1',
        agentId: 'agent_1',
        agentSlug: 'summarizer',
        userId: 'user_1',
        toolName: 'apply_audit_changes',
        advertised: ['search'],
      })
    );
  });

  it('feeds the refusal back as a tool result so the next turn is well-formed', async () => {
    // An assistant toolCall with no matching tool message makes the NEXT
    // provider call 400 — so the refusal has to travel as a result, not as a
    // dropped turn. The model then answers without the tool.
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search',
        description: 'search tool',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    mockChat.mockResolvedValueOnce({
      content: 'Let me use that...',
      toolCalls: [{ id: 'tc_1', name: 'apply_audit_changes', arguments: {} }],
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'Answered without it.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    const result = await executeAgentCall(makeStep(), makeCtx());

    const secondCallMessages = mockChat.mock.calls[1][0] as Array<{
      role: string;
      toolCallId?: string;
      content?: string;
    }>;
    const toolMessage = secondCallMessages.find((m) => m.role === 'tool');
    expect(toolMessage?.toolCallId).toBe('tc_1');
    expect(toolMessage?.content).toContain('tool_not_advertised');
    expect(result.output).toBe('Answered without it.');
  });

  it('replays the turn’s thinking blocks on the assistant message it appends', async () => {
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search',
        description: 'search tool',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    const reasoning = [{ type: 'thinking' as const, thinking: '', signature: 'sig-1' }];
    mockChat.mockResolvedValueOnce({
      content: '',
      toolCalls: [{ id: 'tc_1', name: 'apply_audit_changes', arguments: {} }],
      reasoning,
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-opus-5-5',
    });
    mockChat.mockResolvedValueOnce({
      content: 'Answered.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-opus-5-5',
    });

    await executeAgentCall(makeStep(), makeCtx());

    const secondCallMessages = mockChat.mock.calls[1][0] as Array<{
      role: string;
      reasoning?: unknown;
    }>;
    const assistant = secondCallMessages.find((m) => m.role === 'assistant');
    expect(assistant?.reasoning).toEqual(reasoning);
  });

  it('still dispatches a tool that IS advertised', async () => {
    // The guard rejects what was not granted, not everything.
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search',
        description: 'search tool',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    mockChat.mockResolvedValueOnce({
      content: 'Searching...',
      toolCalls: [{ id: 'tc_1', name: 'search', arguments: { q: 'x' } }],
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'Done.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await executeAgentCall(makeStep(), makeCtx());

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search',
      { q: 'x' },
      expect.objectContaining({ agentId: 'agent_1' })
    );
  });

  it('emits the hook once per name, not once per iteration', async () => {
    // The model is free to re-emit a refused name every iteration, and each
    // emission writes a delivery row plus an outbound POST per subscription.
    // Through an orchestrator (rounds x delegations x iterations) one poisoned
    // document would otherwise fan out to dozens.
    const { emitHookEvent } = await import('@/lib/orchestration/hooks/registry');
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search',
        description: 'search tool',
        parameters: { type: 'object', properties: {} },
      },
    ]);
    for (let i = 0; i < 3; i++) {
      mockChat.mockResolvedValueOnce({
        content: 'Trying again...',
        toolCalls: [{ id: `tc_${i}`, name: 'apply_audit_changes', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-20250514',
      });
    }
    mockChat.mockResolvedValueOnce({
      content: 'Gave up on it.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    await executeAgentCall(makeStep(), makeCtx());

    const refusalEmissions = vi
      .mocked(emitHookEvent)
      .mock.calls.filter(([type]) => type === 'capability.refused_not_advertised');
    expect(refusalEmissions).toHaveLength(1);
  });

  it('passes no tools to the provider when the agent has none', async () => {
    // The default fixture advertises four tools since #559, which removed the
    // only coverage of the empty case. A regression always sending `tools`
    // (and always stamping `toolCount` into the trace snapshot) would
    // otherwise stay green.
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([]);
    mockChat.mockResolvedValueOnce({
      content: 'No tools needed.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    await executeAgentCall(makeStep(), makeCtx());

    const options = mockChat.mock.calls[0][1] as Record<string, unknown>;
    expect(options.tools).toBeUndefined();
  });

  it('handles tool call loop: dispatches capability and loops back', async () => {
    // First call: model wants a tool
    mockChat.mockResolvedValueOnce({
      content: 'Let me search...',
      toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    // Second call: model completes
    mockChat.mockResolvedValueOnce({
      content: 'Based on the search: here is the summary.',
      usage: { inputTokens: 80, outputTokens: 60 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: ['relevant chunk'] },
    });

    const result = await executeAgentCall(makeStep(), makeCtx());

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search-knowledge',
      { query: 'test' },
      {
        userId: 'user_1',
        agentId: 'agent_1',
        // The execution link this executor used to omit. Its own LLM `logCost`
        // set it; only the capability dispatch beside it did not, so a tool an
        // agent invoked mid-workflow never appeared against the run (#600).
        workflowExecutionId: 'exec_1',
        stepId: 'step1',
        stepAttempt: 0,
        costLogMetadata: { stepId: 'step1' },
      }
    );
    expect(result.output).toBe('Based on the search: here is the summary.');
    expect(mockChat).toHaveBeenCalledTimes(2);

    // Second call should include tool result in messages
    const secondCallMessages = mockChat.mock.calls[1][0];
    const toolMessage = secondCallMessages.find((m: { role: string }) => m.role === 'tool');
    // Assert specific value directly — avoids a misleading TypeError if find() returns undefined
    expect(toolMessage?.toolCallId).toBe('tc_1');
  });

  it('forwards the run scope into capabilities dispatched during the tool loop', async () => {
    // A scoped workflow's agent_call must dispatch its tools scoped too —
    // otherwise the scope seam has a hole on the agent_call/orchestrator path.
    mockChat.mockResolvedValueOnce({
      content: 'Let me search...',
      toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'done.',
      usage: { inputTokens: 80, outputTokens: 60 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await executeAgentCall(makeStep(), makeCtx({ scope: { projectId: 'proj-42' } }));

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search-knowledge',
      { query: 'test' },
      {
        userId: 'user_1',
        agentId: 'agent_1',
        scope: { projectId: 'proj-42' },
        workflowExecutionId: 'exec_1',
        stepId: 'step1',
        stepAttempt: 0,
        costLogMetadata: { stepId: 'step1' },
      }
    );
  });

  it('tells a capability the agent dispatches which attempt of the step it runs in (#1143)', async () => {
    mockChat.mockResolvedValueOnce({
      content: 'Let me search...',
      toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'done.',
      usage: { inputTokens: 80, outputTokens: 60 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await executeAgentCall(makeStep(), makeCtx({ stepAttempt: 2, stepAttemptId: 'attempt-id-1' }));

    const [, , context] = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0];
    expect(context).toMatchObject({
      stepId: 'step1',
      stepAttempt: 2,
      stepAttemptId: 'attempt-id-1',
    });
  });

  it('links a capability an agent dispatches to the workflow execution', async () => {
    // The asymmetry #600 is about, pinned on its own rather than only as part
    // of a larger object: this executor's LLM cost row carried
    // `workflowExecutionId` while the capability dispatch beside it did not, so
    // the tool's spend recorded an agentId and a null execution link and never
    // showed against the run.
    mockChat
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
        usage: { inputTokens: 10, outputTokens: 5 },
      })
      .mockResolvedValueOnce({
        content: 'done',
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await executeAgentCall(makeStep({ agentId: 'agent_1' }), makeCtx());

    const [, , context] = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0];
    expect(context.workflowExecutionId).toBe('exec_1');
    expect(context.agentId).toBe('agent_1');
  });

  it('carries the run-level costLogMetadata into the tool dispatch', async () => {
    mockChat
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
        usage: { inputTokens: 10, outputTokens: 5 },
      })
      .mockResolvedValueOnce({
        content: 'done',
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await executeAgentCall(
      makeStep({ agentId: 'agent_1' }),
      makeCtx({ costLogMetadata: { evaluationRunId: 'run_7', role: 'subject' } })
    );

    const [, , context] = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0];
    expect(context.costLogMetadata).toEqual({
      evaluationRunId: 'run_7',
      role: 'subject',
      stepId: 'step1',
    });
  });

  it('forwards the authority a real ExecutionContext carries, not just the values', async () => {
    // The sibling of `tool-call.test.ts`'s end-to-end case, and it was missing:
    // `makeCtx` never sets `scopeIsAuthoritative`, so the test above exercises
    // only the hint branch. Nothing covered the authoritative one — a review
    // demonstrated that replacing this executor's forwarding with a dead
    // `platformScope` branch left 73 tests green, on the carrier `orchestrator`
    // also delegates through. That is the same "a hand-written fixture never
    // had the flag to drop" gap that shipped for an hour in #586.
    mockChat.mockResolvedValueOnce({
      content: '',
      toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'done.',
      usage: { inputTokens: 80, outputTokens: 60 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    const real = createContext({
      workflowId: 'wf_1',
      executionId: 'exec_1',
      userId: 'user_1',
      inputData: {},
      scope: { projectId: 'proj-42' },
      logger,
    });

    await executeAgentCall(makeStep(), { ...real, agentId: 'agent_1' } as typeof real);

    const [, , context] = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0];
    expect(context).toMatchObject({
      scope: { projectId: 'proj-42' },
      scopeIsAuthoritative: true,
    });
  });

  it('does not invent authority for a scope that arrived without it', async () => {
    // Same executor, one fact changed — so the case above turns on the
    // forwarding and not on a scope merely being present.
    mockChat.mockResolvedValueOnce({
      content: '',
      toolCalls: [{ id: 'tc_1', name: 'search-knowledge', arguments: { query: 'test' } }],
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'done.',
      usage: { inputTokens: 80, outputTokens: 60 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await executeAgentCall(makeStep(), makeCtx({ scope: { projectId: 'proj-42' } }));

    const [, , context] = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0];
    expect(context).toHaveProperty('scope');
    expect(context).not.toHaveProperty('scopeIsAuthoritative');
  });

  it('tool with skipFollowup returns tool result as output', async () => {
    mockChat.mockResolvedValueOnce({
      content: '',
      toolCalls: [{ id: 'tc_1', name: 'get-cost', arguments: {} }],
      usage: { inputTokens: 30, outputTokens: 10 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });

    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { estimatedCost: 0.05 },
      skipFollowup: true,
    });

    const result = await executeAgentCall(makeStep(), makeCtx());

    expect(mockChat).toHaveBeenCalledTimes(1);
    expect(result.output).toBe(JSON.stringify({ estimatedCost: 0.05 }));
  });

  it('accumulates cost across multiple tool loop turns', async () => {
    vi.mocked(calculateCost)
      .mockReturnValueOnce({
        totalCostUsd: 0.01,
        isLocal: false,
        inputCostUsd: 0.004,
        outputCostUsd: 0.006,
      })
      .mockReturnValueOnce({
        totalCostUsd: 0.02,
        isLocal: false,
        inputCostUsd: 0.008,
        outputCostUsd: 0.012,
      });

    mockChat.mockResolvedValueOnce({
      content: 'searching...',
      toolCalls: [{ id: 'tc_1', name: 'search', arguments: {} }],
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'Done.',
      usage: { inputTokens: 100, outputTokens: 60 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: {},
    });

    const result = await executeAgentCall(makeStep(), makeCtx());

    expect(result.tokensUsed).toBe(240); // 80 + 160
    expect(result.costUsd).toBe(0.03); // 0.01 + 0.02
  });

  it('respects maxToolIterations config', async () => {
    // Always return a tool call — should stop after 2 iterations
    mockChat.mockResolvedValue({
      content: 'looping...',
      toolCalls: [{ id: 'tc_1', name: 'search', arguments: {} }],
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });

    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: {},
    });

    const step = makeStep({ maxToolIterations: 2 });

    // Out of tool calls with the model still asking for one: the step fails
    // rather than passing the last tool request on as its output (#957).
    const error = await executeAgentCall(step, makeCtx()).catch((err: unknown) => err);

    expect(error).toMatchObject({
      name: 'ExecutorError',
      code: 'agent_call_tool_loop_cap',
      retriable: false,
      // Both turns were billed, so the trace and cost rollup carry them.
      tokensUsed: 30,
      costUsd: 0.02,
    });
    expect((error as Error).message).toContain('after 2 tool iteration(s)');
    // Should have called chat exactly 2 times (the loop cap)
    expect(mockChat).toHaveBeenCalledTimes(2);
  });

  it('returns the answer the model gives on its last allowed iteration', async () => {
    // Boundary: the cap counts model calls, so an answer on the final call
    // is a normal finish, not a cap failure.
    mockChat
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'search', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-20250514',
      })
      .mockResolvedValueOnce({
        content: 'final answer',
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    const result = await executeAgentCall(makeStep({ maxToolIterations: 2 }), makeCtx());

    expect(mockChat).toHaveBeenCalledTimes(2);
    expect(result.output).toBe('final answer');
  });

  it('fails without calling the model when maxToolIterations is 0', async () => {
    await expect(
      executeAgentCall(makeStep({ maxToolIterations: 0 }), makeCtx())
    ).rejects.toMatchObject({
      code: 'agent_call_tool_loop_cap',
      message: expect.stringContaining('maxToolIterations is 0'),
    });
    expect(mockChat).not.toHaveBeenCalled();
  });

  // ── per-turn cost cap (agent.maxCostPerTurnUsd / settings) ───────────────
  // The agent_call executor mirrors the chat streaming handler's per-turn
  // guard: once accumulated step cost crosses the cap, the tool loop
  // aborts with `agent_call_budget_exceeded_per_turn`. Resolution
  // precedence is agent column → org settings → uncapped.

  describe('per-turn cost cap enforcement', () => {
    function loopingChatResponse(): void {
      mockChat.mockResolvedValue({
        content: 'still looping...',
        toolCalls: [{ id: 'tc_x', name: 'search', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-20250514',
      });
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
        success: true,
        data: {},
      });
    }

    it('aborts with budget_exceeded_per_turn when the agent cap is breached', async () => {
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        maxCostPerTurnUsd: 0.015,
      } as never);
      // Each turn billed at $0.01 → cap (0.015) crosses on iteration 1
      // (totalCostUsd 0.02 > 0.015). Configure maxToolIterations high
      // enough that only the cap can stop the loop.
      loopingChatResponse();

      await expect(
        executeAgentCall(makeStep({ maxToolIterations: 5 }), makeCtx())
      ).rejects.toMatchObject({
        name: 'ExecutorError',
        code: 'agent_call_budget_exceeded_per_turn',
        retriable: false,
      });

      // Two iterations ran before the cap caught it (totalCostUsd
      // crossed 0.015 after the second turn's $0.01 was added).
      expect(mockChat).toHaveBeenCalledTimes(2);
    });

    it('carries partial tokens and cost on the cap-exceeded ExecutorError', async () => {
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        maxCostPerTurnUsd: 0.015,
      } as never);
      loopingChatResponse();

      try {
        await executeAgentCall(makeStep({ maxToolIterations: 5 }), makeCtx());
        // unreachable
        expect.fail('expected ExecutorError');
      } catch (err) {
        const error = err as Error & {
          code: string;
          tokensUsed: number;
          costUsd: number;
        };
        expect(error.code).toBe('agent_call_budget_exceeded_per_turn');
        // Two turns × 15 tokens = 30; two turns × $0.01 = $0.02
        expect(error.tokensUsed).toBe(30);
        expect(error.costUsd).toBeCloseTo(0.02, 5);
      }
    });

    it('falls back to org settings.defaultMaxCostPerTurnUsd when the agent has no cap', async () => {
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        maxCostPerTurnUsd: null,
      } as never);
      vi.mocked(getOrchestrationSettings).mockResolvedValue({
        defaultMaxCostPerTurnUsd: 0.015,
      } as never);
      loopingChatResponse();

      await expect(
        executeAgentCall(makeStep({ maxToolIterations: 5 }), makeCtx())
      ).rejects.toMatchObject({
        code: 'agent_call_budget_exceeded_per_turn',
      });
      expect(getOrchestrationSettings).toHaveBeenCalled();
    });

    it('skips the settings lookup when the agent sets its own cap', async () => {
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        maxCostPerTurnUsd: 0.015,
      } as never);
      loopingChatResponse();

      await expect(
        executeAgentCall(makeStep({ maxToolIterations: 5 }), makeCtx())
      ).rejects.toMatchObject({
        code: 'agent_call_budget_exceeded_per_turn',
      });
      // Agent cap short-circuits — no settings I/O.
      expect(getOrchestrationSettings).not.toHaveBeenCalled();
    });

    it('proceeds uncapped when settings lookup fails', async () => {
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        maxCostPerTurnUsd: null,
      } as never);
      vi.mocked(getOrchestrationSettings).mockRejectedValueOnce(new Error('db hiccup'));
      // Loop terminates by hitting maxToolIterations, not by cap.
      loopingChatResponse();

      // Uncapped, so only the iteration limit stops the loop — and it does,
      // with its own error rather than the cost cap's.
      await expect(
        executeAgentCall(makeStep({ maxToolIterations: 2 }), makeCtx())
      ).rejects.toMatchObject({ code: 'agent_call_tool_loop_cap' });

      expect(mockChat).toHaveBeenCalledTimes(2);
    });

    it('does not abort when accumulated cost stays under the cap', async () => {
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        maxCostPerTurnUsd: 1.0, // generous cap, well above the test's $0.01/turn cost
      } as never);
      // Normal happy-path response (no tool call → terminal turn).
      const result = await executeAgentCall(makeStep(), makeCtx());
      expect(result.output).toBe('Summary result');
      expect(result.costUsd).toBe(0.01);
    });
  });

  it('includes tool definitions when agent has capabilities', async () => {
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search-knowledge',
        description: 'Search the knowledge base',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ]);

    await executeAgentCall(makeStep(), makeCtx());

    const options = mockChat.mock.calls[0][1];
    expect(options.tools).toHaveLength(1);
    expect(options.tools[0].name).toBe('search-knowledge');
  });

  it('omits system message when agent has no systemInstructions', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      systemInstructions: null,
    } as never);

    await executeAgentCall(makeStep(), makeCtx());

    const messages = mockChat.mock.calls[0][0];
    expect(messages[0].role).toBe('user');
    expect(messages).toHaveLength(1);
  });

  it('logs cost for each LLM turn', async () => {
    await executeAgentCall(makeStep(), makeCtx());

    expect(logCost).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent_1',
        workflowExecutionId: 'exec_1',
        model: 'claude-sonnet-4-20250514',
        provider: 'anthropic',
        operation: 'chat',
        metadata: { stepId: 'step1', iteration: 0 },
      })
    );
  });

  it('prices the turn with its code execution runs and logs them on the cost row', async () => {
    const codeExecution = { runs: 2, billedSeconds: 300, usdPerHour: 0.05 };
    mockChat.mockResolvedValueOnce({
      content: 'Computed.',
      usage: { inputTokens: 100, outputTokens: 50, codeExecution },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    await executeAgentCall(makeStep(), makeCtx());

    expect(calculateCost).toHaveBeenCalledWith(
      'claude-sonnet-4-20250514',
      100,
      50,
      expect.objectContaining({ codeExecution })
    );
    expect(logCost).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 100, outputTokens: 50, codeExecution })
    );
  });

  it('logs no code execution on a turn that ran none', async () => {
    await executeAgentCall(makeStep(), makeCtx());

    expect(vi.mocked(logCost).mock.calls[0][0].codeExecution).toBeUndefined();
  });

  // ── agent_call_depth_exceeded ─────────────────────────────────────────────

  it('throws agent_call_depth_exceeded when depth >= MAX_AGENT_CALL_DEPTH (3)', async () => {
    // Arrange: depth is already at the maximum
    const ctx = makeCtx({ variables: { agentCallDepth: 3 } });
    // Act / Assert
    await expect(executeAgentCall(makeStep(), ctx)).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'agent_call_depth_exceeded',
      retriable: false,
    });
    // Agent should not even be loaded
    expect(prisma.aiAgent.findFirst).not.toHaveBeenCalled();
  });

  it('does NOT throw when depth is 2 (below maximum)', async () => {
    // Arrange: depth 2 is below the hard cap of 3
    const ctx = makeCtx({ variables: { agentCallDepth: 2 } });
    // Act / Assert: should proceed normally
    const result = await executeAgentCall(makeStep(), ctx);
    expect(result.output).toBe('Summary result');
  });

  // ── null temperature / maxTokens passthrough ──────────────────────────────

  it('omits temperature from chat options when agent temperature is null', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      temperature: null,
    } as never);

    await executeAgentCall(makeStep(), makeCtx());

    const options = mockChat.mock.calls[0][1];
    expect(options).not.toHaveProperty('temperature');
  });

  it('omits maxTokens from chat options when agent maxTokens is null', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
      ...MOCK_AGENT,
      maxTokens: null,
    } as never);

    await executeAgentCall(makeStep(), makeCtx());

    const options = mockChat.mock.calls[0][1];
    expect(options).not.toHaveProperty('maxTokens');
  });

  // ── multi-turn mode ──────────────────────────────────────────────────────

  it('multi-turn: returns structured output with response, turns, and history', async () => {
    // Arrange: single turn, no follow-up question in response
    mockChat.mockResolvedValue({
      content: 'Analysis complete.',
      usage: { inputTokens: 50, outputTokens: 30 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    const step = makeStep({ mode: 'multi-turn', maxTurns: 2 });
    // Act
    const result = await executeAgentCall(step, makeCtx());

    // Assert: output is the structured multi-turn object
    expect(typeof result.output).toBe('object');
    const output = result.output as { response: string; turns: number; history: unknown[] };
    expect(output.response).toBe('Analysis complete.');
    expect(output.turns).toBeGreaterThan(0);
    expect(Array.isArray(output.history)).toBe(true);
  });

  it('multi-turn: continues for another turn when response ends with a question', async () => {
    // Arrange: first response ends with '?', second does not
    mockChat
      .mockResolvedValueOnce({
        content: 'Could you provide more context?',
        usage: { inputTokens: 40, outputTokens: 20 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      })
      .mockResolvedValueOnce({
        content: 'Based on the context, here is the analysis.',
        usage: { inputTokens: 60, outputTokens: 40 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });

    const step = makeStep({ mode: 'multi-turn', maxTurns: 2 });
    const ctx = makeCtx({ stepOutputs: { step0: 'some prior output' } });
    // Act
    const result = await executeAgentCall(step, ctx);

    // Assert: two turns were run (chat called twice per turn)
    expect(mockChat.mock.calls.length).toBeGreaterThanOrEqual(2);
    const output = result.output as { response: string; turns: number };
    expect(output.turns).toBeGreaterThan(1);
    expect(output.response).toBe('Based on the context, here is the analysis.');
  });

  it('multi-turn: stops at maxTurns even if responses keep asking questions', async () => {
    // Arrange: always returns a question
    mockChat.mockResolvedValue({
      content: 'Can you clarify what you mean?',
      usage: { inputTokens: 30, outputTokens: 15 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });

    const step = makeStep({ mode: 'multi-turn', maxTurns: 2 });
    // Act
    const result = await executeAgentCall(step, makeCtx());

    const output = result.output as { turns: number };
    // maxTurns: 2: turn 0 appends assistant + followup user; turn 1 appends assistant.
    // history = [user(initial), assistant, user(followup), assistant] = 4 entries
    expect(output.turns).toBe(4);
  });

  it('multi-turn: accumulates tokens and cost across turns', async () => {
    vi.mocked(calculateCost)
      .mockReturnValueOnce({
        totalCostUsd: 0.01,
        isLocal: false,
        inputCostUsd: 0.004,
        outputCostUsd: 0.006,
      })
      .mockReturnValueOnce({
        totalCostUsd: 0.02,
        isLocal: false,
        inputCostUsd: 0.008,
        outputCostUsd: 0.012,
      });

    mockChat
      .mockResolvedValueOnce({
        content: 'Could you clarify?',
        usage: { inputTokens: 50, outputTokens: 20 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      })
      .mockResolvedValueOnce({
        content: 'Thank you for clarifying.',
        usage: { inputTokens: 80, outputTokens: 30 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });

    const step = makeStep({ mode: 'multi-turn', maxTurns: 2 });
    const ctx = makeCtx({ stepOutputs: { s: 'context' } });
    const result = await executeAgentCall(step, ctx);

    // Tokens from both chat calls should be summed
    expect(result.tokensUsed).toBe(180); // (50+20) + (80+30)
    expect(result.costUsd).toBe(0.03); // 0.01 + 0.02
  });

  // ── OTEL span emission per iteration ──────────────────────────────────────

  describe('OTEL span emission per iteration', () => {
    // Finding 6: Phase 2 wraps the per-iteration body in withSpan(SPAN_AGENT_CALL_TURN).
    // These tests verify the sentinel mechanism — the span count per iteration.

    const tracer = new MockTracer();

    beforeEach(() => {
      tracer.reset();
      registerTracer(tracer);
    });

    afterEach(() => {
      resetTracer();
    });

    it('1-turn no-tool response emits exactly 1 SPAN_AGENT_CALL_TURN span', async () => {
      // Arrange: single response with no tool calls — loop runs once and breaks
      mockChat.mockResolvedValue({
        content: 'Done.',
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });

      // Act
      await executeAgentCall(makeStep(), makeCtx());

      // Assert: exactly one turn span was emitted
      const turnSpans = tracer.spans.filter((s) => s.name === SPAN_AGENT_CALL_TURN);
      expect(turnSpans).toHaveLength(1);
    });

    it('2-turn tool-then-final response emits exactly 2 SPAN_AGENT_CALL_TURN spans', async () => {
      // Arrange: first call requests a tool, second completes
      mockChat
        .mockResolvedValueOnce({
          content: 'Thinking...',
          toolCalls: [{ id: 'tc_1', name: 'search', arguments: { q: 'x' } }],
          usage: { inputTokens: 50, outputTokens: 20 },
          finishReason: 'tool_use',
          model: 'claude-sonnet-4-20250514',
        })
        .mockResolvedValueOnce({
          content: 'Done.',
          usage: { inputTokens: 80, outputTokens: 40 },
          finishReason: 'stop',
          model: 'claude-sonnet-4-20250514',
        });

      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
        success: true,
        data: { result: 'found' },
      });

      // Act
      await executeAgentCall(makeStep(), makeCtx());

      // Assert: two turn spans — one per iteration
      const turnSpans = tracer.spans.filter((s) => s.name === SPAN_AGENT_CALL_TURN);
      expect(turnSpans).toHaveLength(2);
    });

    it('1-turn skipFollowup=true capability result emits exactly 1 SPAN_AGENT_CALL_TURN span', async () => {
      // Arrange: model calls a tool whose result has skipFollowup=true — loop breaks after first turn
      mockChat.mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'get-cost', arguments: {} }],
        usage: { inputTokens: 30, outputTokens: 10 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-20250514',
      });

      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
        success: true,
        data: { cost: 0.05 },
        skipFollowup: true, // sentinel: break without a second LLM turn
      });

      // Act
      await executeAgentCall(makeStep(), makeCtx());

      // Assert: only one span — skipFollowup caused 'break' before a second iteration
      const turnSpans = tracer.spans.filter((s) => s.name === SPAN_AGENT_CALL_TURN);
      expect(turnSpans).toHaveLength(1);
    });
  });

  it('multi-turn: outer-loop accumulator survives an inner-turn failure', async () => {
    // Outer turn 1 succeeds with a follow-up question (50+20 tokens, $0.01).
    // Outer turn 2's runSingleTurn throws on provider.chat. The thrown
    // ExecutorError must carry turn-1's partial cost on top of turn 2's
    // own partial — otherwise the row total would only show turn 2.
    mockChat
      .mockResolvedValueOnce({
        content: 'Could you provide more context?',
        usage: { inputTokens: 50, outputTokens: 20 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      })
      .mockRejectedValueOnce(new Error('Provider 503'));

    const step = makeStep({ mode: 'multi-turn', maxTurns: 2 });
    const ctx = makeCtx({ stepOutputs: { prior: 'value' } });

    await expect(executeAgentCall(step, ctx)).rejects.toMatchObject({
      name: 'ExecutorError',
      code: 'agent_call_failed',
      // turn 1 billed 70 tokens / $0.01 (default calculateCost). Turn 2 threw
      // before any successful chat() returned, so its partial is 0.
      tokensUsed: 70,
      costUsd: 0.01,
    });
  });

  it('multi-turn: an inner turn that runs out of tool calls fails the step', async () => {
    // Outer turn 1 answers with a follow-up question; outer turn 2 asks for a
    // tool on every call until the cap. The step fails with the cap rather
    // than returning turn 2's tool request as the conversation's last word
    // (#957), and carries turn 1's cost on top of turn 2's.
    mockChat
      .mockResolvedValueOnce({
        content: 'Could you provide more context?',
        usage: { inputTokens: 50, outputTokens: 20 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      })
      .mockResolvedValue({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'search', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-20250514',
      });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    const step = makeStep({ mode: 'multi-turn', maxTurns: 2, maxToolIterations: 2 });
    const ctx = makeCtx({ stepOutputs: { prior: 'value' } });

    const error = await executeAgentCall(step, ctx).catch((err: unknown) => err);

    expect(error).toMatchObject({
      name: 'ExecutorError',
      code: 'agent_call_tool_loop_cap',
      retriable: false,
      // turn 1: 70 tokens; turn 2: two calls × 15 tokens.
      tokensUsed: 100,
    });
    expect((error as { costUsd: number }).costUsd).toBeCloseTo(0.03, 6);
    expect(mockChat).toHaveBeenCalledTimes(3);
  });

  // ── Multi-turn checkpoint resume ─────────────────────────────────────────

  describe('multi-turn checkpoint resume', () => {
    // Nested beforeEach resets the LLM provider mock so each resume test
    // gets a clean call-count slate (gotcha #22 — module-mock defaults leak
    // across describe blocks when only vi.clearAllMocks() is in scope).
    beforeEach(() => {
      vi.mocked(mockChat).mockReset();
      // Re-apply a default resolved value so tests that don't set their own
      // still get a sensible LLM response.
      vi.mocked(mockChat).mockResolvedValue({
        content: 'Summary result',
        usage: { inputTokens: 100, outputTokens: 50 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });
      // Re-apply dispatcher default (no toolCalls path)
      vi.mocked(capabilityDispatcher.dispatch).mockReset();
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
        success: true,
        data: {},
      });
    });

    // ── Test 1: Single-turn fresh start with ctx.recordTurn set ────────────

    it('single-turn fresh start (no resumeTurns): recordTurn called with final-answer shape', async () => {
      // Arrange: single-turn mode, provider returns final answer (no tool calls).
      const recordTurn = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ recordTurn });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      const result = await executeAgentCall(step, ctx);

      // Assert: one recordTurn call with the final-answer shape (no toolCall field)
      expect(result.output).toBe('Summary result');
      expect(recordTurn).toHaveBeenCalledTimes(1);
      expect(recordTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'agent_call',
          phase: 'terminal',
          index: 0,
          assistantContent: 'Summary result',
          tokensUsed: 150,
          costUsd: 0.01,
        })
      );
      // Final-answer shape: phase 'terminal' AND no toolCall field — both
      // signal end-of-step to resume logic; assert both for defence in depth.
      expect(recordTurn.mock.calls[0][0]).not.toHaveProperty('toolCall');
    });

    // ── Test 2: Single-turn fresh start, NO ctx.recordTurn ─────────────────

    it('single-turn fresh start (no resumeTurns, no ctx.recordTurn): completes without crashing', async () => {
      // Arrange: ctx without recordTurn — the separate sentinel fn must never fire
      const sentinelFn = vi.fn();
      const ctx = makeCtx(); // no recordTurn property
      const step = makeStep({ mode: 'single-turn' });

      // Act
      const result = await executeAgentCall(step, ctx);

      // Assert: run completed successfully, sentinel was never called
      expect(result.output).toBe('Summary result');
      expect(sentinelFn).not.toHaveBeenCalled();
    });

    // ── Test 3: Resume with prior turns (last has toolCall) → rebuild ───────

    it('single-turn resume: lastPrior has toolCall → rebuilds conversation and continues', async () => {
      // Arrange: three prior iterations, each with a toolCall (not finalized)
      const priorTurns = [
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 0,
          assistantContent: 'a0',
          toolCall: { id: 't0', name: 'cap', arguments: {} },
          toolResult: { x: 1 },
          tokensUsed: 50,
          costUsd: 0.005,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 1,
          assistantContent: 'a1',
          toolCall: { id: 't1', name: 'cap', arguments: {} },
          toolResult: { x: 2 },
          tokensUsed: 60,
          costUsd: 0.006,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 2,
          assistantContent: 'a2',
          toolCall: { id: 't2', name: 'cap', arguments: {} },
          toolResult: { x: 3 },
          tokensUsed: 70,
          costUsd: 0.007,
        },
      ];

      // Mock provider to return a final (no-tool) answer on the resumed call
      vi.mocked(mockChat).mockResolvedValueOnce({
        content: 'Final answer after resume',
        usage: { inputTokens: 40, outputTokens: 20 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });
      vi.mocked(calculateCost).mockReturnValueOnce({
        totalCostUsd: 0.003,
        isLocal: false,
        inputCostUsd: 0.001,
        outputCostUsd: 0.002,
      });

      const ctx = makeCtx({ resumeTurns: priorTurns });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      const result = await executeAgentCall(step, ctx);

      // Assert: provider.chat called exactly once (one new iteration after rebuild)
      expect(mockChat).toHaveBeenCalledTimes(1);

      // Tokens accumulate: sum of prior turns + the resumed iteration's tokens
      // (inputTokens: 40 + outputTokens: 20 = 60 from the mockResolvedValueOnce above)
      const priorTokensTotal = priorTurns.reduce((s, t) => s + t.tokensUsed, 0); // 50+60+70=180
      const resumedIterationTokens = 40 + 20; // matches mockResolvedValueOnce usage
      expect(result.tokensUsed).toBe(priorTokensTotal + resumedIterationTokens);

      // logger.info fired with the resume message
      const { logger } = await import('@/lib/logging');
      expect(logger.info).toHaveBeenCalledWith(
        'agent_call: resuming single-turn from prior iterations',
        expect.objectContaining({ stepId: 'step1' })
      );
    });

    // ── Test 3b: thinking blocks survive the checkpoint into the resume ─────

    it('single-turn resume: replays the continuing turn’s thinking and web search blocks from the checkpoint', async () => {
      // Anthropic rejects a continued tool loop whose assistant turn lacks its
      // thinking blocks. Run 1 checkpoints a continuing turn; the checkpoint is
      // JSON-round-tripped and parsed as the resume path parses the running-step
      // row; run 2 resumes from it and must send the blocks back unchanged.
      vi.mocked(getCapabilityDefinitions).mockResolvedValue([
        { name: 'cap', description: 'cap', parameters: { type: 'object', properties: {} } },
      ]);
      const reasoning = [
        { type: 'thinking' as const, thinking: 'look it up', signature: 'sig-1' },
        { type: 'redacted_thinking' as const, data: 'opaque' },
        {
          type: 'server_tool_use' as const,
          id: 'srvtoolu_1',
          name: 'web_search' as const,
          input: { query: 'sunrise' },
        },
        {
          type: 'web_search_tool_result' as const,
          toolUseId: 'srvtoolu_1',
          results: [
            { url: 'https://a.example', title: 'A', encryptedContent: 'enc', pageAge: null },
          ],
        },
        {
          type: 'web_search_tool_result' as const,
          toolUseId: 'srvtoolu_2',
          results: [],
          errorCode: 'unavailable',
        },
      ];
      mockChat.mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'cap', arguments: {} }],
        reasoning,
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'tool_use',
        model: 'claude-opus-5-5',
      });
      const recordTurn = vi.fn().mockResolvedValue(undefined);
      await executeAgentCall(makeStep({ mode: 'single-turn' }), makeCtx({ recordTurn }));

      const recorded: unknown[] = recordTurn.mock.calls.map((c) => c[0]);
      const checkpoint = turnEntriesSchema.parse(
        JSON.parse(
          JSON.stringify(recorded.filter((t) => (t as { phase?: string }).phase === 'continuing'))
        )
      );
      expect(checkpoint).toHaveLength(1);

      mockChat.mockClear();
      await executeAgentCall(
        makeStep({ mode: 'single-turn' }),
        makeCtx({ resumeTurns: checkpoint })
      );

      expect(mockChat).toHaveBeenCalledTimes(1);
      const resumedMessages = mockChat.mock.calls[0][0] as Array<{
        role: string;
        toolCalls?: Array<{ id: string }>;
        reasoning?: unknown;
      }>;
      const continued = resumedMessages.find((m) => m.role === 'assistant');
      expect(continued?.toolCalls?.[0]?.id).toBe('tc_1');
      expect(continued?.reasoning).toEqual(reasoning);
    });

    it('holds the agent’s search limit across the tool loop and a resume', async () => {
      // The limit caps the step's reply; Anthropic counts its own per request.
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({
        ...MOCK_AGENT,
        providerTools: { webSearch: { maxUses: 3 } },
      } as never);
      mockChat.mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'tc_1', name: 'cap', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5, webSearchRequests: 2 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-6',
      });
      const recordTurn = vi.fn().mockResolvedValue(undefined);
      await executeAgentCall(makeStep({ mode: 'single-turn' }), makeCtx({ recordTurn }));

      expect(mockChat).toHaveBeenCalledTimes(2);
      expect(mockChat.mock.calls[0][1].providerTools).toEqual({ webSearch: { maxUses: 3 } });
      // The whole limit rides along for OpenAI, which caps each call with it (t-955).
      expect(mockChat.mock.calls[1][1].providerTools).toEqual({
        webSearch: { maxUses: 1, replyLimit: 3 },
      });

      const recorded: unknown[] = recordTurn.mock.calls.map((c) => c[0]);
      const checkpoint = turnEntriesSchema.parse(
        JSON.parse(
          JSON.stringify(recorded.filter((t) => (t as { phase?: string }).phase === 'continuing'))
        )
      );
      expect(checkpoint).toEqual([expect.objectContaining({ webSearchRequests: 2 })]);

      mockChat.mockClear();
      await executeAgentCall(
        makeStep({ mode: 'single-turn' }),
        makeCtx({ resumeTurns: checkpoint })
      );
      expect(mockChat.mock.calls[0][1].providerTools).toEqual({
        webSearch: { maxUses: 1, replyLimit: 3 },
      });
    });

    // ── Test 4: Resume short-circuit (lastPrior has NO toolCall) ───────────

    it('single-turn resume short-circuit: lastPrior has no toolCall → returns cached result, no LLM call', async () => {
      // Arrange: prior turns ending with a terminal entry (phase: 'terminal')
      const priorTurns = [
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 0,
          assistantContent: 'a0',
          toolCall: { id: 't0', name: 'cap', arguments: {} },
          toolResult: { x: 1 },
          tokensUsed: 50,
          costUsd: 0.005,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 1,
          assistantContent: 'a1',
          toolCall: { id: 't1', name: 'cap', arguments: {} },
          toolResult: { x: 2 },
          tokensUsed: 60,
          costUsd: 0.006,
        },
        // Final entry: phase 'terminal' → short-circuit on resume
        {
          kind: 'agent_call' as const,
          phase: 'terminal' as const,
          index: 2,
          assistantContent: 'final',
          tokensUsed: 70,
          costUsd: 0.007,
        },
      ];

      const ctx = makeCtx({ resumeTurns: priorTurns });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      const result = await executeAgentCall(step, ctx);

      // Assert: NO LLM call fired (gotcha #23 — prefer not.toHaveBeenCalled)
      expect(mockChat).not.toHaveBeenCalled();

      // Output is the last prior's assistantContent
      expect(result.output).toBe('final');
      // Tokens/cost = sum of all priors — derived from fixture to stay in sync
      const priorTokensTotal = priorTurns.reduce((s, t) => s + t.tokensUsed, 0);
      const priorCostTotal = priorTurns.reduce((s, t) => s + t.costUsd, 0);
      expect(result.tokensUsed).toBe(priorTokensTotal);
      expect(result.costUsd).toBeCloseTo(priorCostTotal);

      // logger.info fired with the short-circuit message
      const { logger } = await import('@/lib/logging');
      expect(logger.info).toHaveBeenCalledWith(
        'agent_call: resume short-circuit — prior attempt already finalized',
        expect.objectContaining({ stepId: 'step1' })
      );
    });

    // ── Test 4b: discriminator pin — phase, not toolCall-absence ───────────

    it('single-turn resume short-circuit narrows on phase=terminal even when stray toolCall is present (pins discriminator)', async () => {
      // Arrange — contrived fixture: phase 'terminal' AND a toolCall present.
      // This is type-illegal under AgentCallTurn, but a row written before
      // the discriminator split (or hand-edited) could produce it. The
      // executor MUST narrow on `phase === 'terminal'`, NOT on `!toolCall`.
      //
      // Anti-green-bar role: a regression to the old `if (!lastPrior.toolCall)`
      // discriminator would FAIL to short-circuit here (toolCall is truthy)
      // and would call the LLM. This test catches that regression even
      // though the visible behaviour (short-circuit on a terminal turn) is
      // unchanged. Every other resume-short-circuit test uses fixtures where
      // phase=terminal AND toolCall is absent — those don't distinguish
      // which discriminator the executor uses.
      //
      // The cast is necessary because TS rejects the contrived shape; that's
      // the type system doing its job. We bypass it once, deliberately, to
      // exercise the runtime check that backs the type-layer guarantee.
      const contrived = {
        kind: 'agent_call' as const,
        phase: 'terminal' as const,
        index: 0,
        assistantContent: 'cached final answer',
        toolCall: { id: 'stray', name: 'cap', arguments: {} },
        tokensUsed: 50,
        costUsd: 0.005,
      } as unknown as TurnEntry;

      const ctx = makeCtx({ resumeTurns: [contrived] });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      const result = await executeAgentCall(step, ctx);

      // Assert — short-circuit fired despite the stray toolCall: NO LLM call.
      // Under the old `!lastPrior.toolCall` check the executor would have
      // continued to runSingleTurn (mockChat would have been called).
      expect(mockChat).not.toHaveBeenCalled();
      expect(result.output).toBe('cached final answer');
      // Tokens/cost reflect only the cached prior — proves we returned the
      // cached result rather than running a new iteration.
      expect(result.tokensUsed).toBe(50);
      expect(result.costUsd).toBeCloseTo(0.005);
    });

    // ── Test 5: outerTurn-tagged entries excluded from single-turn resume ───

    it('single-turn resume filter: outerTurn-tagged entries excluded → treated as fresh start', async () => {
      // Arrange: priorTurns contains only a multi-turn entry (outerTurn set)
      const priorTurns = [
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 0,
          outerTurn: 0,
          assistantContent: 'mt_a0',
          toolCall: { id: 'mt_t0', name: 'cap', arguments: {} },
          toolResult: { x: 1 },
          tokensUsed: 50,
          costUsd: 0.005,
        },
      ];

      const { logger } = await import('@/lib/logging');
      vi.mocked(logger.info).mockClear();

      const ctx = makeCtx({ resumeTurns: priorTurns });
      const step = makeStep({ mode: 'single-turn' });

      // Act: fresh start — no single-turn prior entries found after filter
      await executeAgentCall(step, ctx);

      // Assert: resume logger.info messages were NOT fired (fresh start path)
      const resumeCalls = vi
        .mocked(logger.info)
        .mock.calls.filter(
          (call) => typeof call[0] === 'string' && call[0].startsWith('agent_call: resume')
        );
      expect(resumeCalls).toHaveLength(0);
    });

    // ── Test 6: non-agent_call kinds excluded from single-turn resume ───────

    it('single-turn resume filter: non-agent_call kind entries excluded → treated as fresh start', async () => {
      // Arrange: priorTurns contains only a reflect turn (different kind)
      const priorTurns = [
        {
          kind: 'reflect' as const,
          iteration: 0,
          draft: 'r',
          converged: false,
          tokensUsed: 99,
          costUsd: 0.099,
        },
      ];

      const ctx = makeCtx({ resumeTurns: priorTurns });
      const step = makeStep({ mode: 'single-turn' });

      // Act: fresh start
      await executeAgentCall(step, ctx);

      // Assert: provider.chat IS called (no short-circuit)
      expect(mockChat).toHaveBeenCalledTimes(1);

      // Tokens do NOT include the reflect turn's 99 tokens
      // (default mock returns inputTokens: 100, outputTokens: 50 = 150 total)
      const result2 = await executeAgentCall(step, makeCtx({ resumeTurns: priorTurns }));
      expect(result2.tokensUsed).toBe(150); // only from the single new LLM call, not 99+150
    });

    // ── Test 7: Multi-turn mode: recordTurn NEVER called ───────────────────

    it('multi-turn mode: recordTurn never called even when ctx.recordTurn is defined', async () => {
      // Arrange: configure for multi-turn mode with 1 turn, non-question response
      const recordTurn = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ recordTurn });
      const step = makeStep({ mode: 'multi-turn', maxTurns: 1 });

      // Act
      await executeAgentCall(step, ctx);

      // Assert: the executor deliberately does NOT pass recordTurn to runSingleTurn
      // in multi-turn mode — so recordTurn must never fire
      expect(recordTurn).not.toHaveBeenCalled();
    });

    // ── Test 8: recordTurn shape (continuing tool-iteration) ───────────────

    it('recordTurn shape (continuing tool-iteration): includes toolCall and toolResult', async () => {
      // Arrange: two iterations — first calls a tool, second gives final answer
      vi.mocked(mockChat)
        .mockResolvedValueOnce({
          content: 'thinking',
          toolCalls: [{ id: 'c1', name: 'cap', arguments: { q: 'x' } }],
          usage: { inputTokens: 40, outputTokens: 20 },
          finishReason: 'tool_use',
          model: 'claude-sonnet-4-20250514',
        })
        .mockResolvedValueOnce({
          content: 'final',
          usage: { inputTokens: 30, outputTokens: 15 },
          finishReason: 'stop',
          model: 'claude-sonnet-4-20250514',
        });

      const capResult = { success: true, data: { found: 'result' } };
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValueOnce(capResult);

      vi.mocked(calculateCost)
        .mockReturnValueOnce({
          totalCostUsd: 0.002,
          isLocal: false,
          inputCostUsd: 0.001,
          outputCostUsd: 0.001,
        })
        .mockReturnValueOnce({
          totalCostUsd: 0.0015,
          isLocal: false,
          inputCostUsd: 0.0007,
          outputCostUsd: 0.0008,
        });

      const recordTurn = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ recordTurn });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      await executeAgentCall(step, ctx);

      // Assert: first recordTurn call = continuing tool-iteration shape
      expect(recordTurn).toHaveBeenCalledTimes(2);
      const firstCall = recordTurn.mock.calls[0][0] as Record<string, unknown>;
      expect(firstCall).toMatchObject({
        kind: 'agent_call',
        phase: 'continuing',
        index: 0,
        assistantContent: 'thinking',
        toolCall: { id: 'c1', name: 'cap', arguments: { q: 'x' } },
        toolResult: capResult,
        tokensUsed: 60, // 40 + 20
        costUsd: 0.002,
      });
    });

    // ── Test 9: recordTurn shape (final no-tool-call answer) ───────────────

    it('recordTurn shape (final no-tool-call): no toolCall field present', async () => {
      // Arrange: single iteration, no tool calls returned
      const recordTurn = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ recordTurn });
      const step = makeStep({ mode: 'single-turn' });

      // Act: default mockChat returns no toolCalls
      await executeAgentCall(step, ctx);

      // Assert: one recordTurn call with no toolCall field
      expect(recordTurn).toHaveBeenCalledTimes(1);
      const call = recordTurn.mock.calls[0][0];
      expect(call).toMatchObject({
        kind: 'agent_call',
        phase: 'terminal',
        index: 0,
        assistantContent: 'Summary result',
        tokensUsed: 150,
        costUsd: 0.01,
      });
      // Absent-field assertion: no toolCall on terminal-phase turn
      expect(call).not.toHaveProperty('toolCall');
    });

    // ── Test 10: recordTurn shape (skipFollowup termination) ───────────────

    it('recordTurn shape (skipFollowup): synthesized assistantContent, no toolCall field', async () => {
      // Arrange: capability returns skipFollowup=true
      vi.mocked(mockChat).mockResolvedValueOnce({
        content: 'thinking',
        toolCalls: [{ id: 'c1', name: 'cap', arguments: {} }],
        usage: { inputTokens: 30, outputTokens: 10 },
        finishReason: 'tool_use',
        model: 'claude-sonnet-4-20250514',
      });

      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValueOnce({
        success: true,
        data: { result: 'foo' },
        skipFollowup: true,
      });

      vi.mocked(calculateCost).mockReturnValueOnce({
        totalCostUsd: 0.002,
        isLocal: false,
        inputCostUsd: 0.001,
        outputCostUsd: 0.001,
      });

      const recordTurn = vi.fn().mockResolvedValue(undefined);
      const ctx = makeCtx({ recordTurn });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      await executeAgentCall(step, ctx);

      // Assert: recordTurn called once with synthesized content from capResult.data
      expect(recordTurn).toHaveBeenCalledTimes(1);
      const call = recordTurn.mock.calls[0][0];
      expect(call).toMatchObject({
        kind: 'agent_call',
        phase: 'terminal',
        index: 0,
        assistantContent: JSON.stringify({ result: 'foo' }),
        tokensUsed: 40, // 30 + 10
        costUsd: 0.002,
      });
      // skipFollowup entries must NOT carry toolCall (terminal phase)
      expect(call).not.toHaveProperty('toolCall');
    });

    // ── Test 11: Conversation rebuild on resume ─────────────────────────────

    it('conversation rebuild on resume: messages include rebuilt assistant+tool pairs', async () => {
      // Arrange: three prior iterations each with a toolCall
      const priorTurns = [
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 0,
          assistantContent: 'a0',
          toolCall: { id: 't0', name: 'cap', arguments: {} },
          toolResult: { x: 1 },
          tokensUsed: 50,
          costUsd: 0.005,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 1,
          assistantContent: 'a1',
          toolCall: { id: 't1', name: 'cap', arguments: {} },
          toolResult: { x: 2 },
          tokensUsed: 60,
          costUsd: 0.006,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 2,
          assistantContent: 'a2',
          toolCall: { id: 't2', name: 'cap', arguments: {} },
          toolResult: { x: 3 },
          tokensUsed: 70,
          costUsd: 0.007,
        },
      ];

      // Mock final answer on the resumed call
      vi.mocked(mockChat).mockResolvedValueOnce({
        content: 'Final',
        usage: { inputTokens: 20, outputTokens: 10 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });

      const ctx = makeCtx({ resumeTurns: priorTurns });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      await executeAgentCall(step, ctx);

      // Assert: messages passed to provider.chat include initial messages +
      // 2 messages per prior turn (assistant + tool) = initialMessages.length + 6
      const messages = mockChat.mock.calls[0][0] as Array<{ role: string }>;

      // Initial messages = system + user = 2
      const initialCount = 2;
      expect(messages).toHaveLength(initialCount + 6);

      // Verify rebuilt assistant messages
      expect(messages[initialCount]).toEqual(
        expect.objectContaining({ role: 'assistant', content: 'a0' })
      );
      expect(messages[initialCount + 1]).toEqual(
        expect.objectContaining({ role: 'tool', toolCallId: 't0' })
      );
      expect(messages[initialCount + 2]).toEqual(
        expect.objectContaining({ role: 'assistant', content: 'a1' })
      );
      expect(messages[initialCount + 3]).toEqual(
        expect.objectContaining({ role: 'tool', toolCallId: 't1' })
      );
      expect(messages[initialCount + 4]).toEqual(
        expect.objectContaining({ role: 'assistant', content: 'a2' })
      );
      expect(messages[initialCount + 5]).toEqual(
        expect.objectContaining({ role: 'tool', toolCallId: 't2' })
      );
    });

    // ── Test 12: Resume + maxIterations exhausted ───────────────────────────

    it('resume + maxIterations exhausted: fails with the cap, no LLM call', async () => {
      // Arrange: priorTurns.length === maxToolIterations AND lastPrior has toolCall
      const maxToolIterations = 3;
      const priorTurns = [
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 0,
          assistantContent: 'a0',
          toolCall: { id: 't0', name: 'cap', arguments: {} },
          toolResult: { x: 1 },
          tokensUsed: 30,
          costUsd: 0.003,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 1,
          assistantContent: 'a1',
          toolCall: { id: 't1', name: 'cap', arguments: {} },
          toolResult: { x: 2 },
          tokensUsed: 30,
          costUsd: 0.003,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 2,
          assistantContent: 'a2',
          toolCall: { id: 't2', name: 'cap', arguments: {} },
          toolResult: { x: 3 },
          tokensUsed: 30,
          costUsd: 0.003,
        },
      ];

      const ctx = makeCtx({ resumeTurns: priorTurns });
      // maxToolIterations = 3 → startIteration (3) >= maxIterations (3) → loop doesn't run
      const step = makeStep({ mode: 'single-turn', maxToolIterations });

      // Act
      const error = await executeAgentCall(step, ctx).catch((err: unknown) => err);

      // Assert: no new LLM call (loop body never executes)
      expect(mockChat).not.toHaveBeenCalled();
      // The prior attempt ended on a tool request, so there is no answer to
      // return: the resumed step fails the way a fresh one would (#957),
      // carrying the prior attempt's billed totals.
      expect(error).toMatchObject({
        name: 'ExecutorError',
        code: 'agent_call_tool_loop_cap',
        retriable: false,
        tokensUsed: 90,
      });
      expect((error as { costUsd: number }).costUsd).toBeCloseTo(0.009, 6);
    });

    // ── Test 13: Tokens accumulate across resume ────────────────────────────

    it('tokens accumulate across resume: prior + new iteration sums correctly', async () => {
      // Arrange: two prior turns (both with toolCall), one new iteration
      const priorTurns = [
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 0,
          assistantContent: 'a0',
          toolCall: { id: 't0', name: 'cap', arguments: {} },
          toolResult: { x: 1 },
          tokensUsed: 30,
          costUsd: 0.003,
        },
        {
          kind: 'agent_call' as const,
          phase: 'continuing' as const,
          index: 1,
          assistantContent: 'a1',
          toolCall: { id: 't1', name: 'cap', arguments: {} },
          toolResult: { x: 2 },
          tokensUsed: 40,
          costUsd: 0.004,
        },
      ];

      // New iteration: 15 input + 10 output = 25 tokens, $0.0025
      vi.mocked(mockChat).mockResolvedValueOnce({
        content: 'Done after resume',
        usage: { inputTokens: 15, outputTokens: 10 },
        finishReason: 'stop',
        model: 'claude-sonnet-4-20250514',
      });
      vi.mocked(calculateCost).mockReturnValueOnce({
        totalCostUsd: 0.0025,
        isLocal: false,
        inputCostUsd: 0.001,
        outputCostUsd: 0.0015,
      });

      const ctx = makeCtx({ resumeTurns: priorTurns });
      const step = makeStep({ mode: 'single-turn' });

      // Act
      const result = await executeAgentCall(step, ctx);

      // Derive expected totals from fixtures so assertion stays in sync if fixture values change
      const priorTokensTotal = priorTurns.reduce((s, t) => s + t.tokensUsed, 0); // 30+40=70
      const newIterationTokens = 15 + 10; // matches mockResolvedValueOnce usage above (inputTokens: 15 + outputTokens: 10)
      const priorCostTotal = priorTurns.reduce((s, t) => s + t.costUsd, 0); // 0.003+0.004=0.007
      const newIterationCost = 0.0025; // matches mockReturnValueOnce totalCostUsd above
      expect(result.tokensUsed).toBe(priorTokensTotal + newIterationTokens);
      expect(result.costUsd).toBeCloseTo(priorCostTotal + newIterationCost);
    });
  });
});

describe('executeAgentCall — the model for confidential messages (§130 t-1038)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDefaultMocks();
  });

  it('answers on the binding routing moved it to, routed on what the step sends', async () => {
    const provenance = {
      task: 'chat' as const,
      primary: 'explicit' as const,
      fallbacks: 'explicit' as const,
    };
    let scopedTo: string | undefined;
    vi.mocked(routeConfidentialTurn).mockImplementationOnce(async () => {
      scopedTo = currentPrivacyScope()?.agentId;
      return {
        kind: 'move',
        binding: { providerSlug: 'ollama-local', model: 'llama3.1:8b', fallbacks: [], provenance },
        to: 'local',
        found: ['personal'],
      };
    });

    await executeAgentCall(makeStep(), makeCtx());

    expect(routeConfidentialTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({ providerSlug: 'anthropic' }),
        messages: [
          { role: 'system', content: '[Instructions]\nYou are a summarizer.' },
          { role: 'user', content: 'Summarize: hello' },
        ],
      })
    );
    // In the agent's own privacy scope, so its policy decides.
    expect(scopedTo).toBe('agent_1');
    expect(getProviderWithFallbacks).toHaveBeenCalledWith('ollama-local', [], provenance);
    expect(mockChat.mock.calls[0][1]).toMatchObject({ model: 'llama3.1:8b' });
  });
});

describe('executeAgentCall in a run started from chat (t-1266)', () => {
  const run = {
    userId: 'user_1',
    conversationId: 'conv_1',
    contextType: 'order',
    contextId: 'o-9',
    startedBy: { agentId: 'agent_chat', agentSlug: 'front-desk' },
    workflowSlug: 'refund-flow',
  };

  async function narrowing() {
    return import('@/lib/orchestration/chat/tool-narrowing');
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    setupDefaultMocks();
    (await narrowing()).__resetToolNarrowersForTests();
    vi.mocked(getCapabilityDefinitions).mockResolvedValue(
      ['search', 'refund'].map((name) => ({
        name,
        description: `${name} tool`,
        parameters: { type: 'object', properties: {} },
      }))
    );
  });

  function modelCalls(toolName: string): void {
    mockChat.mockResolvedValueOnce({
      content: '',
      toolCalls: [{ id: 'tc_1', name: toolName, arguments: {} }],
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'tool_use',
      model: 'claude-sonnet-4-20250514',
    });
    mockChat.mockResolvedValueOnce({
      content: 'Done.',
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: 'stop',
      model: 'claude-sonnet-4-20250514',
    });
  }

  it('offers the model only the tools the narrowers keep for the person who started the run', async () => {
    const narrower = vi.fn(() => ['search']);
    (await narrowing()).registerToolNarrower('roles', narrower);

    await executeAgentCall(makeStep(), makeCtx({ toolNarrowing: run }));

    const options = mockChat.mock.calls[0][1] as { tools: Array<{ name: string }> };
    expect(options.tools.map((t) => t.name)).toEqual(['search']);
    // Asked for the chat turn's person, as this step's agent, with the workflow set.
    expect(narrower).toHaveBeenCalledWith({
      agentId: 'agent_1',
      agentSlug: 'summarizer',
      userId: 'user_1',
      conversationId: 'conv_1',
      contextType: 'order',
      contextId: 'o-9',
      offered: ['search', 'refund'],
      workflow: { slug: 'refund-flow', executionId: 'exec_1', stepId: 'step1' },
    });
  });

  it('refuses at dispatch a narrowed-out tool the model calls anyway', async () => {
    (await narrowing()).registerToolNarrower('roles', () => ['search']);
    modelCalls('refund');

    await executeAgentCall(makeStep(), makeCtx({ toolNarrowing: run }));

    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
    const secondCall = mockChat.mock.calls[1][0] as Array<{ role: string; content?: string }>;
    expect(secondCall.find((m) => m.role === 'tool')?.content).toContain('tool_not_advertised');
  });

  it('gives the step no tools, and logs an error, when a narrower fails', async () => {
    (await narrowing()).registerToolNarrower('roles', () => {
      throw new Error('role lookup down');
    });
    modelCalls('search');

    await executeAgentCall(makeStep(), makeCtx({ toolNarrowing: run }));

    expect((mockChat.mock.calls[0][1] as { tools?: unknown }).tools).toBeUndefined();
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('narrower failed'),
      expect.objectContaining({ executionId: 'exec_1', stepId: 'step1' })
    );
  });

  it('hands the person on with this agent as the starter, so a run_workflow it calls is narrowed', async () => {
    (await narrowing()).registerToolNarrower('roles', (req) => req.offered);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });
    modelCalls('search');

    await executeAgentCall(makeStep(), makeCtx({ toolNarrowing: run }));

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search',
      {},
      expect.objectContaining({
        toolNarrowing: {
          userId: 'user_1',
          conversationId: 'conv_1',
          contextType: 'order',
          contextId: 'o-9',
          startedBy: { agentId: 'agent_1', agentSlug: 'summarizer' },
        },
      })
    );
  });

  it('leaves a run not started from chat unchanged: full list, no narrower asked', async () => {
    const narrower = vi.fn(() => []);
    (await narrowing()).registerToolNarrower('roles', narrower);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });
    modelCalls('refund');

    await executeAgentCall(makeStep(), makeCtx());

    const options = mockChat.mock.calls[0][1] as { tools: Array<{ name: string }> };
    expect(options.tools.map((t) => t.name)).toEqual(['search', 'refund']);
    expect(narrower).not.toHaveBeenCalled();
    const dispatchCtx = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0]?.[2];
    expect(dispatchCtx).not.toHaveProperty('toolNarrowing');
  });
});
