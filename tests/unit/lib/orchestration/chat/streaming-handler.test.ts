/**
 * Tests for StreamingChatHandler / streamChat
 *
 * Covers: agent lookup, budget gating, conversation create/load, context
 * building, happy-path streaming, tool call round-trips, skipFollowup
 * short-circuit, tool loop cap, error surfacing, AbortSignal threading,
 * cost logging, and message persistence.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { Prisma as PrismaValues } from '@prisma/client';
import { assertNoAttachmentPersistence } from '@/tests/helpers/no-attachment-persistence';
import {
  attachment as makeAttachment,
  DOCX_MEDIA_TYPE,
  makeDocx,
  makePdf,
  TINY_PNG,
} from '@/tests/helpers/attachment-files';

// ---------------------------------------------------------------------------
// Module mocks — hoisted before dynamic imports
// ---------------------------------------------------------------------------

// The agent read's REPEATABLE READ wrapper is proved in agent-versioning's
// own tests; here it runs the read against the client directly.
vi.mock('@/lib/orchestration/agents/agent-versioning', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/orchestration/agents/agent-versioning')>();
  return {
    ...actual,
    readAgentConsistently: vi.fn((db: unknown, read: (tx: unknown) => unknown) => read(db)),
  };
});

vi.mock('@/lib/db/client', () => ({
  prisma: {
    // `touchAgentLastActive` (called from `createNewConversation`) does
    // a fire-and-forget `aiAgent.update`. Stubbed so the bump is silent.
    aiAgent: {
      findFirst: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      // The agent's own privacy settings, read by the policy resolver when a
      // turn is routed for confidential content (§130 t-1038): none set.
      findUnique: vi.fn(async () => null),
    },
    org: { findUnique: vi.fn(async () => null) },
    aiConversation: {
      findFirst: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    aiMessage: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
    // Leaving a privacy-refused turn out of history (t-1014) writes its rows
    // in one transaction.
    $transaction: vi.fn((writes: Promise<unknown>[]) => Promise.all(writes)),
    // A memory a refusal under `block` found details in is deleted (t-1018).
    aiUserMemory: { findMany: vi.fn(), deleteMany: vi.fn() },
    aiOrchestrationSettings: { findUnique: vi.fn() },
    aiEvaluationLog: { findFirst: vi.fn(), create: vi.fn() },
    aiEvaluationSession: { findFirst: vi.fn() },
    aiWorkflowExecution: { findUnique: vi.fn() },
    // The model-registry hydrate the resolver runs before the turn (#813),
    // and whether the model for confidential messages is still usable before
    // a turn moves to it (t-1038).
    aiProviderModel: { findMany: vi.fn(), findUnique: vi.fn() },
    aiProviderConfig: { findUnique: vi.fn() },
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withContext: vi.fn().mockReturnValue({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

vi.mock('@/lib/orchestration/llm/model-registry', () => ({
  getModel: vi.fn().mockReturnValue(null),
  registerModels: vi.fn(),
}));

vi.mock('@/lib/orchestration/llm/provider-manager', () => {
  const getProvider = vi.fn();
  return {
    getProvider,
    getProviderWithFallbacks: vi.fn(),
    assertModelSupportsAttachments: vi.fn(),
    // Paid unless a test says otherwise (§110 t-788).
    isLocalProvider: vi.fn(async () => false),
    // Nothing is ticked trusted unless a test says so (§130).
    isTrustedProvider: vi.fn(async () => false),
    // The platform's key unless a test says otherwise (§137).
    providerUsesOrgOwnKey: vi.fn(async () => false),
    usesOrgOwnKey: vi.fn(() => false),
    // Mid-stream failover fetches through this (§120 t-744). By default it
    // delegates to `getProvider` with a closed breaker keyed on the slug, so
    // the failover tests keep asserting on `getProvider`.
    getProviderIfBreakerClosed: vi.fn(async (slug: string, context?: unknown) => ({
      provider: (await getProvider(slug, context)) as unknown,
      breakerKey: slug,
    })),
  };
});

vi.mock('@/lib/orchestration/llm/circuit-breaker', () => ({
  getBreaker: vi.fn(() => ({
    recordSuccess: vi.fn(),
    recordFailure: vi.fn(),
    canAttempt: vi.fn(() => true),
    state: 'closed',
  })),
  resetAllBreakers: vi.fn(),
}));

vi.mock('@/lib/orchestration/chat/input-guard', () => ({
  scanForInjection: vi.fn(() => ({ flagged: false, patterns: [] })),
}));

// The prepaid balance (§144 t-1216): off unless a test turns it on. The rest
// of the module (admission) is real, so a test can ask whether a call ran as
// admitted work.
vi.mock('@/lib/billing/balance/gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/gate')>()),
  prepaidCharging: vi.fn(() => null),
  balanceShortfall: vi.fn(async () => null),
  unratedModel: vi.fn(async () => null),
}));

vi.mock('@/lib/orchestration/llm/cost-tracker', () => ({
  checkBudget: vi.fn(),
  calculateCost: vi.fn(() => ({
    inputCostUsd: 0.01,
    outputCostUsd: 0.02,
    totalCostUsd: 0.03,
    isLocal: false,
  })),
  logCost: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/orchestration/llm/budget-mutex', () => ({
  withAgentBudgetLock: vi.fn((_id: string, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('@/lib/orchestration/capabilities/dispatcher', () => ({
  // `getHandler` is consulted by `buildToolCallTrace` to apply each
  // capability's `redactProvenance()` before persistence. Tests don't
  // exercise overrides directly, so returning `undefined` falls through
  // to the default passthrough preview formatter — identical to the
  // pre-redactor behavior these tests originally asserted against.
  capabilityDispatcher: {
    dispatch: vi.fn(),
    getHandler: vi.fn().mockReturnValue(undefined),
  },
}));

/**
 * Every tool name these tests make the model emit.
 *
 * The handler refuses any tool call whose name is not in the agent's ADVERTISED
 * set (`getCapabilityDefinitions`), because dispatching a name the agent was
 * never granted is a privilege-escalation path — a missing `AiAgentCapability`
 * row synthesizes a default-ALLOW binding in the dispatcher.
 *
 * These suites exercise dispatch mechanics rather than authorization, so the
 * fixture has to advertise what they dispatch. That is also simply more
 * realistic than the `[]` it used to return: a real agent that calls
 * `search_knowledge_base` necessarily has it advertised. Authorization itself
 * is covered by the dedicated "unadvertised tool" tests below, which override
 * this mock.
 */
const ADVERTISED_TEST_TOOLS = [
  'admin_action',
  'bad_tool',
  'broken_tool',
  'do_thing',
  'error_tool',
  'failing',
  'flaky_tool',
  'get_weather',
  'good_tool',
  'hang_tool',
  'lookup_order',
  'loop_tool',
  'mock',
  'one_tool',
  'run_workflow',
  'search',
  'search_knowledge_base',
  'silent_tool',
  'some_tool',
  'tool_a',
  'tool_alpha',
  'tool_b',
  'tool_beta',
  'tool_x',
].map((name) => ({
  name,
  description: `Test capability ${name}`,
  parameters: { type: 'object', properties: {} },
}));

vi.mock('@/lib/orchestration/capabilities/registry', () => ({
  registerBuiltInCapabilities: vi.fn(),
  getCapabilityDefinitions: vi.fn(),
}));

vi.mock('@/lib/orchestration/chat/context-builder', () => ({
  buildContext: vi.fn(),
  invalidateContext: vi.fn(),
  clearContextCache: vi.fn(),
}));

vi.mock('@/lib/orchestration/chat/output-guard', () => ({
  scanOutput: vi.fn(() => ({ flagged: false, topicMatches: [], builtInMatches: [] })),
  scanCitations: vi.fn(() => ({ flagged: false, underCited: false, hallucinatedMarkers: [] })),
}));

vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: vi.fn(() =>
    Promise.resolve({
      inputGuardMode: 'log_only',
      outputGuardMode: 'log_only',
      citationGuardMode: 'log_only',
    })
  ),
}));

vi.mock('@/lib/orchestration/webhooks/dispatcher', () => ({
  dispatchWebhookEvent: vi.fn(),
}));

// Display-name resolvers used by the budget_exceeded webhook path —
// stub so the test doesn't reach for a real Prisma client.
vi.mock('@/lib/orchestration/webhooks/payload-context', () => ({
  resolveUserDisplayName: vi.fn().mockResolvedValue(undefined),
  resolveWorkflowDisplay: vi.fn().mockResolvedValue({}),
  resolveAgentDisplay: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/lib/orchestration/chat/message-embedder', () => ({
  queueMessageEmbedding: vi.fn(),
}));

vi.mock('@/lib/orchestration/hooks/registry', () => ({
  emitHookEvent: vi.fn(),
}));

// `importOriginal` so `isPlaceholderSummary` stays REAL. Hand-stubbing it would
// let the stub drift from the predicate the handler actually depends on to
// recognise a pre-#654 `[Summary unavailable …]` row.
vi.mock('@/lib/orchestration/chat/summarizer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/chat/summarizer')>()),
  summarizeMessages: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Dynamic imports (after mocks)
// ---------------------------------------------------------------------------

const { prisma } = await import('@/lib/db/client');
const { logger } = await import('@/lib/logging');
const {
  getProviderWithFallbacks,
  getProvider,
  assertModelSupportsAttachments,
  getProviderIfBreakerClosed,
  isLocalProvider,
  providerUsesOrgOwnKey,
  usesOrgOwnKey,
} = await import('@/lib/orchestration/llm/provider-manager');
const { calculateCost, checkBudget, logCost } =
  await import('@/lib/orchestration/llm/cost-tracker');
const { capabilityDispatcher } = await import('@/lib/orchestration/capabilities/dispatcher');
// Registry mocks are established via vi.mock above; capture getCapabilityDefinitions
// so forced-retrieval tests can make search_knowledge_base appear in the tool set.
const { getCapabilityDefinitions } = await import('@/lib/orchestration/capabilities/registry');
const { buildContext, invalidateContext } =
  await import('@/lib/orchestration/chat/context-builder');
const { emitHookEvent } = await import('@/lib/orchestration/hooks/registry');
const { streamChat, CONFIDENTIAL_NOTES } =
  await import('@/lib/orchestration/chat/streaming-handler');
const { readAgentConsistently } = await import('@/lib/orchestration/agents/agent-versioning');
const { CostOperation } = await import('@/types/orchestration');
const { getBreaker } = await import('@/lib/orchestration/llm/circuit-breaker');
const { ProviderError } = await import('@/lib/orchestration/llm/provider');
const { SpendCapExceededError, assertWithinSpendCaps } =
  await import('@/lib/orchestration/llm/spend-caps');
const { ProviderCallRefusedError } = await import('@/lib/orchestration/llm/provider-eligibility');
const { PrivacyRefusedError } = await import('@/lib/orchestration/llm/privacy-stage');
const { getUserFacingError } = await import('@/lib/orchestration/chat/error-messages');
const { prepaidCharging, balanceShortfall, isAdmittedWork, unratedModel, withAdmittedWork } =
  await import('@/lib/billing/balance/gate');
const {
  createPrivacyScope,
  currentPrivacyScope,
  privacySummary,
  recordConfidentialDecision,
  recordPrivacyCall,
  recordPrivacySensitivity,
  runInPrivacyScope,
} = await import('@/lib/orchestration/privacy/scope');
const { scanForInjection } = await import('@/lib/orchestration/chat/input-guard');
const { registerGuardFloorContributor, __resetGuardFloorContributorsForTests } =
  await import('@/lib/orchestration/chat/guard-floor');
const { registerGuardEventContributor, __resetGuardEventContributorsForTests } =
  await import('@/lib/orchestration/chat/guard-events');
const { registerToolNarrower, __resetToolNarrowersForTests } =
  await import('@/lib/orchestration/chat/tool-narrowing');
const { scanOutput, scanCitations } = await import('@/lib/orchestration/chat/output-guard');
const { getOrchestrationSettings } = await import('@/lib/orchestration/settings');
const { summarizeMessages } = await import('@/lib/orchestration/chat/summarizer');
const { queueMessageEmbedding } = await import('@/lib/orchestration/chat/message-embedder');
const { withAgentBudgetLock } = await import('@/lib/orchestration/llm/budget-mutex');
const { dispatchWebhookEvent } = await import('@/lib/orchestration/webhooks/dispatcher');
// Ensure the model-registry mock is loaded (module itself is used by source via vi.mock above)
const { getModel } = await import('@/lib/orchestration/llm/model-registry');
const { __resetForTests: resetModelHydrate } =
  await import('@/lib/orchestration/llm/model-registry-db-hydrate');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** Build a mock provider whose chatStream yields a different script per turn. */
function mockProvider(scripts: unknown[][]) {
  let turn = 0;
  return {
    name: 'mock',
    isLocal: false,
    chat: vi.fn(),
    embed: vi.fn(),
    listModels: vi.fn(),
    testConnection: vi.fn(),
    chatStream: vi.fn(async function* () {
      const chunks = scripts[turn] ?? [];
      turn++;
      for (const c of chunks) yield c;
    }),
  };
}

function makeAgent(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'agent-1',
    slug: 'helper',
    name: 'Helper',
    description: 'test',
    systemInstructions: 'You are helpful.',
    systemInstructionsHistory: [],
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
    providerConfig: null,
    temperature: 0.7,
    maxTokens: 4096,
    monthlyBudgetUsd: null,
    metadata: null,
    isActive: true,
    createdBy: 'u1',
    createdAt: new Date(),
    updatedAt: new Date(),
    // Latest-version include from loadAgent; empty = no version history.
    versions: [],
    ...overrides,
  };
}

function makeConversation(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'conv-1',
    userId: 'u1',
    agentId: 'agent-1',
    title: 'hi',
    contextType: null,
    contextId: null,
    metadata: null,
    isActive: true,
    summary: null,
    summaryUpToMessageId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'msg-1',
    conversationId: 'conv-1',
    role: 'user',
    content: 'hi',
    metadata: null,
    capabilitySlug: null,
    toolCallId: null,
    createdAt: new Date(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Default request used across most tests
// ---------------------------------------------------------------------------

const baseRequest = {
  message: 'Hello there',
  agentSlug: 'helper',
  userId: 'u1',
};

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  // `clearAllMocks` keeps implementations: put back the defaults the cap tests
  // replace with a per-slug answer.
  vi.mocked(isLocalProvider).mockImplementation(async () => false);
  vi.mocked(providerUsesOrgOwnKey).mockImplementation(async () => false);

  // Advertise every tool these suites dispatch. The handler refuses tool names
  // outside the agent's advertised set, so a fixture that advertised nothing
  // while emitting tool calls would exercise the refusal path in every test
  // rather than the dispatch path they are actually about. See the note on
  // ADVERTISED_TEST_TOOLS.
  vi.mocked(getCapabilityDefinitions).mockResolvedValue(ADVERTISED_TEST_TOOLS);

  // Sensible defaults
  (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
    withinBudget: true,
    spent: 0,
    limit: null,
    remaining: null,
  });
  (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(makeAgent());
  (prisma.aiConversation.create as ReturnType<typeof vi.fn>).mockResolvedValue(makeConversation());
  (prisma.aiConversation.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);
  (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
  (prisma.aiMessage.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);
  (prisma.aiMessage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (prisma.aiUserMemory.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
  (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (prisma.aiConversation.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
  (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mockResolvedValue({ count: 1 });
  (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mockImplementation(
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    async ({ data }: { data: Record<string, unknown> }) =>
      makeMessage({ ...data, id: `m_${Math.random()}` })
  );
  (prisma.aiEvaluationLog.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mockResolvedValue({});
  // Default: ownership check passes for the test eval session id.
  (prisma.aiEvaluationSession.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
    id: 'eval-123',
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/**
 * Put back the provider-manager mock's default failover helper, which
 * delegates to `getProvider` — `clearAllMocks` does not restore
 * implementations, so a test that overrides it must.
 */
function restoreFailoverHelper(): void {
  vi.mocked(getProviderIfBreakerClosed).mockImplementation(async (slug, context) => ({
    provider: await vi.mocked(getProvider)(slug, context as never),
    breakerKey: slug,
  }));
}

describe('StreamingChatHandler', () => {
  // 1 -----------------------------------------------------------------------
  it('yields error event with agent_not_found when agent does not exist', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const events = await collect(streamChat(baseRequest));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', code: 'agent_not_found' });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
    expect(prisma.aiMessage.create).not.toHaveBeenCalled();
  });

  it("loads a platform slug's system instance only; an ordinary slug any agent (§116 t-725)", async () => {
    // A judge or the case generator is reached by its platform slug. An org's
    // own agent that took one before it was reserved must not answer as it.
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await collect(streamChat({ ...baseRequest, agentSlug: 'eval-case-generator' }));
    await collect(streamChat(baseRequest));

    const wheres = (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mock.calls.map(
      ([args]) => (args as { where: Record<string, unknown> }).where
    );
    expect(wheres).toEqual([
      { slug: 'eval-case-generator', isActive: true, isSystem: true },
      { slug: 'helper', isActive: true },
    ]);
  });

  // 2 -----------------------------------------------------------------------
  it('yields error event with budget_exceeded when budget check fails', async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 100,
      limit: 10,
      remaining: -90,
    });

    const events = await collect(streamChat(baseRequest));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', code: 'budget_exceeded' });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
    expect(prisma.aiConversation.create).not.toHaveBeenCalled();
    expect(prisma.aiMessage.create).not.toHaveBeenCalled();
  });

  // 2b — budget_exceeded with null limit (uses "its" instead of dollar amount) -
  it('yields budget_exceeded error with "its" in message when limit is null', async () => {
    // Arrange: limit is null so the message falls back to "its" not "$N.NN"
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      limit: null,
      spent: 100,
      remaining: null,
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: error event emitted with budget_exceeded code, in the error
    // registry's words, so it reads as the mid-turn refusal does.
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: 'error',
      code: 'budget_exceeded',
      message:
        'This agent has reached its monthly budget. Contact an admin to increase the limit or switch to a local model.',
    });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });

  // 2c — each cap has its own code (§110 t-788) -------------------------------
  it.each([
    [
      'the agent',
      { limit: 10 },
      'budget_exceeded',
      'agent',
      /This agent has reached its monthly budget\./,
    ],
    [
      'the org',
      { limit: null, orgCapExceeded: true, org: { limit: 40, spent: 41 } },
      'org_budget_exceeded',
      'org',
      /Your organisation has reached its AI budget for this period/,
    ],
    [
      'the platform',
      { limit: 10, orgCapExceeded: true, globalCapExceeded: true },
      'global_budget_exceeded',
      'global',
      /This platform has reached its monthly AI budget/,
    ],
  ])('names %s cap when it stops the turn', async (_label, budget, code, cap, message) => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 11,
      remaining: null,
      ...budget,
    });

    const events = await collect(streamChat(baseRequest));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', code });
    const text = (events[0] as { message: string }).message;
    expect(text).toMatch(message);
    // No cap's amount is the visitor's to know.
    expect(text).not.toMatch(/\$/);
    await vi.waitFor(() =>
      expect(dispatchWebhookEvent).toHaveBeenCalledWith(
        'budget_exceeded',
        expect.objectContaining({ cap })
      )
    );
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });

  // 2c' — the prepaid balance (§144 t-1216) ----------------------------------
  describe('the prepaid balance', () => {
    const prepaid = { way: 'prepaid_unit', reserveMicros: 5_000_000n } as unknown as ReturnType<
      typeof prepaidCharging
    >;
    afterEach(() => {
      vi.mocked(prepaidCharging).mockImplementation(() => null);
      vi.mocked(balanceShortfall).mockImplementation(async () => null);
    });

    it('refuses a new turn below the reserve with the balance code, before any call', async () => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      vi.mocked(balanceShortfall).mockImplementation(async () => ({
        balanceMicros: 1_000_000n,
        reserveMicros: 5_000_000n,
      }));

      const events = await collect(streamChat(baseRequest));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'error', code: 'balance_too_low' });
      expect((events[0] as { message: string }).message).toMatch(/balance is too low/);
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
      // Not the agent's budget: no budget_exceeded webhook names it.
      expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('budget_exceeded', expect.anything());
    });

    it('sends no budget_exceeded webhook when the balance stops a turn past the agent cap', async () => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      vi.mocked(balanceShortfall).mockImplementation(async () => ({
        balanceMicros: 0n,
        reserveMicros: 5_000_000n,
      }));
      // The agent's own cap is reached too, so the turn is asked before routing.
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
        withinBudget: false,
        spent: 11,
        limit: 10,
        remaining: 0,
        agentCapExceeded: true,
      });

      const events = await collect(streamChat(baseRequest));

      expect(events[0]).toMatchObject({ type: 'error', code: 'balance_too_low' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('budget_exceeded', expect.anything());
    });

    it('refuses a turn on a model the price list cannot price before anything is saved (t-1224)', async () => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      vi.mocked(unratedModel).mockImplementation(async (_orgId, model) =>
        model === undefined ? null : { model, priceBookVersionId: 'cmversion0000000000000001' }
      );

      const events = await collect(streamChat(baseRequest));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'error', code: 'model_unrated' });
      expect(
        vi.mocked(unratedModel).mock.calls.some(([, model]) => model === makeAgent().model)
      ).toBe(true);
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
      expect(prisma.aiMessage.create).not.toHaveBeenCalled();
      expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('budget_exceeded', expect.anything());
      vi.mocked(unratedModel).mockImplementation(async () => null);
    });

    // Which limit is named when the monthly caps and the balance are both
    // reached is the gate's order, pinned in spend-caps.test.ts.

    it('runs a turn that passed its check as admitted work, which the balance never stops', async () => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      const seen: boolean[] = [];
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hello' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]);
      const stream = provider.chatStream;
      provider.chatStream = vi.fn(async function* (...args: unknown[]) {
        seen.push(isAdmittedWork());
        yield* stream(...(args as []));
      });
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });

      const events = await collect(streamChat(baseRequest));

      expect(events).toContainEqual({ type: 'content', delta: 'Hello' });
      expect(seen).toEqual([true]);
      expect(isAdmittedWork()).toBe(false);
    });

    it('lets a turn on a local model go below the reserve, but not as admitted work', async () => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      vi.mocked(balanceShortfall).mockImplementation(async () =>
        isAdmittedWork() ? null : { balanceMicros: 0n, reserveMicros: 5_000_000n }
      );
      vi.mocked(isLocalProvider).mockImplementation(async () => true);
      const seen: boolean[] = [];
      const provider = {
        ...mockProvider([
          [
            { type: 'text', content: 'Local' },
            { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
          ],
        ]),
        isLocal: true,
      };
      const stream = provider.chatStream;
      provider.chatStream = vi.fn(async function* (...args: unknown[]) {
        seen.push(isAdmittedWork());
        yield* stream(...(args as []));
      });
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'ollama',
      });

      const events = await collect(streamChat(baseRequest));

      expect(events).toContainEqual({ type: 'content', delta: 'Local' });
      // A paid fallback or tool it reaches is still held to the balance.
      expect(seen).toEqual([false]);
    });

    it('asks nothing of the balance at rest', async () => {
      const events = await collect(streamChat(baseRequest));
      expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
      expect(balanceShortfall).not.toHaveBeenCalled();
    });

    it('belongs to the work it runs in when that work is already admitted', async () => {
      vi.mocked(prepaidCharging).mockImplementation(() => prepaid);
      vi.mocked(balanceShortfall).mockImplementation(async () =>
        isAdmittedWork() ? null : { balanceMicros: 0n, reserveMicros: 5_000_000n }
      );
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hi' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });

      const events = await withAdmittedWork(() => collect(streamChat(baseRequest)));

      expect(events).toContainEqual({ type: 'content', delta: 'Hi' });
    });
  });

  // 2d — a reached cap stops paid calls, not a local one (§110 t-788) -------
  it('answers on a local primary when a cap is reached, even a cap of 0', async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 0,
      limit: null,
      remaining: null,
      orgCapExceeded: true,
      org: { limit: 0, spent: 0 },
    });
    vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'anthropic');
    const provider = {
      ...mockProvider([
        [
          { type: 'text', content: 'Hello' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]),
      isLocal: true,
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'ollama',
    });

    const events = await collect(streamChat(baseRequest));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
    expect(events).toContainEqual({ type: 'content', delta: 'Hello' });
    expect(isLocalProvider).toHaveBeenCalledWith('anthropic');
    expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('budget_exceeded', expect.anything());
  });

  // 2e — a turn on the org's own key (§137 t-1046) ----------------------------
  it("goes ahead on the org's own key with the org's and the global cap reached", async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 3,
      limit: 10,
      remaining: 7,
      orgCapExceeded: true,
      globalCapExceeded: true,
      org: { limit: 40, spent: 41 },
    });
    vi.mocked(providerUsesOrgOwnKey).mockImplementation(async (slug) => slug === 'anthropic');
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'Hello' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]),
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
    expect(events).toContainEqual({ type: 'content', delta: 'Hello' });
    expect(providerUsesOrgOwnKey).toHaveBeenCalledWith('anthropic');
    expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('budget_exceeded', expect.anything());
  });

  it("is refused on the org's own key once its agent's cap is reached", async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 11,
      limit: 10,
      remaining: -1,
      agentCapExceeded: true,
    });
    vi.mocked(providerUsesOrgOwnKey).mockImplementation(async (slug) => slug === 'anthropic');

    const events = await collect(streamChat(baseRequest));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', code: 'budget_exceeded' });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });

  it("warns at 80% of its agent's budget on a turn that goes ahead on the org's own key", async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 9,
      limit: 10,
      remaining: 1,
      orgCapExceeded: true,
      org: { limit: 40, spent: 41 },
    });
    vi.mocked(providerUsesOrgOwnKey).mockImplementation(async (slug) => slug === 'anthropic');
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'Hello' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]),
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'warning', code: 'budget_warning' })
    );
    expect(events).toContainEqual({ type: 'content', delta: 'Hello' });
  });

  it("names its agent's cap when that stops a turn on the org's own key, whatever else is reached", async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 11,
      limit: 10,
      remaining: -1,
      agentCapExceeded: true,
      orgCapExceeded: true,
      globalCapExceeded: true,
    });
    vi.mocked(providerUsesOrgOwnKey).mockImplementation(async (slug) => slug === 'anthropic');

    const events = await collect(streamChat(baseRequest));

    expect(events[0]).toMatchObject({ type: 'error', code: 'budget_exceeded' });
    await vi.waitFor(() =>
      expect(dispatchWebhookEvent).toHaveBeenCalledWith(
        'budget_exceeded',
        expect.objectContaining({ cap: 'agent' })
      )
    );
  });

  // 2e' — a reached cap is asked of the provider the turn is bound for (§137 t-1057)
  describe('with a cap reached, a turn bound for the platform’s key', () => {
    const ORG_AND_GLOBAL = {
      withinBudget: false,
      spent: 3,
      limit: 10,
      remaining: 7,
      orgCapExceeded: true,
      globalCapExceeded: true,
      org: { limit: 40, spent: 41 },
    };

    beforeEach(() => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
    });

    it('is refused with the cap’s code before anything is saved or sent', async () => {
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue(ORG_AND_GLOBAL);

      const events = await collect(streamChat(baseRequest));

      expect(events).toEqual([
        expect.objectContaining({ type: 'error', code: 'global_budget_exceeded' }),
      ]);
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
      // A new conversation is not created, and nothing is saved.
      expect(prisma.aiConversation.create).not.toHaveBeenCalled();
      expect(prisma.aiMessage.create).not.toHaveBeenCalled();
      expect(providerUsesOrgOwnKey).toHaveBeenCalledWith('anthropic');
      await vi.waitFor(() =>
        expect(dispatchWebhookEvent).toHaveBeenCalledWith(
          'budget_exceeded',
          expect.objectContaining({ cap: 'global' })
        )
      );
    });

    it('on an existing conversation, is refused before the conversation or its history is read', async () => {
      // Routing could not change the answer: there is no model for
      // confidential messages. So the turn is refused as early as before
      // t-1057, and the length cap (a full conversation) does not win.
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue(ORG_AND_GLOBAL);
      (prisma.aiMessage.count as ReturnType<typeof vi.fn>).mockResolvedValue(10_000);

      const events = await collect(streamChat({ ...baseRequest, conversationId: 'conv-1' }));

      expect(events).toEqual([
        expect.objectContaining({ type: 'error', code: 'global_budget_exceeded' }),
      ]);
      expect(prisma.aiConversation.findFirst).not.toHaveBeenCalled();
      expect(prisma.aiMessage.findMany).not.toHaveBeenCalled();
      expect(prisma.aiMessage.count).not.toHaveBeenCalled();
    });

    it('is refused early when the model for confidential messages is refused too', async () => {
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue(ORG_AND_GLOBAL);
      vi.mocked(getOrchestrationSettings).mockResolvedValue({
        inputGuardMode: 'log_only',
        outputGuardMode: 'log_only',
        citationGuardMode: 'log_only',
        confidentialModel: { providerSlug: 'anthropic-eu', model: 'claude-trusted' },
      } as never);

      try {
        const events = await collect(streamChat({ ...baseRequest, conversationId: 'conv-1' }));

        expect(events).toEqual([
          expect.objectContaining({ type: 'error', code: 'global_budget_exceeded' }),
        ]);
        // Both were asked; nothing was read.
        expect(providerUsesOrgOwnKey).toHaveBeenCalledWith('anthropic-eu');
        expect(prisma.aiConversation.findFirst).not.toHaveBeenCalled();
      } finally {
        // `clearAllMocks` keeps implementations: put back the file's default.
        vi.mocked(getOrchestrationSettings).mockImplementation(
          async () =>
            ({
              inputGuardMode: 'log_only',
              outputGuardMode: 'log_only',
              citationGuardMode: 'log_only',
            }) as never
        );
      }
    });

    it('with a usable model for confidential messages, gets the budget refusal, not the length cap, when routing keeps it', async () => {
      // The early check lets it on (routing might move it to the local model),
      // routing keeps the agent's provider, and the conversation is full.
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue(ORG_AND_GLOBAL);
      vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'ollama-local');
      vi.mocked(getOrchestrationSettings).mockResolvedValue({
        inputGuardMode: 'log_only',
        outputGuardMode: 'log_only',
        citationGuardMode: 'log_only',
        confidentialModel: { providerSlug: 'ollama-local', model: 'llama3.1:8b' },
      } as never);
      (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        maxMessagesPerConversation: 10,
      });
      (prisma.aiMessage.count as ReturnType<typeof vi.fn>).mockResolvedValue(10);
      (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeConversation({ id: 'conv-1' })
      );

      try {
        const events = await collect(streamChat({ ...baseRequest, conversationId: 'conv-1' }));

        expect(events).toEqual([
          expect.objectContaining({ type: 'error', code: 'global_budget_exceeded' }),
        ]);
        await vi.waitFor(() =>
          expect(dispatchWebhookEvent).toHaveBeenCalledWith(
            'budget_exceeded',
            expect.objectContaining({ cap: 'global' })
          )
        );
        // The agent's provider was asked about once, though checked twice.
        expect(
          vi.mocked(providerUsesOrgOwnKey).mock.calls.filter(([slug]) => slug === 'anthropic')
        ).toHaveLength(1);
      } finally {
        // The suite's beforeEach does not set this one.
        (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockReset();
        vi.mocked(getOrchestrationSettings).mockImplementation(
          async () =>
            ({
              inputGuardMode: 'log_only',
              outputGuardMode: 'log_only',
              citationGuardMode: 'log_only',
            }) as never
        );
      }
    });

    // Chat sends the provider serving the turn the bound model's id, which a
    // local model or another vendor does not serve: let in on a fallback, the
    // turn would fail after its message was saved.
    it.each([
      ['on the org’s own key', 'own-key', {}],
      ['local', 'local', {}],
      [
        'on the org’s own key, with the agent’s cap reached too',
        'own-key',
        { agentCapExceeded: true },
      ],
    ] as const)('is refused the same way when a fallback is %s', async (_label, kind, agentCap) => {
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
        ...ORG_AND_GLOBAL,
        ...agentCap,
      });
      if (kind === 'own-key') {
        vi.mocked(providerUsesOrgOwnKey).mockImplementation(async (slug) => slug === 'openai');
      } else {
        vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'openai');
      }

      const events = await collect(streamChat(baseRequest));

      // The widest cap that refused the provider it is bound for.
      expect(events).toEqual([
        expect.objectContaining({ type: 'error', code: 'global_budget_exceeded' }),
      ]);
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
      expect(prisma.aiMessage.create).not.toHaveBeenCalled();
      expect(providerUsesOrgOwnKey).not.toHaveBeenCalledWith('openai');
    });
  });

  it.each([
    ['with its agent’s cap also reached, refuses', { agentCapExceeded: true, limit: 10 }, true],
    ['for the global cap alone, lets through', { limit: null }, false],
  ])(
    "a local turn held %s a paid call on the org's own key",
    async (_label, agentBudget, refused) => {
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
        withinBudget: false,
        spent: 11,
        remaining: null,
        globalCapExceeded: true,
        ...agentBudget,
      });
      vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'anthropic');
      // The paid fallback the turn reaches is on the org's own key: the gate
      // asks only whether the turn's hold names its agent's cap.
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hello' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]);
      const script = provider.chatStream.getMockImplementation()!;
      provider.chatStream.mockImplementation(async function* () {
        await assertWithinSpendCaps('anthropic', false, { ownKey: true });
        yield* script();
      });
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });

      const events = await collect(streamChat(baseRequest));
      const error = events.find((e) => (e as { type: string }).type === 'error');

      if (refused) expect(error).toMatchObject({ code: 'budget_exceeded' });
      else expect(events).toContainEqual({ type: 'content', delta: 'Hello' });
    }
  );

  /** A paid provider whose stream runs the real spend gate first, as the provider manager's does. */
  function gatedPaidProvider(slug: string) {
    const provider = mockProvider([[{ type: 'text', content: 'should not stream' }]]);
    const script = provider.chatStream.getMockImplementation()!;
    provider.chatStream.mockImplementation(async function* () {
      await assertWithinSpendCaps(slug, false);
      yield* script();
    });
    return provider;
  }

  /** The error marker the turn persisted, if any. */
  function persistedErrorMarker() {
    return (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls
      .map(([arg]) => (arg as { data: { metadata?: { error?: boolean } } }).data)
      .find((data) => data.metadata?.error === true);
  }

  it('holds paid calls for the turn: the gate refuses a paid provider the turn reaches', async () => {
    // The local primary was unavailable, so a paid fallback was chosen. The
    // turn holds paid calls for its agent's cap, so the provider gate refuses
    // it before anything streams, and the turn ends as any provider refusal
    // does: an error marker for reload, and the budget webhook.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 12,
      limit: 10,
      remaining: -2,
    });
    vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'anthropic');
    const paid = gatedPaidProvider('openai');
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: paid,
      usedSlug: 'openai',
    });

    const events = await collect(streamChat(baseRequest));

    expect(events).toContainEqual({
      type: 'error',
      code: 'budget_exceeded',
      message:
        'This agent has reached its monthly budget. Contact an admin to increase the limit or switch to a local model.',
    });
    expect(events).not.toContainEqual(expect.objectContaining({ delta: 'should not stream' }));
    expect(persistedErrorMarker()).toMatchObject({
      metadata: { error: true, errorCode: 'budget_exceeded' },
    });
    await vi.waitFor(() =>
      expect(dispatchWebhookEvent).toHaveBeenCalledWith(
        'budget_exceeded',
        expect.objectContaining({ cap: 'agent', usedUsd: 12, limitUsd: 10 })
      )
    );
  });

  it('does not hold anything when the agent is within its budget', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: gatedPaidProvider('openai'),
      usedSlug: 'openai',
    });

    const events = await collect(streamChat(baseRequest));

    expect(events).toContainEqual({ type: 'content', delta: 'should not stream' });
    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
  });

  it('passes over a paid fallback the hold refuses when the local primary fails mid-stream', async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 12,
      limit: 10,
      remaining: -2,
    });
    vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'anthropic');
    const local = {
      ...mockProvider([]),
      isLocal: true,
      chatStream: vi.fn(async function* () {
        yield { type: 'text', content: 'partial...' };
        throw new Error('Connection reset');
      }),
    };
    const paid = gatedPaidProvider('openai');
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ fallbackProviders: ['openai'] })
    );
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: local,
      usedSlug: 'ollama',
    });
    (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(paid);

    const events = (await collect(streamChat(baseRequest))) as Array<{
      type: string;
      code?: string;
      reason?: string;
    }>;

    // No "retrying" for a fallback that could only be refused.
    expect(events.some((e) => e.type === 'warning' && e.code === 'provider_retry')).toBe(false);
    expect(paid.chatStream).not.toHaveBeenCalled(); // test-review:accept no_arg_called — passed over, never called
    // The partial answer is wiped, and the turn ends on the cap.
    expect(events).toContainEqual({ type: 'content_reset', reason: 'request_fault' });
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'budget_exceeded' });
    expect(persistedErrorMarker()).toMatchObject({
      metadata: { error: true, errorCode: 'budget_exceeded' },
    });
  });

  it('ends the turn with model_unrated when the gate refuses a model with no price (t-1224)', async () => {
    // Per native token with no fallback markup: the provider gate refuses the
    // call before the vendor is reached. The reader is told why, in the
    // registry's words, and no budget_exceeded webhook names it: it is not a budget.
    const paid = {
      ...mockProvider([]),
      chatStream: vi.fn(async function* () {
        yield* [];
        throw new SpendCapExceededError('unrated', 'anthropic');
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: paid,
      usedSlug: 'anthropic',
    });

    const events = (await collect(streamChat(baseRequest))) as Array<{
      type: string;
      code?: string;
      message?: string;
    }>;

    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'model_unrated',
      message: expect.stringContaining('has no price set'),
    });
    expect(persistedErrorMarker()).toMatchObject({
      metadata: { error: true, errorCode: 'model_unrated' },
    });
    expect(dispatchWebhookEvent).not.toHaveBeenCalledWith('budget_exceeded', expect.anything());
  });

  it('fails over to a local fallback when a cap refuses the paid primary, without tripping its breaker', async () => {
    // The org reached its cap part way through the month: the gate refuses the
    // paid primary, and a local fallback, which the caps never refuse, serves.
    const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
    (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);
    const paid = {
      ...mockProvider([]),
      chatStream: vi.fn(async function* () {
        yield* [];
        throw new SpendCapExceededError('org', 'anthropic');
      }),
    };
    const local = {
      ...mockProvider([
        [
          { type: 'text', content: 'Local answer' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
        ],
      ]),
      isLocal: true,
    };
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ fallbackProviders: ['ollama'] })
    );
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: paid,
      usedSlug: 'anthropic',
    });
    (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(local);

    const events = await collect(streamChat(baseRequest));

    expect(events).toContainEqual({ type: 'content', delta: 'Local answer' });
    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
    expect(mockBreaker.recordFailure).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a reached cap is not provider ill health
  });

  // 3 -----------------------------------------------------------------------
  it('hydrates the model registry before reading the history budget from it (#813)', async () => {
    // The handler sizes history from `getModel(model).maxContext` before it
    // fetches a provider. A model only the Model Matrix knows is invisible to
    // that lookup — and its turns cost $0 — unless the registry was hydrated
    // first, which the resolver does on the way in.
    resetModelHydrate();
    vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
      ]),
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    const hydratedAt = vi.mocked(prisma.aiProviderModel.findMany).mock.invocationCallOrder[0];
    const budgetLookupAt = vi.mocked(getModel).mock.invocationCallOrder[0];
    expect(hydratedAt).toBeDefined();
    expect(budgetLookupAt).toBeDefined();
    expect(hydratedAt).toBeLessThan(budgetLookupAt);
  });

  it('happy path with no tools: yields start, content chunks, done', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello ' },
        { type: 'text', content: 'world!' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));

    // Event sequence (status "Thinking..." inserted before LLM turn)
    expect(events[0]).toMatchObject({ type: 'start' });
    expect(events[1]).toMatchObject({ type: 'status', message: 'Thinking...' });
    expect(events[2]).toMatchObject({ type: 'content', delta: 'Hello ' });
    expect(events[3]).toMatchObject({ type: 'content', delta: 'world!' });
    expect(events[4]).toMatchObject({ type: 'done' });
    expect(events).toHaveLength(5);

    // done event carries correct token totals + provider/model
    const done = events[4] as {
      type: 'done';
      tokenUsage: { totalTokens: number };
      costUsd: number;
      provider?: string;
      model?: string;
    };
    expect(done.tokenUsage.totalTokens).toBe(15);
    expect(done.provider).toBe('anthropic');
    expect(done.model).toBe('claude-sonnet-4-6');

    // User message persisted
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const userCall = createCalls.find((c: any) => c[0].data.role === 'user');
    expect(userCall).toBeDefined();

    // Assistant message persisted with tokenUsage metadata
    const assistantCall: any = createCalls.find((c: any) => c[0].data.role === 'assistant');
    expect(assistantCall).toBeDefined();
    expect(assistantCall[0].data.metadata).toMatchObject({
      tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });

    // logCost called once with correct params
    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledTimes(1);
    expect(logCost).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: CostOperation.CHAT,
        model: 'claude-sonnet-4-6',
        provider: 'anthropic',
        inputTokens: 10,
        outputTokens: 5,
      })
    );
  });

  // 4 -----------------------------------------------------------------------
  it('creates conversation with correct userId/agentId/title when conversationId omitted', async () => {
    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const request = { ...baseRequest, message: 'What is the meaning of life?' };
    await collect(streamChat(request));

    expect(prisma.aiConversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'u1',
          agentId: 'agent-1',
          title: 'What is the meaning of life?',
        }),
      })
    );

    // No contextType/contextId keys when not provided
    const createData = (prisma.aiConversation.create as ReturnType<typeof vi.fn>).mock.calls[0][0]
      .data;
    expect(createData).not.toHaveProperty('contextType');
    expect(createData).not.toHaveProperty('contextId');
  });

  // 5 -----------------------------------------------------------------------
  it('includes contextType/contextId in conversation create and builds locked context', async () => {
    const lockedCtx = '=== LOCKED CONTEXT ===\nsome data\n=== END LOCKED CONTEXT ===';
    (buildContext as ReturnType<typeof vi.fn>).mockResolvedValue(lockedCtx);

    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const request = { ...baseRequest, contextType: 'pattern', contextId: '7' };
    await collect(streamChat(request));

    // Conversation created with contextType/contextId
    expect(prisma.aiConversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          contextType: 'pattern',
          contextId: '7',
        }),
      })
    );

    // buildContext was called with the per-request userId (#412)
    expect(buildContext).toHaveBeenCalledWith('pattern', '7', { userId: 'u1' });

    // The locked context block was included in the messages passed to chatStream
    const allChatStreamCalls = provider.chatStream.mock.calls as unknown as unknown[][];
    const chatStreamMessages = allChatStreamCalls[0]?.[0] as
      Array<{ role: string; content: string }> | undefined;
    expect(chatStreamMessages).toBeDefined();
    const hasLockedCtx = (chatStreamMessages ?? []).some(
      (m) => m.role === 'system' && m.content.includes('LOCKED CONTEXT')
    );
    expect(hasLockedCtx).toBe(true);
  });

  // 6 -----------------------------------------------------------------------
  it('loads existing conversation when conversationId supplied and returns its id in start event', async () => {
    const existingConv = makeConversation({ id: 'conv-existing' });
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(existingConv);

    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const request = { ...baseRequest, conversationId: 'conv-existing' };
    const events = await collect(streamChat(request));

    expect(prisma.aiConversation.create).not.toHaveBeenCalled();

    const start = events[0] as { type: 'start'; conversationId: string };
    expect(start.type).toBe('start');
    expect(start.conversationId).toBe('conv-existing');
  });

  // 7 -----------------------------------------------------------------------
  it('yields conversation_not_found error when conversationId supplied but row missing', async () => {
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const request = { ...baseRequest, conversationId: 'conv-missing' };
    const events = await collect(streamChat(request));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', code: 'conversation_not_found' });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });

  // 8a ----------------------------------------------------------------------
  it('forwards costLogMetadata into the dispatch context so evaluation chat tools are tagged', async () => {
    // An agent evaluation runs its subject through THIS handler
    // (`run-cases/agent-case.ts` sets `{ evaluationRunId, role: 'subject' }`).
    // The handler already threaded that into its own four `logCost` calls;
    // only the dispatch context dropped it, so the subject's LLM spend was
    // tagged and every tool it called was not. Fourth site of the same defect
    // in this PR — the executors and `llm-runner` were the others (#600).
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { query: 'react' } },
        },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 3 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'answer' },
        { type: 'done', usage: { inputTokens: 30, outputTokens: 8 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await collect(
      streamChat({
        ...baseRequest,
        costLogMetadata: { evaluationRunId: 'run_7', role: 'subject' },
      })
    );

    const [, , context] = (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(context.costLogMetadata).toEqual({ evaluationRunId: 'run_7', role: 'subject' });
    // No `stepId`: a chat turn is not a workflow step, so there is no step to
    // attribute to. The dispatcher still merges `slug`/`success` over the top.
    expect(context.costLogMetadata).not.toHaveProperty('stepId');
  });

  // 8 -----------------------------------------------------------------------
  it('tool call round-trip: dispatches tool, yields capability_result, loops for follow-up', async () => {
    const provider = mockProvider([
      // Turn 1: text + tool_call
      [
        { type: 'text', content: 'Let me check. ' },
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { query: 'react' } },
        },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 3 }, finishReason: 'tool_use' },
      ],
      // Turn 2: final answer
      [
        { type: 'text', content: 'Here is the answer.' },
        { type: 'done', usage: { inputTokens: 30, outputTokens: 8 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    const events = await collect(streamChat(baseRequest));

    // Event sequence (status "Thinking..." inserted before each LLM turn)
    expect(events[0]).toMatchObject({ type: 'start' });
    expect(events[1]).toMatchObject({ type: 'status', message: 'Thinking...' });
    expect(events[2]).toMatchObject({ type: 'content', delta: 'Let me check. ' });
    expect(events[3]).toMatchObject({ type: 'status', message: 'Executing search_knowledge_base' });
    expect(events[4]).toMatchObject({
      type: 'capability_result',
      capabilitySlug: 'search_knowledge_base',
    });
    expect(events[5]).toMatchObject({ type: 'status', message: 'Processing tool results...' });
    expect(events[6]).toMatchObject({ type: 'content', delta: 'Here is the answer.' });
    expect(events[7]).toMatchObject({ type: 'done' });

    // Dispatcher called with correct args
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge_base',
      { query: 'react' },
      expect.objectContaining({ userId: 'u1', agentId: 'agent-1', conversationId: 'conv-1' })
    );

    // No evaluation tags on this request, so none on the dispatch context —
    // the field is omitted entirely rather than passed as undefined.
    const [, , plainContext] = (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(plainContext).not.toHaveProperty('costLogMetadata');

    // Message persistence: user + turn1 assistant + tool row + turn2 assistant = 4
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    expect(createCalls).toHaveLength(4);

    const userMsgs = createCalls.filter((c: any) => c[0].data.role === 'user');
    const assistantMsgs = createCalls.filter((c: any) => c[0].data.role === 'assistant');
    const toolMsgs = createCalls.filter((c: any) => c[0].data.role === 'tool');

    expect(userMsgs).toHaveLength(1);
    expect(assistantMsgs).toHaveLength(2);
    expect(toolMsgs).toHaveLength(1);

    // Tool row carries capabilitySlug and toolCallId
    expect((toolMsgs[0] as any)[0].data).toMatchObject({
      capabilitySlug: 'search_knowledge_base',
      toolCallId: 'tc1',
    });

    // logCost called once per LLM turn that captured usage (both turns do).
    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledTimes(2);
  });

  // 8b ----------------------------------------------------------------------
  it('emits a citations event with markers extracted from search_knowledge_base results', async () => {
    const provider = mockProvider([
      // Turn 1: tool call
      [
        {
          type: 'tool_call',
          toolCall: {
            id: 'tc1',
            name: 'search_knowledge_base',
            arguments: { query: 'tenancy' },
          },
        },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 2: text that cites both retrieved sources
      [
        {
          type: 'text',
          content:
            'Deposit must be protected within 30 days [1] and the landlord must register it with one of three approved schemes [2].',
        },
        { type: 'done', usage: { inputTokens: 80, outputTokens: 18 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {
        results: [
          {
            chunkId: 'c1',
            documentId: 'd1',
            documentName: 'Tenancy Guide',
            content: 'The deposit must be protected within 30 days of receipt.',
            patternNumber: null,
            patternName: null,
            section: 'Page 12',
            similarity: 0.91,
          },
          {
            chunkId: 'c2',
            documentId: 'd1',
            documentName: 'Tenancy Guide',
            content: 'There are three government-approved schemes.',
            patternNumber: null,
            patternName: null,
            section: 'Page 13',
            similarity: 0.87,
          },
        ],
      },
    });

    const events = (await collect(streamChat(baseRequest))) as Array<{
      type: string;
      citations?: Array<{ marker: number; chunkId: string; documentName: string | null }>;
    }>;
    const citationEvents = events.filter((e) => e.type === 'citations');
    expect(citationEvents).toHaveLength(1);
    expect(citationEvents[0].citations).toHaveLength(2);
    expect(citationEvents[0].citations!.map((c) => c.marker)).toEqual([1, 2]);
    expect(citationEvents[0].citations!.map((c) => c.chunkId)).toEqual(['c1', 'c2']);

    // Citations event sits between content and done.
    const types = events.map((e) => e.type);
    const citationsIdx = types.indexOf('citations');
    const doneIdx = types.indexOf('done');
    expect(citationsIdx).toBeLessThan(doneIdx);

    // The augmented tool result that gets fed back to the LLM (and persisted)
    // must include the marker on each item so the model can cite via [N].
    const toolMsg = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls.find(
      (call: unknown[]) => {
        const arg = call[0] as { data: { role: string } };
        return arg.data.role === 'tool';
      }
    );
    expect(toolMsg).toBeDefined();
    const toolContent = JSON.parse(
      ((toolMsg as unknown[])[0] as { data: { content: string } }).data.content
    );
    expect(toolContent.data.results[0].marker).toBe(1);
    expect(toolContent.data.results[1].marker).toBe(2);

    // Citations are persisted on the terminal assistant message provenance bundle.
    const assistantMsgs = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => (call[0] as { data: { role: string } }).data.role === 'assistant'
    );
    const terminalAssistant = assistantMsgs[assistantMsgs.length - 1] as unknown[];
    const prov = (terminalAssistant[0] as { data: { provenance?: { citations?: unknown[] } } }).data
      .provenance;
    expect(prov?.citations).toHaveLength(2);
  });

  // 8c ----------------------------------------------------------------------
  it('continues marker numbering across multiple search calls in the same turn', async () => {
    const provider = mockProvider([
      // Turn 1: first search
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { query: 'foo' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 2: second search
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc2', name: 'search_knowledge_base', arguments: { query: 'bar' } },
        },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 3: final answer that references markers from both calls
      [
        { type: 'text', content: 'Combined: [1] [2] [3].' },
        { type: 'done', usage: { inputTokens: 50, outputTokens: 8 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    let dispatchCount = 0;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- vi.fn mockImplementation accepts a Promise-returning fn
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      dispatchCount += 1;
      if (dispatchCount === 1) {
        return {
          success: true,
          data: {
            results: [
              {
                chunkId: 'a',
                documentId: 'doc',
                documentName: 'Doc A',
                content: 'first hit',
                patternNumber: null,
                patternName: null,
                section: null,
                similarity: 0.9,
              },
              {
                chunkId: 'b',
                documentId: 'doc',
                documentName: 'Doc A',
                content: 'second hit',
                patternNumber: null,
                patternName: null,
                section: null,
                similarity: 0.85,
              },
            ],
          },
        };
      }
      return {
        success: true,
        data: {
          results: [
            {
              chunkId: 'c',
              documentId: 'doc-2',
              documentName: 'Doc B',
              content: 'third hit',
              patternNumber: null,
              patternName: null,
              section: null,
              similarity: 0.8,
            },
          ],
        },
      };
    });

    const events = (await collect(streamChat(baseRequest))) as Array<{
      type: string;
      citations?: Array<{ marker: number; chunkId: string }>;
    }>;
    const citationEvents = events.filter((e) => e.type === 'citations');
    expect(citationEvents).toHaveLength(1);
    expect(citationEvents[0].citations!.map((c) => c.marker)).toEqual([1, 2, 3]);
    expect(citationEvents[0].citations!.map((c) => c.chunkId)).toEqual(['a', 'b', 'c']);

    // The marker assigned by extractCitations on turn 2's tool result must
    // start at 3 (not reset to 1) — this is what the LLM sees in the
    // tool message it consumes for turn 3's prose.
    const toolMsgs = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => (call[0] as { data: { role: string } }).data.role === 'tool'
    );
    expect(toolMsgs).toHaveLength(2);
    const secondToolContent = JSON.parse(
      ((toolMsgs[1] as unknown[])[0] as { data: { content: string } }).data.content
    );
    expect(secondToolContent.data.results[0].marker).toBe(3);
  });

  // 9 -----------------------------------------------------------------------
  it('skipFollowup short-circuit: yields done after capability_result without a second LLM turn', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Checking now. ' },
        {
          type: 'tool_call',
          toolCall: { id: 'tc2', name: 'do_thing', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { cost: 0.05 },
      skipFollowup: true,
    });

    const events = await collect(streamChat(baseRequest));

    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('capability_result');
    expect(types).toContain('done');
    // chatStream called exactly once — no second turn
    expect(provider.chatStream).toHaveBeenCalledTimes(1);

    // No turn-2 assistant message
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const assistantMsgs = createCalls.filter((c: any) => c[0].data.role === 'assistant');
    // Only turn-1 assistant (the "Checking now. " text)
    expect(assistantMsgs).toHaveLength(1);
  });

  // 10 ----------------------------------------------------------------------
  it('tool loop cap: yields error after MAX_TOOL_ITERATIONS and warns logger', async () => {
    // Provider always yields a tool_call, dispatcher never returns skipFollowup
    const toolScript = [
      { type: 'text', content: 'Working. ' },
      { type: 'tool_call', toolCall: { id: 'tc', name: 'loop_tool', arguments: {} } },
      { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'tool_use' },
    ];
    const provider = mockProvider(Array.from({ length: 10 }, () => toolScript));
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    const events = await collect(streamChat(baseRequest));

    const last = events[events.length - 1] as { type: string; code: string };
    expect(last.type).toBe('error');
    expect(last.code).toBe('tool_loop_cap');

    // chatStream called exactly MAX_TOOL_ITERATIONS (5) times
    expect(provider.chatStream).toHaveBeenCalledTimes(5);

    // logger.warn called with message containing 'iteration cap'
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('iteration cap'),
      expect.anything()
    );
  });

  // 11 ----------------------------------------------------------------------
  it('provider throws mid-stream: yields start then internal_error, terminates cleanly', async () => {
    const provider = {
      name: 'mock',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      chatStream: vi.fn(() => {
        throw new Error('SECRET_PROD_HOSTNAME network down');
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // What the problem log is handed (`lib/problem-log/capture.ts`, t-1269).
    const capture = vi.fn();
    vi.stubGlobal('sunriseCaptureFailure', capture);

    // collect() must return without throwing
    const events = await collect(streamChat(baseRequest)).finally(() => vi.unstubAllGlobals());

    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('start');
    expect(types).toContain('error');

    const start = events.find((e) => (e as { type: string }).type === 'start') as {
      conversationId: string;
    };
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0]?.[0]).toMatchObject({
      problem: {
        code: 'CHAT_FAILED',
        related: { kind: 'conversation', id: start.conversationId },
      },
    });

    const err = events.find((e) => (e as { type: string }).type === 'error') as {
      type: 'error';
      code: string;
      message: string;
      reference: string;
    };
    expect(err.code).toBe('internal_error');
    // Sanitization: the catch-all must emit a generic message — NOT the
    // raw err.message, which can leak Prisma internals, provider SDK
    // details, or internal hostnames to the client.
    expect(err.message).toBe('An unexpected error occurred');
    expect(err.message).not.toContain('SECRET_PROD_HOSTNAME');
    expect(err.message).not.toContain('network down');

    // The detailed error is still captured in server logs.
    // Under the reference the event carries, so whoever is shown it can find this.
    expect(err.reference).toMatch(/^\w{4}-\w{4}$/);
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Error),
      expect.objectContaining({ reference: err.reference })
    );
  });

  // 12 ----------------------------------------------------------------------
  it('requires_approval with skipFollowup: yields capability_result and done without second LLM turn', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Let me escalate. ' },
        {
          type: 'tool_call',
          toolCall: { id: 'tc3', name: 'admin_action', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: false,
      error: { code: 'requires_approval', message: 'admin approval needed' },
      skipFollowup: true,
    });

    const events = await collect(streamChat(baseRequest));

    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('start');
    expect(types).toContain('capability_result');
    expect(types).toContain('done');

    // capability_result carries the failure result
    const capResult = events.find((e) => (e as { type: string }).type === 'capability_result') as {
      type: 'capability_result';
      result: { success: boolean };
    };
    expect(capResult.result).toMatchObject({ success: false });

    // Only one chatStream call — no follow-up
    expect(provider.chatStream).toHaveBeenCalledTimes(1);

    // Tool message was still persisted
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const toolMsgs = createCalls.filter((c: any) => c[0].data.role === 'tool');
    expect(toolMsgs).toHaveLength(1);
  });

  // 12b — Phase 2 of consumer-chat-approvals -------------------------------
  it('run_workflow paused: yields approval_required, persists synthetic assistant message with pendingApproval, then done', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Kicking off the refund workflow. ' },
        {
          type: 'tool_call',
          toolCall: {
            id: 'tc-rw',
            name: 'run_workflow',
            arguments: { workflowSlug: 'refund-flow' },
          },
        },
        { type: 'done', usage: { inputTokens: 8, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const pendingApprovalData = {
      status: 'pending_approval',
      executionId: 'exec-99',
      stepId: 'step-approve',
      prompt: 'Refund £42.50?',
      expiresAt: '2030-01-01T00:00:00.000Z',
      approveToken: 'tok-approve',
      rejectToken: 'tok-reject',
    };
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: pendingApprovalData,
      skipFollowup: true,
    });

    const events = await collect(streamChat(baseRequest));

    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('capability_result');
    expect(types).toContain('approval_required');
    expect(types).toContain('done');

    // approval_required event carries the full pendingApproval shape
    const approvalEvent = events.find(
      (e) => (e as { type: string }).type === 'approval_required'
    ) as { type: 'approval_required'; pendingApproval: typeof pendingApprovalData };
    expect(approvalEvent.pendingApproval).toEqual({
      executionId: 'exec-99',
      stepId: 'step-approve',
      prompt: 'Refund £42.50?',
      expiresAt: '2030-01-01T00:00:00.000Z',
      approveToken: 'tok-approve',
      rejectToken: 'tok-reject',
    });

    // Synthetic assistant message persisted with pendingApproval metadata
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const syntheticAssistant = createCalls.find(
      (c: any) =>
        c[0].data.role === 'assistant' && c[0].data.metadata && c[0].data.metadata.pendingApproval
    );
    expect(syntheticAssistant).toBeDefined();
    expect(syntheticAssistant![0].data.content).toBe('');
    expect(syntheticAssistant![0].data.metadata.pendingApproval).toMatchObject({
      executionId: 'exec-99',
      stepId: 'step-approve',
    });

    // No second LLM turn
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
  });

  // 12c — fallback provenance (#810) ----------------------------------------
  type PersistedMessage = {
    data: {
      role: string;
      providerSlug?: string;
      metadata?: { pendingApproval?: unknown };
    };
  };
  const persistedMessages = (): PersistedMessage[] =>
    (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as PersistedMessage
    );

  it('persists the fallback provider slug on the terminal assistant message', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'fallback-provider',
    });

    await collect(streamChat(baseRequest));

    const assistantCalls = persistedMessages().filter((m) => m.data.role === 'assistant');
    const terminal = assistantCalls[assistantCalls.length - 1];
    expect(terminal).toBeDefined();
    expect(terminal.data.providerSlug).toBe('fallback-provider');
  });

  it('persists the fallback provider slug on the pending-approval message', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-rw', name: 'run_workflow', arguments: { workflowSlug: 'x' } },
        },
        { type: 'done', usage: { inputTokens: 8, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'fallback-provider',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {
        status: 'pending_approval',
        executionId: 'exec-99',
        stepId: 'step-approve',
        prompt: 'Refund?',
        expiresAt: '2030-01-01T00:00:00.000Z',
        approveToken: 'a',
        rejectToken: 'r',
      },
      skipFollowup: true,
    });

    await collect(streamChat(baseRequest));

    const pending = persistedMessages().find(
      (m) => m.data.role === 'assistant' && m.data.metadata?.pendingApproval
    );
    expect(pending).toBeDefined();
    expect(pending?.data.providerSlug).toBe('fallback-provider');
  });

  it('persists the fallback provider slug on a parallel-batch pending-approval message', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-s', name: 'search_knowledge_base', arguments: { query: 'r' } },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-rw', name: 'run_workflow', arguments: { workflowSlug: 'x' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'fallback-provider',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation((slug: string) =>
      Promise.resolve(
        slug === 'run_workflow'
          ? {
              success: true,
              data: {
                status: 'pending_approval',
                executionId: 'exec-par',
                stepId: 'step-1',
                prompt: 'Refund?',
                expiresAt: '2030-01-01T00:00:00.000Z',
                approveToken: 'ta',
                rejectToken: 'tr',
              },
              skipFollowup: true,
            }
          : { success: true, data: { results: [] } }
      )
    );

    await collect(streamChat(baseRequest));

    const pending = persistedMessages().find(
      (m) => m.data.role === 'assistant' && m.data.metadata?.pendingApproval
    );
    expect(pending).toBeDefined();
    expect(pending?.data.providerSlug).toBe('fallback-provider');
  });

  it('persists the failover provider slug on the terminal message after a mid-stream failover', async () => {
    const failingProvider = {
      name: 'failing',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      chatStream: vi.fn(async function* () {
        yield { type: 'text', content: 'partial...' };
        throw new Error('Connection reset');
      }),
    };
    const fallbackProvider = mockProvider([
      [
        { type: 'text', content: 'Recovered response' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ fallbackProviders: ['openai'] })
    );
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: failingProvider,
      usedSlug: 'anthropic',
    });
    (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

    await collect(streamChat(baseRequest));

    const assistantCalls = persistedMessages().filter((m) => m.data.role === 'assistant');
    const terminal = assistantCalls[assistantCalls.length - 1];
    expect(terminal).toBeDefined();
    expect(terminal.data.providerSlug).toBe('openai');
  });

  // 13 ----------------------------------------------------------------------
  it('invalidateContext called after tool call when contextType/contextId are set', async () => {
    (buildContext as ReturnType<typeof vi.fn>).mockResolvedValue('=== LOCKED CONTEXT ===\ndata');
    (prisma.aiConversation.create as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ contextType: 'pattern', contextId: '5' })
    );

    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc4', name: 'some_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    const request = { ...baseRequest, contextType: 'pattern', contextId: '5' };
    await collect(streamChat(request));

    expect(invalidateContext).toHaveBeenCalledWith('pattern', '5', { userId: 'u1' });
  });

  // 14a ---------------------------------------------------------------------
  it('logCost called exactly once for a single-turn completion', async () => {
    // Arrange: single-turn that reaches a done chunk
    const provider1 = mockProvider([
      [{ type: 'done', usage: { inputTokens: 3, outputTokens: 3 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: provider1,
      usedSlug: 'anthropic',
    });

    // Act
    await collect(streamChat(baseRequest));

    // Assert: logCost fires exactly once after the single done chunk
    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledTimes(1);
  });

  // 14a-i -------------------------------------------------------------------
  it('attributes the cost row to the caller when they are a real user', async () => {
    const provider1 = mockProvider([
      [{ type: 'done', usage: { inputTokens: 3, outputTokens: 3 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: provider1,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, userId: 'u1' }));

    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
  });

  // 14a-ii ------------------------------------------------------------------
  it('does NOT put an embed visitor id in the cost row — it is not a User row', async () => {
    // `AiCostLog.userId` is a foreign key to `user`. This one handler serves the
    // admin, consumer AND embed routes; the embed route passes the synthetic
    // `embed_<hash>` visitor id minted by `resolveEmbedToken`, which has no
    // `User` behind it. Writing it here raises P2003, and because `logCost`
    // swallows write failures the entire cost row is discarded. Exactly
    // #599/#600/#654, one column over.
    //
    // Reachable since #705 (t-765): a visitor's conversation is now created
    // (owned through `embedVisitorId`), so every embed turn reaches `logCost`.
    //
    // Asserting `userId: null` rather than merely "not the visitor id": the
    // column must be explicitly unattributed, not carrying some other value.
    const provider1 = mockProvider([
      [{ type: 'done', usage: { inputTokens: 3, outputTokens: 3 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: provider1,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, userId: 'embed_deadbeefdeadbeef' }));

    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledTimes(1);
    expect(logCost).toHaveBeenCalledWith(expect.objectContaining({ userId: null }));
    // And specifically not the visitor id, which is the value that would have
    // been written before the guard existed.
    expect(logCost).not.toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'embed_deadbeefdeadbeef' })
    );
  });

  // 14b ---------------------------------------------------------------------
  it('logCost called once per turn — twice for a two-turn tool-call round-trip', async () => {
    // Arrange: turn 1 (tool call) + turn 2 (final) both reach a done chunk
    const provider2 = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc5', name: 'tool_a', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
      ],
      [{ type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: provider2,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    // Act
    await collect(streamChat(baseRequest));

    // Assert: logCost fires once per LLM turn that captured usage
    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledTimes(2);
  });

  // 15 ----------------------------------------------------------------------
  it('user message persisted before provider is called (even when provider throws)', async () => {
    const provider = {
      name: 'mock',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      chatStream: vi.fn(() => {
        throw new Error('crash');
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const userMsg: any = createCalls.find((c: any) => c[0].data.role === 'user');
    expect(userMsg).toBeDefined();
    expect(userMsg[0].data.content).toBe('Hello there');
  });

  // 16 ----------------------------------------------------------------------
  it('persists the tool-call envelope for turn 1 when only tool_calls arrive (no assistant text)', async () => {
    // Regression guard for the reasoning-model + tool-call bug: when an
    // assistant turn emits only `tool_calls` with empty text, we MUST
    // still persist a row carrying `metadata.toolCalls` so the next
    // turn's history rebuild has the preceding tool_calls block. Without
    // it, OpenAI rejects the follow-up with HTTP 400 ("messages with
    // role 'tool' must be a response to a preceeding message with
    // 'tool_calls'").
    const provider = mockProvider([
      // Turn 1: no text, just tool_call then done
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc6', name: 'silent_tool', arguments: { q: 'x' } },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 2: text then done
      [
        { type: 'text', content: 'Result processed.' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    await collect(streamChat(baseRequest));

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const assistantMsgs = createCalls.filter((c: any) => c[0].data.role === 'assistant');
    // Turn-1 persists a tool-call-only assistant row; turn-2 persists
    // the final text row. Both rows are required for replay validity.
    expect(assistantMsgs).toHaveLength(2);

    const toolCallTurn = assistantMsgs[0][0].data;
    expect(toolCallTurn.content).toBe('');
    expect(toolCallTurn.metadata.toolCalls).toEqual([
      { id: 'tc6', name: 'silent_tool', arguments: { q: 'x' } },
    ]);

    const textTurn = assistantMsgs[1][0].data;
    expect(textTurn.content).toBe('Result processed.');
    expect(textTurn.metadata.toolCalls).toBeUndefined();
  });

  // 16b — tool call with no done chunk (usage=null): logCost skipped, tool dispatch proceeds --
  it('tool dispatch still proceeds and logCost is not called when stream yields no done chunk', async () => {
    // Arrange: provider yields tool_call chunks but no 'done' chunk — usage stays null
    const provider = {
      name: 'mock',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      chatStream: vi.fn(async function* () {
        // Turn 1: tool_call only, stream ends without a done chunk
        yield { type: 'tool_call', toolCall: { id: 'tc-no-done', name: 'search', arguments: {} } };
        // No done chunk — usage remains null
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
      skipFollowup: true,
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: tool was dispatched despite missing done chunk
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search',
      {},
      expect.objectContaining({ userId: 'u1', agentId: 'agent-1' })
    );

    // Assert: logCost was NOT called because usage is null (if branch at L531 skipped)
    await Promise.resolve();
    await Promise.resolve();
    expect(logCost).not.toHaveBeenCalled();

    // Assert: stream terminates with a done event (skipFollowup short-circuits)
    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('done');
  });

  // 17 ----------------------------------------------------------------------
  it('AbortSignal is threaded through to chatStream options', async () => {
    const ac = new AbortController();
    const signal = ac.signal;

    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const request = { ...baseRequest, signal };
    await collect(streamChat(request));

    // chatStream was called and its options include the signal
    expect(provider.chatStream).toHaveBeenCalled();
    const opts = (provider.chatStream.mock.calls[0] as unknown as unknown[])[1] as {
      signal?: AbortSignal;
    };
    expect(opts.signal).toBe(signal);
  });

  // 18 — Budget warning at 80% ---------------------------------------------------
  it('yields a warning event when budget is at 85%', async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 85,
      limit: 100,
      remaining: 15,
    });
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const types = (events as Array<{ type: string }>).map((e) => e.type);

    expect(types).toContain('warning');
    const warning = (events as Array<{ type: string; code?: string }>).find(
      (e) => e.type === 'warning'
    );
    expect(warning).toMatchObject({ type: 'warning', code: 'budget_warning' });
    // Stream should continue with start and done
    expect(types).toContain('start');
    expect(types).toContain('done');
  });

  // 19 — No warning below 80% ---------------------------------------------------
  it('does not yield a warning event when budget is at 50%', async () => {
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 50,
      limit: 100,
      remaining: 50,
    });
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const types = (events as Array<{ type: string }>).map((e) => e.type);

    expect(types).not.toContain('warning');
  });

  // 20 — Provider exhaustion yields internal_error --------------------------------
  it('yields internal_error when getProviderWithFallbacks throws', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('All providers are unavailable')
    );

    const events = await collect(streamChat(baseRequest));

    // The generic catch surfaces internal_error (never the raw message)
    expect(events).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'error', code: 'internal_error' })])
    );
  });

  // 21 — Circuit breaker recordSuccess on completion --------------------------------
  it('calls circuit breaker recordSuccess on successful completion', async () => {
    const mockRecordSuccess = vi.fn();
    (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue({
      recordSuccess: mockRecordSuccess,
      recordFailure: vi.fn(),
      canAttempt: vi.fn(() => true),
      state: 'closed',
    });
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(mockRecordSuccess).toHaveBeenCalledTimes(1);
  });

  // 22 — Input guard is called with user message -----------------------------------
  it('calls scanForInjection with the user message', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(scanForInjection).toHaveBeenCalledWith('Hello there');
  });

  // 23 — Flagged message triggers logger.warn without content ----------------------
  it('logs a warning when input guard flags a message', async () => {
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(logger.warn).toHaveBeenCalledWith(
      'Potential prompt injection detected',
      expect.objectContaining({
        patterns: ['system_override'],
      })
    );
    // The logged object must NOT contain the message content
    const warnCall = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: unknown[]) => c[0] === 'Potential prompt injection detected'
    );
    expect(warnCall?.[1]).not.toHaveProperty('message');
    expect(warnCall?.[1]).not.toHaveProperty('content');
  });

  // 24 ----------------------------------------------------------------------
  it('streamChat() wrapper is equivalent to new StreamingChatHandler().run()', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi!' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const stream = streamChat(baseRequest);
    // The return value must be iterable
    expect(typeof stream[Symbol.asyncIterator]).toBe('function');

    const events = await collect(stream);
    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('start');
    expect(types).toContain('done');
  });

  // 25 — Trailing text suppression after tool call --------------------------------
  it('suppresses text chunks that arrive after a tool_call in the same turn', async () => {
    // Stream emits: text("before "), tool_call, text("after"), done
    // "after" must be suppressed — not yielded to consumer, not persisted.
    const provider = mockProvider([
      // Turn 1: text before tool, then tool_call, then trailing text, then done
      [
        { type: 'text', content: 'before ' },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-trail', name: 'search_knowledge_base', arguments: { query: 'x' } },
        },
        { type: 'text', content: 'after' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 4 }, finishReason: 'tool_use' },
      ],
      // Turn 2: follow-up answer
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    const events = await collect(streamChat(baseRequest));

    // Consumer must NOT see a content event carrying "after"
    const contentEvents = (events as Array<{ type: string; delta?: string }>).filter(
      (e) => e.type === 'content'
    );
    const deltas = contentEvents.map((e) => e.delta ?? '');
    expect(deltas).not.toContain('after');
    // The pre-tool text IS visible
    expect(deltas).toContain('before ');

    // The persisted turn-1 assistant message must contain only "before "
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const assistantMsgs = createCalls.filter((c: any) => c[0].data.role === 'assistant');
    // Turn-1 assistant content should be exactly "before "
    const turn1Content: string = (assistantMsgs[0] as any)[0].data.content as string;
    expect(turn1Content).toBe('before ');
    expect(turn1Content).not.toContain('after');

    // The tool call still dispatched normally
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge_base',
      { query: 'x' },
      expect.objectContaining({ agentId: 'agent-1' })
    );

    // Both LLM turns executed
    expect(provider.chatStream).toHaveBeenCalledTimes(2);
  });

  // 26 — requestId correlation: scoped logger when requestId provided ----------------
  it('creates a scoped logger with requestId when provided', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // The mock logger's withContext should return itself (the mock)
    const scopedLogger = {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      withContext: vi.fn(),
    };
    (logger as unknown as { withContext: ReturnType<typeof vi.fn> }).withContext = vi
      .fn()
      .mockReturnValue(scopedLogger);

    await collect(streamChat({ ...baseRequest, requestId: 'req-abc-123' }));

    expect(
      (logger as unknown as { withContext: ReturnType<typeof vi.fn> }).withContext
    ).toHaveBeenCalledWith({ requestId: 'req-abc-123' });
  });

  // 27 — buildDoneEvent null usage: zeroed tokens and costUsd=0 ------------------
  it('emits done event with zeroed token counts and costUsd=0 when provider never yields usage', async () => {
    const { calculateCost } = await import('@/lib/orchestration/llm/cost-tracker');

    // Provider yields only text and done-without-usage
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello!' },
        // done chunk with usage: null simulates the provider omitting usage data
        { type: 'done', usage: null, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));

    const done = (events as Array<{ type: string }>).find((e) => e.type === 'done') as {
      type: 'done';
      tokenUsage: { inputTokens: number; outputTokens: number; totalTokens: number };
      costUsd: number;
    };

    expect(done).toBeDefined();
    expect(done.tokenUsage.inputTokens).toBe(0);
    expect(done.tokenUsage.outputTokens).toBe(0);
    expect(done.tokenUsage.totalTokens).toBe(0);
    expect(done.costUsd).toBe(0);

    // calculateCost must NOT have been called — cost is hard-coded 0 when usage is null
    expect(calculateCost).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Parallel tool calling
  // ---------------------------------------------------------------------------

  // 28 ----------------------------------------------------------------------
  it('parallel tool calls: dispatches multiple tool calls concurrently and yields capability_results', async () => {
    const provider = mockProvider([
      // Turn 1: two tool calls in the same turn
      [
        { type: 'text', content: 'Let me look that up. ' },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-a', name: 'search_knowledge_base', arguments: { query: 'react' } },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-b', name: 'get_weather', arguments: { city: 'London' } },
        },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 2: final answer using both tool results
      [
        { type: 'text', content: 'Here are both results.' },
        { type: 'done', usage: { inputTokens: 40, outputTokens: 10 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    let _dispatchCount = 0;
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation((slug: string) => {
      _dispatchCount++;
      return Promise.resolve({ success: true, data: { source: slug } });
    });

    const events = await collect(streamChat(baseRequest));

    // Dispatcher called twice — once per tool call
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledTimes(2);
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge_base',
      { query: 'react' },
      expect.objectContaining({ userId: 'u1', agentId: 'agent-1' })
    );
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'get_weather',
      { city: 'London' },
      expect.objectContaining({ userId: 'u1', agentId: 'agent-1' })
    );

    // Event sequence includes capability_results (plural) with both results
    const capResults = events.find(
      (e) => (e as { type: string }).type === 'capability_results'
    ) as {
      type: 'capability_results';
      results: Array<{ capabilitySlug: string; result: unknown }>;
    };
    expect(capResults).toMatchObject({ type: 'capability_results', results: expect.any(Array) });
    expect(capResults.results).toHaveLength(2);
    expect(capResults.results[0].capabilitySlug).toBe('search_knowledge_base');
    expect(capResults.results[1].capabilitySlug).toBe('get_weather');

    // Two tool messages persisted
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const toolMsgs = createCalls.filter((c: any) => c[0].data.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect((toolMsgs[0] as any)[0].data.toolCallId).toBe('tc-a');
    expect((toolMsgs[1] as any)[0].data.toolCallId).toBe('tc-b');

    // Second LLM turn received both tool results in messages
    expect(provider.chatStream).toHaveBeenCalledTimes(2);
    const turn2Messages = (
      provider.chatStream.mock.calls[1] as unknown as unknown[][]
    )[0] as Array<{
      role: string;
      toolCallId?: string;
      toolCalls?: unknown[];
    }>;
    // The assistant message should carry both tool calls
    const assistantMsg = turn2Messages.find((m) => m.role === 'assistant' && m.toolCalls);
    expect(assistantMsg?.toolCalls).toHaveLength(2);
    // Both tool result messages should be present
    const toolResultMsgs = turn2Messages.filter((m) => m.role === 'tool');
    expect(toolResultMsgs).toHaveLength(2);

    // Final done event present
    const done = events.find((e) => (e as { type: string }).type === 'done');
    expect(done).toBeDefined();
  });

  // 28b ---------------------------------------------------------------------
  it.each([
    {
      shape: 'one tool call',
      calls: [{ id: 'tc-a', name: 'search_knowledge_base', arguments: { query: 'react' } }],
    },
    {
      shape: 'parallel tool calls',
      calls: [
        { id: 'tc-a', name: 'search_knowledge_base', arguments: { query: 'react' } },
        { id: 'tc-b', name: 'get_weather', arguments: { city: 'London' } },
      ],
    },
  ])(
    'carries the turn’s thinking blocks onto the assistant message it replays ($shape)',
    async ({ calls }) => {
      const reasoning = [
        { type: 'thinking', thinking: '', signature: 'sig-1' },
        { type: 'redacted_thinking', data: 'opaque' },
      ];
      const provider = mockProvider([
        [
          ...calls.map((toolCall) => ({ type: 'tool_call', toolCall })),
          {
            type: 'done',
            usage: { inputTokens: 20, outputTokens: 5 },
            finishReason: 'tool_use',
            reasoning,
          },
        ],
        [
          { type: 'text', content: 'Done.' },
          { type: 'done', usage: { inputTokens: 40, outputTokens: 10 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

      await collect(streamChat(baseRequest));

      expect(provider.chatStream).toHaveBeenCalledTimes(2);
      const turn2Messages = (
        provider.chatStream.mock.calls[1] as unknown as unknown[][]
      )[0] as Array<{
        role: string;
        toolCalls?: unknown[];
        reasoning?: unknown;
      }>;
      const assistantMsg = turn2Messages.find((m) => m.role === 'assistant' && m.toolCalls);
      expect(assistantMsg?.toolCalls).toHaveLength(calls.length);
      expect(assistantMsg?.reasoning).toEqual(reasoning);
    }
  );

  // 29 ----------------------------------------------------------------------
  it('parallel tool calls: any skipFollowup result short-circuits after all dispatches', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-x', name: 'tool_a', arguments: {} },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-y', name: 'tool_b', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ success: true, data: {} })
      .mockResolvedValueOnce({ success: true, data: {}, skipFollowup: true });

    const events = await collect(streamChat(baseRequest));

    // chatStream only called once — no follow-up turn
    expect(provider.chatStream).toHaveBeenCalledTimes(1);

    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('capability_results');
    expect(types).toContain('done');
  });

  // 30 ----------------------------------------------------------------------
  it('parallel tool calls: one rejection in Promise.allSettled returns error result for that tool', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-ok', name: 'good_tool', arguments: {} },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-fail', name: 'bad_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
      ],
      // Turn 2: LLM handles the mixed results
      [
        { type: 'text', content: 'One tool failed.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ success: true, data: { ok: true } })
      .mockRejectedValueOnce(new Error('Capability crashed'));

    const events = await collect(streamChat(baseRequest));

    const capResults = events.find(
      (e) => (e as { type: string }).type === 'capability_results'
    ) as {
      type: 'capability_results';
      results: Array<{
        capabilitySlug: string;
        result: { success: boolean; error?: { code: string } };
      }>;
    };

    // test-review:accept tobe_true — boolean field `success` on CapabilityResult; structural assertion on capability outcome
    expect(capResults.results[0].result.success).toBe(true);
    expect(capResults.results[1].result.success).toBe(false);
    expect(capResults.results[1].result.error?.code).toBe('execution_error');

    // LLM still gets a follow-up turn with both results
    expect(provider.chatStream).toHaveBeenCalledTimes(2);
  });

  // 30b — Phase 2 of consumer-chat-approvals (parallel path) ---------------
  it('parallel tool calls: run_workflow pause yields approval_required even when batched with another tool', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Looking and starting refund. ' },
        {
          type: 'tool_call',
          toolCall: {
            id: 'tc-search',
            name: 'search_knowledge_base',
            arguments: { query: 'refund' },
          },
        },
        {
          type: 'tool_call',
          toolCall: {
            id: 'tc-rw',
            name: 'run_workflow',
            arguments: { workflowSlug: 'refund-flow' },
          },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const pendingApprovalData = {
      status: 'pending_approval',
      executionId: 'exec-par',
      stepId: 'step-1',
      prompt: 'Refund?',
      expiresAt: '2030-01-01T00:00:00.000Z',
      approveToken: 'ta',
      rejectToken: 'tr',
    };

    vi.mocked(capabilityDispatcher.dispatch).mockImplementation((slug: string) => {
      if (slug === 'run_workflow') {
        return Promise.resolve({
          success: true,
          data: pendingApprovalData,
          skipFollowup: true,
        });
      }
      return Promise.resolve({ success: true, data: { results: [] } });
    });

    const events = await collect(streamChat(baseRequest));

    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('capability_results');
    expect(types).toContain('approval_required');
    expect(types).toContain('done');

    const approvalEvent = events.find(
      (e) => (e as { type: string }).type === 'approval_required'
    ) as { type: 'approval_required'; pendingApproval: typeof pendingApprovalData };
    expect(approvalEvent.pendingApproval.executionId).toBe('exec-par');

    // Synthetic assistant message persisted with pendingApproval
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const syntheticAssistant = createCalls.find(
      (c: any) =>
        c[0].data.role === 'assistant' && c[0].data.metadata && c[0].data.metadata.pendingApproval
    );
    expect(syntheticAssistant).toBeDefined();

    // skipFollowup short-circuit kicked in — only one chatStream call
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
  });

  // 31 ----------------------------------------------------------------------
  it('single tool call still uses backward-compatible capability_result event', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-single', name: 'one_tool', arguments: { x: 1 } },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    const events = await collect(streamChat(baseRequest));

    // Should use singular capability_result, NOT capability_results
    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('capability_result');
    expect(types).not.toContain('capability_results');
  });

  // ---------------------------------------------------------------------------
  // Mid-stream retry & recovery
  // ---------------------------------------------------------------------------

  describe('Mid-stream retry & recovery', () => {
    it('retries with fallback provider when stream fails mid-turn', async () => {
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        chatStream: vi.fn(async function* () {
          yield { type: 'text', content: 'partial...' };
          throw new Error('Connection reset');
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'Recovered response' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
        ],
      ]);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

      const events = await collect(streamChat(baseRequest));
      const types = (events as Array<{ type: string }>).map((e) => e.type);

      // Should emit warning about retry, then content from fallback
      expect(types).toContain('warning');
      const warning = (events as Array<{ type: string; code?: string }>).find(
        (e) => e.type === 'warning' && e.code === 'provider_retry'
      );
      expect(warning).toBeDefined();

      // Should have content from the fallback provider, not the partial
      const contentEvents = (events as Array<{ type: string; delta?: string }>).filter(
        (e) => e.type === 'content'
      );
      // The partial "partial..." is from the failing stream before error;
      // after retry, "Recovered response" from fallback
      expect(contentEvents.some((e) => e.delta === 'Recovered response')).toBe(true);

      expect(types).toContain('done');
      // The mid-stream failover fetches the agent's own fallback with its
      // provenance, so the call-time gate evaluates it as an explicit fallback
      // of the primary it replaces (§120 t-741).
      expect(getProvider).toHaveBeenCalledWith('openai', {
        task: 'chat',
        source: 'explicit',
        primarySlug: 'anthropic',
      });
    });

    it('preserves the citation accumulator across mid-stream provider fallback', async () => {
      // Turn 1: primary provider throws mid-stream → fallback to provider B,
      // which emits a tool_call. Tool dispatches successfully, returns one
      // chunk. Turn 2: provider B emits final text with [1].
      //
      // The citations array is initialised outside the inner stream-retry
      // loop, so a successful fallback path must still produce a citations
      // event keyed to the chunk dispatched after recovery.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        chatStream: vi.fn(async function* () {
          yield { type: 'text', content: 'partial...' };
          throw new Error('Connection reset');
        }),
      };
      const fallbackProvider = mockProvider([
        // Recovery turn 1: tool_call only
        [
          {
            type: 'tool_call',
            toolCall: {
              id: 'tc1',
              name: 'search_knowledge_base',
              arguments: { query: 'tenancy' },
            },
          },
          { type: 'done', usage: { inputTokens: 20, outputTokens: 0 }, finishReason: 'tool_use' },
        ],
        // Recovery turn 2: final answer that cites the retrieved chunk
        [
          { type: 'text', content: 'Deposits must be protected within 30 days [1].' },
          { type: 'done', usage: { inputTokens: 50, outputTokens: 10 }, finishReason: 'stop' },
        ],
      ]);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: {
          results: [
            {
              chunkId: 'c1',
              documentId: 'd1',
              documentName: 'Tenancy Guide',
              content: 'Deposits must be protected within 30 days of receipt.',
              patternNumber: null,
              patternName: null,
              section: 'Page 12',
              similarity: 0.91,
            },
          ],
        },
      });

      const events = (await collect(streamChat(baseRequest))) as Array<{
        type: string;
        citations?: Array<{ marker: number; chunkId: string }>;
      }>;
      const citationEvents = events.filter((e) => e.type === 'citations');
      expect(citationEvents).toHaveLength(1);
      expect(citationEvents[0].citations!).toEqual([
        expect.objectContaining({ marker: 1, chunkId: 'c1' }),
      ]);

      // Sanity: the fallback warning fires before citations.
      const types = events.map((e) => e.type);
      expect(types.indexOf('warning')).toBeLessThan(types.indexOf('citations'));
      expect(types.indexOf('citations')).toBeLessThan(types.indexOf('done'));
    });

    it('records circuit breaker failure on stream error before retrying', async () => {
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new Error('Provider down');
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'OK' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

      await collect(streamChat(baseRequest));

      // Circuit breaker should have recorded failure for the failing provider
      expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
      // And success exactly once for the recovered stream
      expect(mockBreaker.recordSuccess).toHaveBeenCalledTimes(1);
    });

    it('credits the success to the provider that served the turn, not the primary that failed', async () => {
      // Crediting the primary cleared the failure it had just recorded, so a
      // primary failing every first attempt never tripped its breaker (§120
      // t-744 review). Each provider gets its own breaker here, keyed the way
      // the manager keys them.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new Error('Provider down');
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'OK' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);
      const breakers = new Map<string, { recordSuccess: Mock; recordFailure: Mock }>();
      (getBreaker as ReturnType<typeof vi.fn>).mockImplementation((key: string) => {
        if (!breakers.has(key)) {
          breakers.set(key, { recordSuccess: vi.fn(), recordFailure: vi.fn() });
        }
        return breakers.get(key);
      });
      vi.mocked(getProviderIfBreakerClosed).mockResolvedValueOnce({
        provider: fallbackProvider as never,
        breakerKey: 'openai#org:a',
      });

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
        breakerKey: 'anthropic#org:a',
      });

      try {
        await collect(streamChat(baseRequest));

        expect(breakers.get('anthropic#org:a')?.recordFailure).toHaveBeenCalledTimes(1);
        expect(breakers.get('anthropic#org:a')?.recordSuccess).not.toHaveBeenCalled();
        expect(breakers.get('openai#org:a')?.recordSuccess).toHaveBeenCalledTimes(1);
      } finally {
        // `clearAllMocks` in beforeEach does not restore implementations, so a
        // failing assertion must not leave the Map-backed breaker behind: put
        // back the module mock's default.
        (getBreaker as ReturnType<typeof vi.fn>).mockImplementation(() => ({
          recordSuccess: vi.fn(),
          recordFailure: vi.fn(),
          canAttempt: vi.fn(() => true),
          state: 'closed',
        }));
      }
    });

    it("skips a fallback whose credential's breaker is open and serves the turn from the next", async () => {
      // §120 t-744: one unusable fallback must not end a turn a later one could
      // serve — the skip-and-continue getProviderWithFallbacks already does.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new Error('Provider down');
        }),
      };
      const healthy = mockProvider([
        [
          { type: 'text', content: 'From groq' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai', 'groq'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      vi.mocked(getProviderIfBreakerClosed).mockImplementation(async (slug: string) =>
        slug === 'openai' ? null : { provider: healthy as never, breakerKey: slug }
      );

      try {
        const events = (await collect(streamChat(baseRequest))) as Array<{
          type: string;
          delta?: string;
        }>;

        expect(events.some((e) => e.type === 'content' && e.delta === 'From groq')).toBe(true);
        expect(events.some((e) => e.type === 'error')).toBe(false);
        expect(vi.mocked(getProviderIfBreakerClosed).mock.calls.map((c) => c[0])).toEqual([
          'openai',
          'groq',
        ]);
      } finally {
        restoreFailoverHelper();
      }
    });

    it('never retries the provider that just failed, even when it is also in the fallback list', async () => {
      // getProviderWithFallbacks may have served the turn FROM a fallback; that
      // slug is still in the list it copies, and must not be re-chosen.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new Error('Provider down');
        }),
      };
      const healthy = mockProvider([
        [
          { type: 'text', content: 'From B' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['fallback-a', 'fallback-b'] })
      );
      // The primary's breaker was open, so fallback-a served first, and failed.
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'fallback-a',
      });
      vi.mocked(getProviderIfBreakerClosed).mockImplementation(async (slug: string) => ({
        provider: (slug === 'fallback-a' ? failingProvider : healthy) as never,
        breakerKey: slug,
      }));

      try {
        await collect(streamChat(baseRequest));

        expect(vi.mocked(getProviderIfBreakerClosed).mock.calls.map((c) => c[0])).toEqual([
          'fallback-b',
        ]);
      } finally {
        restoreFailoverHelper();
      }
    });
    it('does not fail over or trip the breaker on a request-fault provider error', async () => {
      // A truncation is about the agent's `maxTokens`, not the provider's
      // health: the cap travels with the request, so every fallback rejects
      // it identically. Failing over would bill three full-cap calls and show
      // the visitor two `content_reset` wipes; recording a breaker failure
      // per attempt would open the provider for every OTHER agent using it
      // (`failureThreshold: 5`) over one agent's misconfiguration. #587
      // made this reachable on the OpenAI-compatible adapter.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('hit max_completion_tokens before a complete response', {
            code: 'truncated_no_output',
            retriable: false,
          });
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'OK' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

      const events = await collect(streamChat(baseRequest));

      const typed = events as Array<{ type: string; code?: string; reason?: string }>;
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
      expect(fallbackProvider.chatStream).not.toHaveBeenCalled();
      expect(typed.some((e) => e.type === 'warning' && e.code === 'provider_retry')).toBe(false);
      // Surfaces as an error rather than silently ending the turn.
      expect(typed.some((e) => e.type === 'error')).toBe(true);
      // And wipes whatever fragment was streamed, so the live view agrees
      // with the error marker a reload will show.
      expect(typed.some((e) => e.type === 'content_reset' && e.reason === 'request_fault')).toBe(
        true
      );
    });

    it('does not fail over or trip the breaker when the call-time gate refuses the provider', async () => {
      // §120 t-741. A refusal is the deployment's policy, not the provider's
      // health: failing over to the next provider is the reroute the gate
      // exists to rule out, and a breaker failure would let one org's policy
      // open the circuit for every org on that slug.
      const refusedProvider = {
        name: 'refused',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderCallRefusedError('anthropic');
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'OK' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: refusedProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

      const events = await collect(streamChat(baseRequest));

      const typed = events as Array<{ type: string; code?: string }>;
      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
      expect(getProvider).not.toHaveBeenCalled();
      expect(fallbackProvider.chatStream).not.toHaveBeenCalled();
      expect(typed.some((e) => e.type === 'error' && e.code === 'provider_not_permitted')).toBe(
        true
      );
    });

    it('does not trip the breaker when the CLIENT aborts the stream', async () => {
      // A cancelled stream says nothing about provider health. The abort check
      // used to sit AFTER `recordFailure()`, so every visitor who pressed
      // stop, closed the tab or navigated away mid-answer scored a failure
      // against the provider — and at `failureThreshold: 5`, five of those
      // open the circuit for every agent on that slug, not just this one.
      const failingProvider = {
        name: 'aborting',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          throw err;
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));

      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
    });

    it("does NOT mistake a provider error mentioning 'aborted' for a client abort", async () => {
      // The breaker suppression must not be reachable by anything the provider
      // can put in a message. `isClientAbort` falls back to a substring test
      // only when there is no signal to consult — with a live, un-aborted
      // signal, a 400 echoing user text stays a provider failure.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('the upload was aborted by the remote host', {
            code: 'http_502',
            status: 502,
            retriable: true,
          });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat({ ...baseRequest, signal: new AbortController().signal }));

      expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
    });

    it("does NOT mistake an 'aborted'-mentioning provider error for a client abort WITHOUT a signal", async () => {
      // The signal-less path is real: the evaluation runner spreads `signal`
      // conditionally, so a run that supplies none reaches here with
      // `request.signal === undefined`. The sibling test above only proves the
      // signal-present case; a `ProviderError` states its own kind via `code`,
      // which is what covers this one.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('upstream reported the transfer was aborted', {
            code: 'http_502',
            status: 502,
            retriable: true,
          });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      // No `signal` on the request at all.
      await collect(streamChat(baseRequest));

      expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
    });

    it("treats an adapter's own aborted ProviderError as a client abort", async () => {
      // What both shipped adapters actually raise for an in-flight abort.
      const failingProvider = {
        name: 'aborting',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('request aborted', { code: 'aborted', retriable: false });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));

      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
    });

    it('treats an aborted signal as a client abort whatever the error looks like', async () => {
      // The authoritative half: if the caller hung up, the shape of the error
      // the provider happened to raise is irrelevant.
      const controller = new AbortController();
      controller.abort();

      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('socket closed', { code: 'http_500', status: 500 });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat({ ...baseRequest, signal: controller.signal }));

      expect(mockBreaker.recordFailure).not.toHaveBeenCalled();
    });

    it('still trips the breaker on a genuine provider failure', async () => {
      // The other half: moving the abort check must not stop real failures
      // reaching the breaker, which is the whole point of having one.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('service unavailable', {
            code: 'http_503',
            status: 503,
            retriable: true,
          });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));

      expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
    });

    it("records the first provider's spend before failing over to the next", async () => {
      // The gap #592 named, one branch over from where #593 closed it. Cost
      // logging on error used to sit INSIDE the request-fault branch, which
      // returns without failing over. An error that carries usage and is NOT a
      // request fault takes the failover path instead — so the first
      // provider's spend was dropped and the turn logged only the fallback's,
      // under-reporting a turn that was billed twice.
      //
      // `http_500` with usage attached is the shape: the provider streamed,
      // billed, then failed. Retriable, so failing over is right; the charge
      // is real either way.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('upstream exploded mid-stream', {
            code: 'http_500',
            status: 500,
            retriable: true,
            usage: { inputTokens: 400, outputTokens: 900 },
          });
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'OK' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

      await collect(streamChat(baseRequest));
      await Promise.resolve();
      await Promise.resolve();

      // Two real charges, two rows — not one.
      expect(logCost).toHaveBeenCalledTimes(2);
      expect(logCost).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: CostOperation.CHAT,
          inputTokens: 400,
          outputTokens: 900,
        })
      );
      // The failover itself is unchanged: this IS a provider-health failure,
      // so the breaker still hears about it and the fallback still runs.
      expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
      expect(fallbackProvider.chatStream).toHaveBeenCalled();
    });

    it('records spend on a terminal stream error with no fallback left', async () => {
      // The other uncovered exit. Same error, no fallback configured: the
      // handler throws straight out, and the charge went with it.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('upstream exploded mid-stream', {
            code: 'http_500',
            status: 500,
            retriable: true,
            usage: { inputTokens: 111, outputTokens: 222 },
          });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));
      await Promise.resolve();
      await Promise.resolve();

      expect(logCost).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 111, outputTokens: 222 })
      );
    });

    it('logs nothing extra when the error carries no usage', async () => {
      // Most errors do not know what they cost — a 401, a connection refused,
      // anything raised before the model produced output. A zeroed row would
      // tell the dashboard the turn was free, which is worse than no row.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('unauthorized', { code: 'http_401', status: 401 });
        }),
      };

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));
      await Promise.resolve();
      await Promise.resolve();

      expect(logCost).not.toHaveBeenCalled();
    });

    it('keeps error markers out of the prompt on the next turn', async () => {
      // The marker exists so the CLIENT can render a failed turn. Feeding
      // "[An error occurred...]" back to the model burns context and invites
      // imitation for the rest of the conversation — and now that every
      // ProviderError persists one, it would happen on ordinary 429/503
      // exhaustion too, where previously no row existed at all.
      (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: 'm1',
          role: 'user',
          content: 'first question',
          metadata: null,
          createdAt: new Date(),
        },
        {
          id: 'm2',
          role: 'assistant',
          content: '[An error occurred and the response could not be completed.]',
          metadata: { error: true, errorCode: 'truncated_no_output' },
          createdAt: new Date(),
        },
      ]);

      const provider = mockProvider([
        [
          { type: 'text', content: 'ok' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));

      const sent = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Array<{
        content: string;
      }>;
      expect(sent.some((m) => String(m.content).includes('An error occurred'))).toBe(false);
      // The genuine turn is still there — this filters markers, not history.
      expect(sent.some((m) => String(m.content).includes('first question'))).toBe(true);
    });

    it('cost-logs a truncated turn the vendor already billed', async () => {
      // The `done` chunk normally carries usage and never arrives here, so
      // the turn was charged and AiCostLog showed nothing. The guard attaches
      // what the provider reported; this asserts it reaches logCost.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('hit max_completion_tokens', {
            code: 'truncated_no_output',
            retriable: false,
            usage: { inputTokens: 320, outputTokens: 2048 },
          });
        }),
      };

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));

      expect(logCost).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 320, outputTokens: 2048 })
      );
    });

    it('persists an error marker so a request fault does not orphan the user turn', async () => {
      // The user message is persisted up front, and this path returns early.
      // Without a marker the conversation reloads as a question with no
      // answer at all — the exact thing the generic crash path already
      // guards against ("no orphaned user message with no response").
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('hit max_completion_tokens', {
            code: 'truncated_no_output',
            retriable: false,
          });
        }),
      };

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      await collect(streamChat(baseRequest));

      const created = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
      const marker = created.find(
        (c) => (c[0] as { data?: { role?: string } })?.data?.role === 'assistant'
      );
      expect(marker).toBeDefined();
      expect(
        (marker?.[0] as { data: { metadata: Record<string, unknown> } }).data.metadata
      ).toMatchObject({ error: true, errorCode: 'truncated_no_output' });
    });

    it('still fails over on a non-retriable error that IS about the provider', async () => {
      // The guard above is a code list, not the `retriable` flag, precisely
      // so this keeps working: `toProviderError` marks every 4xx
      // non-retriable, and routing around a provider whose key has gone stale
      // is exactly what a fallback is for.
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('invalid api key', {
            code: 'http_401',
            status: 401,
            retriable: false,
          });
        }),
      };
      const fallbackProvider = mockProvider([
        [
          { type: 'text', content: 'OK' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);

      const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
      (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallbackProvider);

      const events = await collect(streamChat(baseRequest));

      const typed = events as Array<{ type: string; code?: string }>;
      expect(mockBreaker.recordFailure).toHaveBeenCalledTimes(1);
      expect(typed.some((e) => e.type === 'warning' && e.code === 'provider_retry')).toBe(true);
    });

    it('does not retry on AbortError — rethrows immediately', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';

      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw abortError;
        }),
      };

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      const events = await collect(streamChat(baseRequest));
      const types = (events as Array<{ type: string }>).map((e) => e.type);

      // start event is emitted before the stream, then internal_error
      expect(types).toContain('start');
      expect(types[types.length - 1]).toBe('error');
      expect(events[events.length - 1]).toMatchObject({ type: 'error', code: 'internal_error' });
      // Should NOT call getProvider for fallback
      expect(getProvider).not.toHaveBeenCalled();
    });

    it('surfaces error when no fallback providers remain', async () => {
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new Error('Provider error');
        }),
      };

      // No fallback providers
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });

      const events = await collect(streamChat(baseRequest));
      const last = events[events.length - 1];

      expect(last).toMatchObject({ type: 'error', code: 'internal_error' });
      expect(getProvider).not.toHaveBeenCalled();
    });

    it('surfaces error when fallback provider fails to load', async () => {
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new Error('Stream error');
        }),
      };

      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: ['openai'] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      (getProvider as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('Provider not configured')
      );

      const events = await collect(streamChat(baseRequest));
      const last = events[events.length - 1];

      expect(last).toMatchObject({ type: 'error', code: 'internal_error' });
    });
  });
});

// ---------------------------------------------------------------------------
// Batch A — Runtime robustness
// ---------------------------------------------------------------------------

describe('mid-loop budget re-check', () => {
  it('yields budget_exceeded when budget is exceeded after a tool call iteration', async () => {
    // Arrange: budget is OK initially, then fails on re-check (after tool iteration)
    let budgetCallCount = 0;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (checkBudget as ReturnType<typeof vi.fn>).mockImplementation(() => {
      budgetCallCount++;
      if (budgetCallCount === 1) {
        return Promise.resolve({ withinBudget: true, spent: 5, limit: 10, remaining: 5 });
      }
      return Promise.resolve({ withinBudget: false, spent: 11, limit: 10, remaining: -1 });
    });

    // Tool call script: LLM calls a tool, then the budget check should fire before next iteration
    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
        { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: 'result',
    });

    const events = await collect(streamChat(baseRequest));
    const errorEvt = events.find((e: unknown) => (e as Record<string, unknown>).type === 'error');

    expect(errorEvt).toMatchObject({
      type: 'error',
      code: 'budget_exceeded',
    });
    expect(budgetCallCount).toBe(2);
  });

  it.each([
    ['org_budget_exceeded', { orgCapExceeded: true }],
    ['global_budget_exceeded', { globalCapExceeded: true }],
  ])('yields %s when that cap is reached after a tool call iteration', async (code, flags) => {
    let budgetCallCount = 0;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (checkBudget as ReturnType<typeof vi.fn>).mockImplementation(() => {
      budgetCallCount++;
      if (budgetCallCount === 1) {
        return Promise.resolve({ withinBudget: true, spent: 5, limit: null, remaining: null });
      }
      return Promise.resolve({
        withinBudget: false,
        spent: 6,
        limit: null,
        remaining: null,
        ...flags,
      });
    });
    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
        { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: 'result',
    });

    const events = await collect(streamChat(baseRequest));
    const errorEvt = events.find((e: unknown) => (e as Record<string, unknown>).type === 'error');

    expect(errorEvt).toMatchObject({ type: 'error', code });
    expect(budgetCallCount).toBe(2);
  });

  it.each([
    ['goes on', { orgCapExceeded: true, globalCapExceeded: true }, false],
    ['stops', { orgCapExceeded: true, agentCapExceeded: true, limit: 1 }, true],
  ])(
    "%s on the org's own key when caps are reached mid-loop, as its agent's cap says (§137)",
    async (_label, flags, stops) => {
      let budgetCallCount = 0;
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (checkBudget as ReturnType<typeof vi.fn>).mockImplementation(() => {
        budgetCallCount++;
        return Promise.resolve(
          budgetCallCount === 1
            ? { withinBudget: true, spent: 0, limit: null, remaining: null }
            : { withinBudget: false, spent: 1, limit: null, remaining: null, ...flags }
        );
      });
      const provider = mockProvider([
        [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
          { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } },
        ],
        [
          { type: 'text', content: 'Answer' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      vi.mocked(usesOrgOwnKey).mockImplementation((p) => p === provider);
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: 'result',
      });

      try {
        const events = await collect(streamChat(baseRequest));
        const error = events.find((e) => (e as { type: string }).type === 'error');

        if (stops) {
          // The agent's cap is the one that holds an own-key turn.
          expect(error).toMatchObject({ code: 'budget_exceeded' });
          expect(provider.chatStream).toHaveBeenCalledTimes(1);
        } else {
          expect(error).toBeUndefined();
          expect(events).toContainEqual({ type: 'content', delta: 'Answer' });
        }
      } finally {
        vi.mocked(usesOrgOwnKey).mockImplementation(() => false);
      }
    }
  );

  it('keeps going on a local provider when a cap is reached mid-loop', async () => {
    // A reached cap stops paid calls; the local provider serving this turn
    // costs nothing, so the tool loop carries on.
    let budgetCallCount = 0;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (checkBudget as ReturnType<typeof vi.fn>).mockImplementation(() => {
      budgetCallCount++;
      return Promise.resolve(
        budgetCallCount === 1
          ? { withinBudget: true, spent: 0, limit: null, remaining: null }
          : { withinBudget: false, spent: 1, limit: null, remaining: null, orgCapExceeded: true }
      );
    });
    const provider = {
      ...mockProvider([
        [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
          { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } },
        ],
        [
          { type: 'text', content: 'Answer' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]),
      isLocal: true,
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'ollama',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: 'result',
    });

    const events = await collect(streamChat(baseRequest));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
    expect(provider.chatStream).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual({ type: 'content', delta: 'Answer' });
  });

  it('yields budget_exceeded_per_turn when agent.maxCostPerTurnUsd is breached mid-loop', async () => {
    // Improvement #39 runaway-loop guard. After each LLM iteration the
    // handler increments a per-turn cost accumulator (via
    // `calculateCost`) and checks against the agent's
    // `maxCostPerTurnUsd`. On breach: emit the discrete event, persist a
    // partial assistant message, fire the chat webhook, and return —
    // without dispatching the requested tool.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 0.1,
      limit: 100,
      remaining: 99.9,
    });
    // Default mock fixture returns `totalCostUsd: 0.03`. Set the cap to
    // 0.02 so the first iteration's cost ($0.03) immediately crosses.
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ maxCostPerTurnUsd: 0.02 })
    );

    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
        { type: 'done', usage: { inputTokens: 1000, outputTokens: 500 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: 'result',
    });

    const events = await collect(streamChat(baseRequest));
    const breach = events.find(
      (e: unknown) => (e as Record<string, unknown>).type === 'budget_exceeded_per_turn'
    );

    expect(breach).toMatchObject({
      type: 'budget_exceeded_per_turn',
      code: 'budget_exceeded_per_turn',
      usedUsd: 0.03,
      limitUsd: 0.02,
    });
    expect((breach as { message: string }).message).toMatch(/per-turn cost limit/);

    // Tool MUST NOT be dispatched — the cap fires AFTER the LLM cost
    // is recorded but BEFORE the iteration's tools are dispatched.
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();

    // Fires the chat-specific webhook so partners can wire Slack /
    // PagerDuty separately from the generic `budget_exceeded` event.
    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      'chat_budget_exceeded_per_turn',
      expect.objectContaining({
        agentId: 'agent-1',
        agentSlug: 'helper',
        // The turn's owner, so erasure finds the delivery after the
        // conversation is deleted (t-792).
        userId: 'u1',
        usedUsd: 0.03,
        limitUsd: 0.02,
      })
    );

    // Persists a partial assistant message with the cap-breach marker
    // so a reload renders the "stopped early" state correctly. Note
    // there are now TWO assistant rows on a tool-call breach: the
    // first row records the tool_calls envelope (so any later turn
    // sees a valid `tool_calls` block if the user re-engages), and
    // the second is the cap-breach marker that this test looks at.
    const assistantPersists = vi
      .mocked(prisma.aiMessage.create)
      .mock.calls.filter(
        (call) => (call[0] as { data: { role: string } }).data.role === 'assistant'
      );
    expect(assistantPersists.length).toBeGreaterThanOrEqual(1);
    const persistedAssistant = assistantPersists.find((call) => {
      const meta = (call[0] as { data: { metadata?: { endedReason?: string } } }).data.metadata;
      return meta?.endedReason === 'budget_exceeded';
    });
    expect(persistedAssistant).toBeDefined();
    const persistedMeta = (persistedAssistant?.[0] as { data: { metadata: unknown } }).data
      .metadata as {
      endedReason?: string;
      budgetExceededDetail?: { usedUsd: number; limitUsd: number };
    };
    expect(persistedMeta.endedReason).toBe('budget_exceeded');
    expect(persistedMeta.budgetExceededDetail).toEqual({ usedUsd: 0.03, limitUsd: 0.02 });
  });

  it('yields budget_exceeded_per_turn BEFORE done when a text-only terminal turn breaches the cap', async () => {
    // Regression guard: the mid-loop cap check only fires after a
    // tool-call iteration, so text-only Q&A turns (the common shape
    // for advisor agents) could silently exceed the cap. The terminal
    // path now emits the breach event *before* `done` so the UI's cap
    // handler sets the error panel and `done` then updates the
    // message's cost / tokenUsage strip. Order matters: the UI's
    // `done` handler `return`s from the SSE read loop, so anything
    // after `done` is dropped client-side; cap-before-done lets both
    // events land.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 0.1,
      limit: 100,
      remaining: 99.9,
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ maxCostPerTurnUsd: 0.02 })
    );

    const provider = mockProvider([
      // Single iteration, text-only — no tool_calls, terminal turn.
      // Default mock fixture's calculateCost returns 0.03 for this
      // usage; cap is 0.02 → terminal cap path must fire.
      [
        { type: 'text', content: 'Pattern 3 is the supervisor pattern...' },
        { type: 'done', usage: { inputTokens: 1000, outputTokens: 500 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const doneIdx = events.findIndex(
      (e: unknown) => (e as Record<string, unknown>).type === 'done'
    );
    const breachIdx = events.findIndex(
      (e: unknown) => (e as Record<string, unknown>).type === 'budget_exceeded_per_turn'
    );

    expect(doneIdx).toBeGreaterThanOrEqual(0);
    expect(breachIdx).toBeGreaterThanOrEqual(0);
    // Order: breach before done. The UI's `done` branch returns from
    // the SSE read loop, so anything after `done` is dropped; placing
    // the cap event first lets the UI set the error panel and then
    // process `done` to update the message's cost/usage strip.
    expect(breachIdx).toBeLessThan(doneIdx);

    const breach = events[breachIdx] as Record<string, unknown>;
    expect(breach).toMatchObject({
      type: 'budget_exceeded_per_turn',
      code: 'budget_exceeded_per_turn',
      usedUsd: 0.03,
      limitUsd: 0.02,
    });

    // Webhook still fires on terminal-turn breach.
    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      'chat_budget_exceeded_per_turn',
      expect.objectContaining({
        agentId: 'agent-1',
        agentSlug: 'helper',
        // The turn's owner, so erasure finds the delivery after the
        // conversation is deleted (t-792).
        userId: 'u1',
        usedUsd: 0.03,
        limitUsd: 0.02,
      })
    );
  });

  it('names an embed visitor on the per-turn webhook as embedVisitorId, with userId null (t-792)', async () => {
    // A visitor is not a `User`: a subscriber reading `userId` as one gets
    // `null`, and the visitor arrives as `embedVisitorId`, as on the chat
    // hook events.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 0.1,
      limit: 100,
      remaining: 99.9,
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ maxCostPerTurnUsd: 0.02 })
    );
    const provider = mockProvider([
      [
        { type: 'text', content: 'An answer' },
        { type: 'done', usage: { inputTokens: 1000, outputTokens: 500 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, userId: 'embed_deadbeefdeadbeef' }));

    expect(dispatchWebhookEvent).toHaveBeenCalledWith(
      'chat_budget_exceeded_per_turn',
      expect.objectContaining({ userId: null, embedVisitorId: 'embed_deadbeefdeadbeef' })
    );
  });

  it('does NOT yield budget_exceeded_per_turn on a terminal turn that stays under the cap', async () => {
    // Counter-test for the new terminal cap check: when the turn's
    // cost lands under the cap, no breach event fires.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 0.1,
      limit: 100,
      remaining: 99.9,
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ maxCostPerTurnUsd: 10 }) // generous cap
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Cheap answer.' },
        { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const breach = events.find(
      (e: unknown) => (e as Record<string, unknown>).type === 'budget_exceeded_per_turn'
    );
    expect(breach).toBeUndefined();
  });

  it('does NOT enforce a per-turn cap when both agent + settings have no value set', async () => {
    // Default makeAgent leaves `maxCostPerTurnUsd` unset; the global
    // settings mock returns no `defaultMaxCostPerTurnUsd`. The cap
    // resolver returns undefined, so the breach event must never
    // fire and the tool loop proceeds as normal.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 0.1,
      limit: 100,
      remaining: 99.9,
    });

    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
        { type: 'done', usage: { inputTokens: 1000, outputTokens: 500 } },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 50, outputTokens: 20 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: 'result',
    });

    const events = await collect(streamChat(baseRequest));
    const breach = events.find(
      (e: unknown) => (e as Record<string, unknown>).type === 'budget_exceeded_per_turn'
    );
    expect(breach).toBeUndefined();
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledTimes(1);
  });

  it('acquires budget lock for mid-loop re-check (not just initial check)', async () => {
    // Arrange: budget OK on initial and mid-loop check; tool call triggers mid-loop path
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: true,
      spent: 5,
      limit: 100,
      remaining: 95,
    });

    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
        { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 50, outputTokens: 20 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: 'result',
    });

    // Act
    await collect(streamChat(baseRequest));

    // Assert: lock acquired at least twice — once for initial check, once for mid-loop.
    // beforeEach calls vi.clearAllMocks(), so this count starts fresh each test.
    expect(vi.mocked(withAgentBudgetLock).mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('output guard ordering', () => {
  it('does not log cost when output guard blocks the response', async () => {
    // Arrange: output guard flags the response and agent has block mode
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ outputGuardMode: 'block', topicBoundaries: ['forbidden-topic'] })
    );
    (scanOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      flagged: true,
      topicMatches: ['forbidden-topic'],
      builtInMatches: [],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'This mentions forbidden-topic.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 20 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const errorEvt = events.find((e: unknown) => (e as Record<string, unknown>).type === 'error');

    expect(errorEvt).toMatchObject({ type: 'error', code: 'output_blocked' });
    // logCost should NOT have been called because guard blocked before cost logging
    expect(logCost).not.toHaveBeenCalled();
  });
});

describe('citation guard', () => {
  it("yields citation_required error when citationGuardMode='block' and the response under-cites", async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ citationGuardMode: 'block' })
    );
    (scanCitations as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      underCited: true,
      hallucinatedMarkers: [],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'I checked but did not cite anything.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 8 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const errorEvt = events.find((e: unknown) => (e as Record<string, unknown>).type === 'error');
    expect(errorEvt).toMatchObject({ type: 'error', code: 'citation_required' });
    expect(errorEvt).toMatchObject({
      message: expect.stringContaining('did not cite'),
    });
    // No `done` event when blocked.
    const doneEvt = events.find((e: unknown) => (e as Record<string, unknown>).type === 'done');
    expect(doneEvt).toBeUndefined();
  });

  it("yields citation_missing warning when citationGuardMode='warn_and_continue' and the response under-cites", async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ citationGuardMode: 'warn_and_continue' })
    );
    (scanCitations as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      underCited: true,
      hallucinatedMarkers: [],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'I checked but did not cite anything.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 8 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const warningEvt = events.find(
      (e: unknown) =>
        (e as Record<string, unknown>).type === 'warning' &&
        (e as Record<string, unknown>).code === 'citation_missing'
    );
    expect(warningEvt).toMatchObject({ type: 'warning', code: 'citation_missing' });
    // Stream still completes.
    expect(events.some((e: unknown) => (e as Record<string, unknown>).type === 'done')).toBe(true);
  });

  it('yields citation_hallucinated warning naming the bad markers when warn_and_continue and a marker has no citation', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ citationGuardMode: 'warn_and_continue' })
    );
    (scanCitations as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      underCited: false,
      hallucinatedMarkers: [3, 7],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'See [1], [3] and [7] for details.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 12 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const warningEvt = events.find(
      (e: unknown) =>
        (e as Record<string, unknown>).type === 'warning' &&
        (e as Record<string, unknown>).code === 'citation_hallucinated'
    ) as { message: string } | undefined;
    expect(warningEvt).toBeDefined();
    expect(warningEvt!.message).toContain('3');
    expect(warningEvt!.message).toContain('7');
  });

  it('output guard runs before citation guard — output_blocked wins when both would flag', async () => {
    // Both guards would fire, both at block mode. The output guard runs
    // first in the terminal-turn handler, so the stream must terminate
    // with `output_blocked`, never reaching the citation guard.
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({
        outputGuardMode: 'block',
        citationGuardMode: 'block',
        topicBoundaries: ['forbidden'],
      })
    );
    (scanOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      flagged: true,
      topicMatches: ['forbidden'],
      builtInMatches: [],
    });
    const citationScanMock = scanCitations as ReturnType<typeof vi.fn>;
    citationScanMock.mockReturnValue({
      flagged: true,
      underCited: true,
      hallucinatedMarkers: [],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'mentions forbidden, no markers either' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const errorEvts = events.filter(
      (e: unknown) => (e as Record<string, unknown>).type === 'error'
    );
    expect(errorEvts).toHaveLength(1);
    expect(errorEvts[0]).toMatchObject({ type: 'error', code: 'output_blocked' });
    // Output guard short-circuits before citation guard runs.
    expect(citationScanMock).not.toHaveBeenCalled();
  });

  it("falls back to global citationGuardMode when the agent's override is null", async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ citationGuardMode: null })
    );
    (getOrchestrationSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      inputGuardMode: 'log_only',
      outputGuardMode: 'log_only',
      citationGuardMode: 'block',
    });
    (scanCitations as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      underCited: true,
      hallucinatedMarkers: [],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'response without citations' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));
    const errorEvt = events.find((e: unknown) => (e as Record<string, unknown>).type === 'error');
    expect(errorEvt).toMatchObject({ type: 'error', code: 'citation_required' });
  });
});

describe('guard mode fallback logging', () => {
  it('logs warning when settings fetch fails and falls back to log_only', async () => {
    // Arrange: input guard flags, agent has no override, settings fetch fails
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: null })
    );
    (getOrchestrationSettings as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('Settings unavailable')
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to load orchestration settings for input guard mode')
    );
  });

  it('skips tool after 2 consecutive failures (backoff)', async () => {
    const { getCapabilityDefinitions } = await import('@/lib/orchestration/capabilities/registry');
    (getCapabilityDefinitions as ReturnType<typeof vi.fn>).mockResolvedValue([
      { name: 'flaky_tool', description: 'Flaky', parameters: {} },
    ]);

    // 3 LLM turns: each requests the same tool. The tool fails on turn 1 and 2,
    // so by turn 3 it should be skipped (threshold = 2).
    const provider = mockProvider([
      // Turn 1: tool call
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'flaky_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
      // Turn 2: tool call again
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc2', name: 'flaky_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
      // Turn 3: tool call again — should be skipped
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc3', name: 'flaky_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
      // Turn 4: final text answer after tool unavailable
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Tool fails every time
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: false,
      error: { code: 'execution_error', message: 'boom' },
    });

    const events = await collect(streamChat(baseRequest));

    // The tool should have been dispatched only twice (turns 1 and 2).
    // Turn 3 should skip dispatch and inject tool_unavailable.
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledTimes(2);

    // Should log warning about skipping
    expect(logger.warn).toHaveBeenCalledWith(
      'Skipping tool after repeated failures',
      expect.objectContaining({ tool: 'flaky_tool', failures: 2 })
    );

    // Should end with a done event
    expect(events[events.length - 1]).toMatchObject({ type: 'done' });
  });
});

// ---------------------------------------------------------------------------
// Input guard mode — block and warn_and_continue branches (L221-231)
// ---------------------------------------------------------------------------

describe('input guard mode dispatch', () => {
  // Helper: provider that yields a normal text response when called.
  function guardTestProvider() {
    return mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
  }

  it("input guard — guardMode='block' yields input_blocked error event and terminates without calling provider", async () => {
    // Arrange: injection scanner flags the message; agent has no override;
    // settings returns 'block' mode.
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: null })
    );
    (getOrchestrationSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      inputGuardMode: 'block',
      outputGuardMode: 'log_only',
    });

    const provider = guardTestProvider();
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: error event with 'input_blocked' code is present
    const errorEvt = events.find(
      (e: unknown) => (e as Record<string, unknown>).type === 'error'
    ) as Record<string, unknown> | undefined;
    expect(errorEvt).toBeDefined();
    expect(errorEvt).toMatchObject({ type: 'error', code: 'input_blocked' });

    // Assert: provider was never invoked — request was short-circuited before LLM call
    expect(provider.chatStream).not.toHaveBeenCalled();
  });

  it("input guard — guardMode='warn_and_continue' yields a warning event then proceeds with the stream", async () => {
    // Arrange: injection scanner flags the message; agent has no override;
    // settings returns 'warn_and_continue' mode.
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: null })
    );
    (getOrchestrationSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      inputGuardMode: 'warn_and_continue',
      outputGuardMode: 'log_only',
    });

    const provider = guardTestProvider();
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: warning event with 'input_flagged' code is present
    const warningEvt = events.find(
      (e: unknown) =>
        (e as Record<string, unknown>).type === 'warning' &&
        (e as Record<string, unknown>).code === 'input_flagged'
    );
    expect(warningEvt).toBeDefined();
    expect(warningEvt).toMatchObject({ type: 'warning', code: 'input_flagged' });

    // Assert: stream completed with a done event — processing continued past warning
    expect(events[events.length - 1]).toMatchObject({ type: 'done' });

    // Assert: provider WAS invoked exactly once — message was not blocked
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Guard-floor seam (#413) — a registered floor RAISES an inline guard for a turn
// ---------------------------------------------------------------------------

describe('guard-floor seam (#413)', () => {
  afterEach(() => {
    __resetGuardFloorContributorsForTests();
  });

  it('raises the input guard to block for the turn even though the agent mode is log_only', async () => {
    // Agent + settings both resolve the input guard to log_only (would only log).
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: 'log_only' })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // A fork policy floors the input guard to block for this surface.
    registerGuardFloorContributor('policy', () => ({ input: 'block' }));

    const events = await collect(streamChat(baseRequest));

    const errorEvt = events.find(
      (e: unknown) => (e as Record<string, unknown>).type === 'error'
    ) as Record<string, unknown> | undefined;
    expect(errorEvt).toMatchObject({ type: 'error', code: 'input_blocked' });
    // Floor raised log_only → block, so the turn short-circuits before the LLM.
    expect(provider.chatStream).not.toHaveBeenCalled();
  });

  it('leaves the input guard at log_only when no floor is registered (inert)', async () => {
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: 'log_only' })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(baseRequest));

    // No floor → log_only stays log_only → not blocked, no warning, LLM runs.
    expect(
      events.find((e: unknown) => (e as Record<string, unknown>).type === 'error')
    ).toBeUndefined();
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Guard-events seam (#414) — a registered contributor OBSERVES a guard firing
// ---------------------------------------------------------------------------

describe('guard-events seam (#414)', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  afterEach(() => {
    __resetGuardEventContributorsForTests();
  });

  it('emits a fire-and-forget event with the guard + outcome when the input guard fires', async () => {
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: 'block' })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const observer = vi.fn();
    registerGuardEventContributor('obs', observer);

    // The turn blocks on input — the observer must still see the firing.
    const events = await collect(streamChat(baseRequest));
    await flush();

    expect(
      events.find((e: unknown) => (e as Record<string, unknown>).type === 'error')
    ).toMatchObject({ code: 'input_blocked' });
    expect(observer).toHaveBeenCalledTimes(1);
    const [ctxArg, eventArg] = observer.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(eventArg).toEqual({ guard: 'input', outcome: 'block' });
    expect(ctxArg).toMatchObject({ agentId: 'agent-1', userId: 'u1', conversationId: 'conv-1' });
  });

  it('marks an embed visitor on the context with embedVisitorId, and a user without it (#705, t-765)', async () => {
    // A contributor that records against a `User` must be able to tell a
    // visitor's synthetic id apart from a real one.
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: 'block' })
    );
    const observer = vi.fn();
    registerGuardEventContributor('obs', observer);

    await collect(streamChat({ ...baseRequest, userId: 'embed_deadbeefdeadbeef' }));
    await collect(streamChat(baseRequest));
    await flush();

    const [visitorCtx] = observer.mock.calls[0] as [Record<string, unknown>];
    const [userCtx] = observer.mock.calls[1] as [Record<string, unknown>];
    expect(visitorCtx).toMatchObject({ embedVisitorId: 'embed_deadbeefdeadbeef' });
    expect(userCtx).not.toHaveProperty('embedVisitorId');
  });

  it('does not emit when no registry contributor is present and does not break the turn (inert)', async () => {
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: 'log_only' })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // No contributor registered — log_only just logs, stream proceeds.
    const events = await collect(streamChat(baseRequest));
    await flush();

    expect(
      events.find((e: unknown) => (e as Record<string, unknown>).type === 'error')
    ).toBeUndefined();
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
  });

  it('a throwing observer never breaks the turn', async () => {
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['system_override'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: 'log_only' })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    registerGuardEventContributor('boom', () => {
      throw new Error('observer bug');
    });

    // log_only → not blocked; the throwing observer is swallowed, turn completes.
    const events = await collect(streamChat(baseRequest));
    await flush();

    expect(
      events.find((e: unknown) => (e as Record<string, unknown>).type === 'error')
    ).toBeUndefined();
    expect(provider.chatStream).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Rolling summarization — history-window exceeded (L243-266)
// ---------------------------------------------------------------------------

describe('rolling conversation summarization', () => {
  // Build MAX_HISTORY_MESSAGES + 2 history rows so droppedCount = 2 > 0.
  // MAX_HISTORY_MESSAGES is 50 (from lib/orchestration/chat/types.ts).
  const HISTORY_SIZE = 52; // 50 + 2

  function makeHistoryMessages(count: number) {
    return Array.from({ length: count }, (_, i) =>
      makeMessage({
        id: `hist-msg-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${i}`,
        conversationId: 'conv-1',
      })
    );
  }

  /** Summarise a 52-message conversation whose metadata is `metadata`; the summariser's options. */
  async function summariserOptions(
    metadata: unknown
  ): Promise<Record<string, unknown> | undefined> {
    const history = makeHistoryMessages(HISTORY_SIZE);
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [...history].reverse()
    );
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: 'conv-summ', metadata })
    );
    (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      summary: 'summary-text',
      fellBack: false,
      model: 'claude-haiku-4-5',
      provider: 'anthropic',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0,
    });
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'Answer.' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]),
      usedSlug: 'anthropic',
    });
    await collect(streamChat({ ...baseRequest, conversationId: 'conv-summ' }));
    const call = (summarizeMessages as ReturnType<typeof vi.fn>).mock.calls[0] as
      [unknown, string, string[], Record<string, unknown> | undefined] | undefined;
    return call?.[3];
  }

  it('hands the summariser the conversation’s model, so a summary stays on its provider (§136 t-1068)', async () => {
    const options = await summariserOptions(null);

    expect(options).toMatchObject({ conversationModel: 'claude-sonnet-4-6' });
  });

  it('generates and persists a new summary when historyRows > MAX_HISTORY_MESSAGES and no reusable summary exists', async () => {
    // Arrange: seed 52 messages (> 50 threshold); conversation has no prior summary.
    // Pass conversationId in the request so the existing conversation (with no summary)
    // is loaded via findFirst rather than creating a new one via create.
    // Mock returns descending order (newest first) to match the real DB query;
    // the history read reverses to chronological order internally.
    const history = makeHistoryMessages(HISTORY_SIZE);
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [...history].reverse()
    );
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: 'conv-summ', summary: null, summaryUpToMessageId: null })
    );
    (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      summary: 'summary-text',
      fellBack: false,
      model: 'claude-haiku-4-5',
      provider: 'anthropic',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0,
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'Here is my answer.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act — supply conversationId so that the existing conversation (with summary: null)
    // is loaded via findFirst, not created fresh via create.
    const events = await collect(streamChat({ ...baseRequest, conversationId: 'conv-summ' }));

    // Assert: status event indicating summarization was emitted
    const statusEvts = events.filter(
      (e: unknown) =>
        (e as Record<string, unknown>).type === 'status' &&
        (e as Record<string, unknown>).message === 'Summarizing conversation history...'
    );
    expect(statusEvts.length).toBeGreaterThanOrEqual(1);

    // Assert: summarizeMessages was called exactly once to generate the summary
    expect(summarizeMessages).toHaveBeenCalledTimes(1);

    // Assert: prisma.aiConversation.update was called with the generated summary,
    // filtering by calls that include a 'summary' key in the data argument.
    const updateCalls = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls;
    const summaryUpdateCall = updateCalls.find(
      (c: unknown[]) =>
        typeof (c[0] as Record<string, unknown>).data === 'object' &&
        'summary' in ((c[0] as Record<string, unknown>).data as object)
    );
    expect(summaryUpdateCall).toBeDefined();
    expect((summaryUpdateCall![0] as Record<string, unknown>).data).toMatchObject(
      expect.objectContaining({
        summary: 'summary-text',
        summaryUpToMessageId: expect.any(String),
      })
    );

    // Assert: stream ended normally
    expect(events[events.length - 1]).toMatchObject({ type: 'done' });
  });

  // ── Reuse across turns (#654) ──────────────────────────────────────────
  //
  // The summary covers a PREFIX of the conversation. Reuse asks whether that
  // prefix already contains everything this turn has to drop — not whether the
  // boundary is identical, which it never is, because the boundary belongs to
  // a sliding window and moves by two messages a turn.
  //
  // Before the fix these three tests read: re-summarises, re-summarises,
  // re-summarises. The committed characterisation test that said so is the
  // first one below, inverted.

  type SummaryState = { summary: string | null; summaryUpToMessageId: string | null };

  const NO_SUMMARY: SummaryState = { summary: null, summaryUpToMessageId: null };

  /**
   * A message store that answers the three reads the handler makes, the way the
   * database does: the pin row by id, the rows strictly after a pin (oldest
   * first, bounded by `take`), and the newest rows (newest first, bounded by
   * `take`). `all` is the WHOLE conversation, oldest first — which is what makes
   * the multi-turn tests honest about rows the handler did or did not read.
   */
  function installMessageStore(initial: ReturnType<typeof makeHistoryMessages>) {
    type FindArgs = {
      where: { id?: string; OR?: [unknown, { id: { gt: string } }]; NOT?: { id: string } };
      orderBy?: [{ createdAt: 'asc' | 'desc' }];
      take?: number;
    };
    // The turn's own user message is persisted before the handler's later
    // re-reads, so it has to be in the store for them — as it is in the database.
    const all = [...initial];
    const indexOf = (id: string) => all.findIndex((m) => m.id === id);
    const afterPin = (args: FindArgs) => args.where.OR?.[1].id.gt;
    const notId = (args: FindArgs) => args.where.NOT?.id;
    (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (a: { data: Record<string, unknown> }) => {
        const row = makeMessage({ ...a.data, id: `persisted-${all.length}` });
        all.push(row);
        return Promise.resolve(row);
      }
    );
    (prisma.aiMessage.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (args: FindArgs) => {
        const i = indexOf(args.where.id ?? '');
        return Promise.resolve(i < 0 ? null : { id: all[i].id, createdAt: all[i].createdAt });
      }
    );
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockImplementation((args: FindArgs) => {
      const take = args.take ?? all.length;
      const pinId = afterPin(args);
      const visible = all.filter((m) => m.id !== notId(args));
      const after =
        pinId === undefined ? visible : visible.slice(visible.findIndex((m) => m.id === pinId) + 1);
      // Oldest first from the pin, or newest first, as the handler asked.
      return Promise.resolve(
        args.orderBy?.[0].createdAt === 'asc'
          ? after.slice(0, take)
          : [...after].reverse().slice(0, take)
      );
    });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (prisma.aiMessage.count as ReturnType<typeof vi.fn>).mockImplementation((args: FindArgs) => {
      const pinId = afterPin(args);
      const visible = all.filter((m) => m.id !== notId(args));
      return Promise.resolve(
        pinId === undefined
          ? visible.length
          : visible.length - visible.findIndex((m) => m.id === pinId) - 1
      );
    });
  }

  /**
   * Run one turn of `streamChat` against a conversation whose stored summary is
   * `stored`, with `history` as the whole conversation.
   *
   * Returns the summary state *after* the turn — which is `stored` unchanged
   * when nothing was persisted — plus what the summariser was asked to do and
   * the messages that actually reached the provider. Threading the returned
   * state into the next call is what makes these multi-turn tests real: turn N+1
   * sees exactly what turn N wrote, rather than what the test thinks it wrote.
   */
  async function runTurn(
    conversationId: string,
    history: ReturnType<typeof makeHistoryMessages>,
    stored: SummaryState,
    extraRequest: Record<string, unknown> = {}
  ) {
    const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
    summarize.mockClear();
    (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mockClear();

    installMessageStore(history);
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: conversationId, ...stored })
    );
    const provider = mockProvider([
      [
        { type: 'text', content: 'Answer.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, ...extraRequest, conversationId }));

    const persisted = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => (c[0] as { data?: Record<string, unknown> }).data)
      .find((d) => d && 'summaryUpToMessageId' in d) as SummaryState | undefined;

    const call = summarize.mock.calls[0] as
      | [{ role: string; content: string }[], string, string[], Record<string, unknown> | undefined]
      | undefined;

    return {
      state: persisted ?? stored,
      persisted,
      calls: summarize.mock.calls.length,
      /** The messages handed to the summariser — the delta, once a summary exists. */
      delta: call?.[0] ?? null,
      options: call?.[3] ?? null,
      /** What the model was actually sent this turn. */
      prompt: ((provider.chatStream.mock.calls[0] as unknown[] | undefined)?.[0] ?? []) as {
        role: string;
        content: string;
      }[],
    };
  }

  /** The `Message N` rows that reached the model verbatim, as an exact-match set. */
  function verbatimHistory(prompt: { role: string; content: string }[]): Set<string> {
    return new Set(prompt.filter((m) => /^Message \d+$/.test(m.content)).map((m) => m.content));
  }

  function mockSummariser(summary = 'summary-text') {
    (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      summary,
      fellBack: false,
      model: 'claude-haiku-4-5',
      provider: 'anthropic',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0,
    });
  }

  it('reuses the stored summary on the very next turn', async () => {
    // This is the committed characterisation test from
    // `investigate/654-summariser-recompute`, inverted. It ran two consecutive
    // turns, carried turn 1's *persisted* `summaryUpToMessageId` into turn 2 —
    // read back from the update call, not assumed — and the summariser ran both
    // times. `lastDroppedId` was `history[droppedCount - 1].id` and
    // `droppedCount` grows by two a turn, so turn 1 pinned index 1 and turn 2
    // asked about index 3.
    mockSummariser();

    const turn1 = await runTurn('conv-two-turn', makeHistoryMessages(52), NO_SUMMARY);
    expect(turn1.calls).toBe(1);
    // Turn 1 summarised past what it needed: 52 - 50 = 2 must go, and the
    // summary reaches SUMMARY_LOOKAHEAD_MESSAGES further so it stays usable.
    expect(turn1.persisted!.summaryUpToMessageId).toBe(`hist-msg-11`);

    const turn2 = await runTurn('conv-two-turn', makeHistoryMessages(54), turn1.state);

    // THE FIX: the prefix pinned on turn 1 still contains everything turn 2 has
    // to drop (4 messages, and it covers 12), so there is no second call.
    expect(turn2.calls).toBe(0);
    // ...and nothing is rewritten, so the pin does not drift either.
    expect(turn2.persisted).toBeUndefined();
  });

  it('CONTROL: the same two-turn harness DOES re-summarise when the stored prefix runs out', async () => {
    // Without this, "zero calls on turn 2" above could equally mean the harness
    // never reaches the summarisation branch on a second turn at all — the
    // mocks, not the code. Identical setup; the only change is that turn 2 has
    // to drop more than turn 1's summary covers, and then the call comes back.
    mockSummariser();

    const turn1 = await runTurn('conv-control', makeHistoryMessages(52), NO_SUMMARY);
    expect(turn1.calls).toBe(1);

    // 66 - 50 = 16 must go; turn 1's summary covers 12.
    const turn2 = await runTurn('conv-control', makeHistoryMessages(66), turn1.state);

    expect(turn2.calls).toBe(1);
    expect(turn2.persisted).toBeDefined();
  });

  it('summarises once per lookahead-worth of messages, not once per turn', async () => {
    // The cadence, stated as a number. Seven consecutive turns, two messages
    // added each time, threading each turn's persisted state into the next.
    //
    // Before the fix this was 7. It is now 2: one to build the prefix, one when
    // the prefix is finally exhausted — SUMMARY_LOOKAHEAD_MESSAGES / 2 turns
    // later. That ratio is the whole point of the issue: a conversation that
    // runs for hours pays for a handful of summarisations, not one per message
    // the user sends.
    mockSummariser();

    let state = NO_SUMMARY;
    let total = 0;
    const perTurn: number[] = [];
    for (let size = 52; size <= 64; size += 2) {
      const turn = await runTurn('conv-cadence', makeHistoryMessages(size), state);
      state = turn.state;
      total += turn.calls;
      perTurn.push(turn.calls);
    }

    expect(perTurn).toEqual([1, 0, 0, 0, 0, 0, 1]);
    expect(total).toBe(2);
  });

  it('extends the summary with only the messages it does not already cover', async () => {
    // The second call must not re-derive the prefix. It gets the stored text and
    // the delta — which is what keeps the cost of a summarisation proportional
    // to what has been added, rather than to the length of the conversation.
    mockSummariser('first-summary');

    const turn1 = await runTurn('conv-extend', makeHistoryMessages(52), NO_SUMMARY);
    expect(turn1.delta!.map((m) => m.content)).toEqual(
      Array.from({ length: 12 }, (_, i) => `Message ${i}`)
    );
    expect(turn1.options?.previousSummary).toBeUndefined();

    const turn2 = await runTurn('conv-extend', makeHistoryMessages(66), turn1.state);

    // Picks up exactly where turn 1 stopped (index 12), and reaches
    // 16 - 1 + 10 = index 25.
    expect(turn2.delta!.map((m) => m.content)).toEqual(
      Array.from({ length: 14 }, (_, i) => `Message ${i + 12}`)
    );
    expect(turn2.options?.previousSummary).toBe('first-summary');
  });

  it('drops exactly what the summary covers — nothing reaches the model twice', async () => {
    // The summary deliberately reaches past the cap, so the boundary it reaches
    // has to be the boundary the prompt drops at. Two boundaries that merely
    // agree most of the time is the shape that produced this bug; here the
    // handler's number is the only one, and this asserts it against what the
    // provider was actually sent.
    mockSummariser();

    const turn = await runTurn('conv-boundary', makeHistoryMessages(52), NO_SUMMARY);
    const verbatim = verbatimHistory(turn.prompt);

    // Messages 0-11 are inside the summary...
    expect(verbatim.has('Message 0')).toBe(false);
    expect(verbatim.has('Message 11')).toBe(false);
    // ...12 onwards are not, and must still be there verbatim.
    expect(verbatim.has('Message 12')).toBe(true);
    expect(verbatim.has('Message 51')).toBe(true);
    expect(verbatim.size).toBe(40);

    // And the summary itself is in the prompt, so the dropped messages are
    // represented rather than simply gone.
    expect(turn.prompt.some((m) => m.content.includes('summary-text'))).toBe(true);
  });

  it('folds the stored text forward when the pin row no longer exists', async () => {
    // A pin that names a message that is gone (a retention purge, a deletion) is
    // not a reason to start again: the stored text still describes everything
    // before it, and discarding it would silently erase the start of the
    // conversation.
    mockSummariser();

    const turn = await runTurn('conv-pin-gone', makeHistoryMessages(52), {
      summary: 'everything that came before',
      summaryUpToMessageId: 'hist-msg-that-was-deleted',
    });

    expect(turn.calls).toBe(1);
    expect(turn.options?.previousSummary).toBe('everything that came before');
    // The delta starts at the first loaded row, because nothing in this window
    // is known to be covered.
    expect(turn.delta![0].content).toBe('Message 0');
  });

  it('does not persist a summary the provider failed to produce', async () => {
    // `summarizeMessages` never throws; it returns `fellBack: true`. Writing that
    // result would replace a good summary with a placeholder AND record it as
    // covering messages nothing describes — permanently, from one transient
    // provider error.
    (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      summary: 'a good summary from an earlier turn',
      fellBack: true,
    });

    const turn = await runTurn('conv-fallback', makeHistoryMessages(66), {
      summary: 'a good summary from an earlier turn',
      summaryUpToMessageId: 'hist-msg-11',
    });

    expect(turn.calls).toBe(1);
    expect(turn.persisted).toBeUndefined();
    // The turn still runs, using what is stored.
    expect(turn.prompt.some((m) => m.content.includes('a good summary from an earlier turn'))).toBe(
      true
    );
  });

  describe('history is read from the summary pin onward (#655)', () => {
    const STORED = { summary: 'old-summary', summaryUpToMessageId: 'hist-msg-100' };

    function capAgent(cap: number) {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ maxHistoryMessages: cap })
      );
    }

    it.each([200, 250, 500])(
      'folds every row after the pin into the summary, in passes, at maxHistoryMessages %i',
      async (cap) => {
        // 450 rows, pin at 100: 349 rows follow it, more than one read returns.
        // Newest-N would have started at row 250 and left 101-249 in neither the
        // summary nor the prompt. Reading from the pin, the summary is folded
        // forward through them — two passes, each starting right after the last.
        mockSummariser();
        capAgent(cap);

        const turn = await runTurn(`conv-catch-up-${cap}`, makeHistoryMessages(450), STORED);

        const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
        const deltas = summarize.mock.calls.map((c: unknown[]) =>
          (c[0] as { content: string }[]).map((m) => m.content)
        );
        expect(deltas).toHaveLength(2);
        expect(deltas[0][0]).toBe('Message 101');
        expect(deltas[0]).toHaveLength(100);
        expect(deltas[1][0]).toBe('Message 201');
        expect((summarize.mock.calls[0][3] as { previousSummary: string }).previousSummary).toBe(
          'old-summary'
        );
        expect((summarize.mock.calls[1][3] as { previousSummary: string }).previousSummary).toBe(
          'summary-text'
        );

        // Every pass is persisted, so a failure part-way keeps what was done.
        const pins = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls
          .map((c: unknown[]) => (c[0] as { data?: { summaryUpToMessageId?: string } }).data)
          .filter((d) => d?.summaryUpToMessageId)
          .map((d) => d!.summaryUpToMessageId);
        expect(pins).toEqual(['hist-msg-200', 'hist-msg-300']);

        // Rows 301-449 follow the pin and fit every cap here: all verbatim, none
        // omitted, with the summary standing in for everything before.
        const verbatim = verbatimHistory(turn.prompt);
        expect(verbatim.size).toBe(149);
        expect(verbatim.has('Message 301')).toBe(true);
        expect(verbatim.has('Message 449')).toBe(true);
        expect(turn.prompt.some((m) => m.content.includes('summary-text'))).toBe(true);
        expect(turn.prompt.some((m) => m.content.includes('omitted'))).toBe(false);
      }
    );

    it('does not skip rows when a turn wrote more than the old headroom (parallel tool calls)', async () => {
      // One parallel dispatch saves a row per call, so a single turn can write
      // 50+ rows. 60 rows after the pin is nothing for a read from the pin.
      mockSummariser();
      capAgent(500);

      const turn = await runTurn('conv-big-turn', makeHistoryMessages(161), STORED);

      expect(turn.calls).toBe(0);
      expect(verbatimHistory(turn.prompt).size).toBe(60);
      expect(verbatimHistory(turn.prompt).has('Message 101')).toBe(true);
      expect(turn.prompt.some((m) => m.content.includes('old-summary'))).toBe(true);
    });

    it('keeps the stored summary in the prompt when everything after the pin fits the cap', async () => {
      // The cap was raised (or the conversation is short): nothing has to leave,
      // but the rows before the pin are only in the summary, so it has to be
      // there. Reading from the pin and ignoring the summary would lose them.
      mockSummariser();
      capAgent(500);

      const turn = await runTurn('conv-fits', makeHistoryMessages(160), STORED);

      expect(turn.calls).toBe(0);
      expect(turn.prompt.some((m) => m.content.includes('old-summary'))).toBe(true);
      expect(verbatimHistory(turn.prompt).has('Message 100')).toBe(false);
      expect(verbatimHistory(turn.prompt).has('Message 101')).toBe(true);
    });

    it('skips error markers when folding, and never feeds one to the summariser', async () => {
      mockSummariser();
      capAgent(500);
      const rows = makeHistoryMessages(450);
      for (let i = 101; i <= 160; i++)
        (rows[i] as { metadata: unknown }).metadata = { error: true };

      await runTurn('conv-markers', rows, STORED);

      const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
      const first = (summarize.mock.calls[0][0] as { content: string }[]).map((m) => m.content);
      expect(first[0]).toBe('Message 161');
      expect(first).toHaveLength(100);
    });

    it("never feeds a privacy-refused turn's rows to the summariser (t-1014)", async () => {
      // A `block` refusal leaves its turn's rows out of history. The summariser
      // reads the same rows, so a summary can never carry the refused details
      // forward into every later turn.
      mockSummariser();
      capAgent(500);
      const rows = makeHistoryMessages(450);
      for (let i = 101; i <= 160; i++)
        (rows[i] as { metadata: unknown }).metadata = { excludedFromHistory: 'privacy_blocked' };

      await runTurn('conv-refused', rows, STORED);

      const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
      const summarised = summarize.mock.calls.flatMap((call: unknown[]) =>
        (call[0] as { content: string }[]).map((m) => m.content)
      );
      expect(summarised[0]).toBe('Message 161');
      for (let i = 101; i <= 160; i++) expect(summarised).not.toContain(`Message ${i}`);
    });

    it('announces the gap, and keeps the summary, when the summariser is down', async () => {
      // 349 rows follow the pin but only the newest 200 can be shown. The summary
      // cannot be advanced, so it is kept as it is, nothing is persisted, and the
      // rows in between are announced instead of vanishing.
      (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
        summary: 'old-summary',
        fellBack: true,
      });
      capAgent(500);

      const turn = await runTurn('conv-down', makeHistoryMessages(450), STORED);

      // One attempt, not a second one from the ordinary path.
      expect(turn.calls).toBe(1);
      expect(turn.persisted).toBeUndefined();
      expect(turn.prompt.some((m) => m.content.includes('old-summary'))).toBe(true);
      expect(
        turn.prompt.some((m) => m.content.includes('up to 149 earlier messages omitted'))
      ).toBe(true);
      expect(verbatimHistory(turn.prompt).size).toBe(200);
      expect(verbatimHistory(turn.prompt).has('Message 449')).toBe(true);
      expect(verbatimHistory(turn.prompt).has('Message 250')).toBe(true);
    });

    it('moves the pin past an overflow made entirely of error markers', async () => {
      // 201 consecutive markers after the pin: nothing to summarise, nothing to
      // lose, but the pin must advance or every later turn is stuck behind them.
      mockSummariser();
      capAgent(500);
      const rows = makeHistoryMessages(450);
      for (let i = 101; i <= 301; i++)
        (rows[i] as { metadata: unknown }).metadata = { error: true };

      const turn = await runTurn('conv-all-markers', rows, STORED);

      expect(turn.calls).toBe(0);
      const pins = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => (c[0] as { data?: { summaryUpToMessageId?: string } }).data)
        .filter((d) => d?.summaryUpToMessageId)
        .map((d) => d!.summaryUpToMessageId);
      expect(pins).toEqual(['hist-msg-300']);
      expect(turn.prompt.some((m) => m.content.includes('old-summary'))).toBe(true);
      expect(verbatimHistory(turn.prompt).has('Message 449')).toBe(true);
      expect(turn.prompt.some((m) => m.content.includes('omitted'))).toBe(false);
    });

    it('does not carry the turn\u2019s own user message twice after a re-read', async () => {
      // The user message is persisted before the summary block runs, so the
      // catch-up re-read (and the fallback read) would return it as the newest
      // row — and the prompt appends it again as the new turn.
      mockSummariser();
      capAgent(500);

      const turn = await runTurn('conv-own-message', makeHistoryMessages(450), STORED);

      const own = turn.prompt.filter((m) => m.role === 'user' && m.content === baseRequest.message);
      expect(own).toHaveLength(1);
    });

    it('does not carry the turn\u2019s own user message twice when catch-up falls back', async () => {
      (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
        summary: 'old-summary',
        fellBack: true,
      });
      capAgent(500);

      const turn = await runTurn('conv-own-message-down', makeHistoryMessages(450), STORED);

      const own = turn.prompt.filter((m) => m.role === 'user' && m.content === baseRequest.message);
      expect(own).toHaveLength(1);
    });

    it('makes at most three summariser calls a turn in total, the ordinary summarisation included', async () => {
      // 500 rows follow the pin: three catch-up passes leave 200, which fit one
      // read, and the ordinary summarisation (cap 50) would be a fourth call. It
      // is not made: the stored summary is kept and the cap's own rows dropped.
      mockSummariser();
      capAgent(50);

      const turn = await runTurn('conv-call-budget', makeHistoryMessages(601), STORED);

      expect(turn.calls).toBe(3);
      const pins = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) =>
          (c[0] as { data: { summaryUpToMessageId: string } }).data.summaryUpToMessageId
      );
      expect(pins).toEqual(['hist-msg-200', 'hist-msg-300', 'hist-msg-400']);
      expect(turn.prompt.some((m) => m.content.includes('summary-text'))).toBe(true);
      expect(verbatimHistory(turn.prompt).size).toBe(50);
    });

    it('counts summariser spend toward the turn, and stops calling once it alone reaches the cap', async () => {
      (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
        summary: 'summary-text',
        fellBack: false,
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.3,
      });
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ maxHistoryMessages: 500, maxCostPerTurnUsd: 0.4 })
      );

      const turn = await runTurn('conv-spend', makeHistoryMessages(601), STORED);

      // 0.3 after the first call is under 0.4; 0.6 after the second is not.
      expect(turn.calls).toBe(2);
    });

    it('starts no summariser work, and writes no pin, once the client has gone', async () => {
      mockSummariser();
      capAgent(500);
      const controller = new AbortController();
      controller.abort();

      const turn = await runTurn('conv-aborted', makeHistoryMessages(450), STORED, {
        signal: controller.signal,
      });

      expect(turn.calls).toBe(0);
      expect(turn.persisted).toBeUndefined();
    });

    it('writes no pin for a pass that finished after the client left', async () => {
      const controller = new AbortController();
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (summarizeMessages as ReturnType<typeof vi.fn>).mockImplementation(() => {
        controller.abort();
        return Promise.resolve({ summary: 'summary-text', fellBack: false, model: 'm' });
      });
      capAgent(500);

      const turn = await runTurn('conv-abort-mid', makeHistoryMessages(450), STORED, {
        signal: controller.signal,
      });

      expect(turn.calls).toBe(1);
      expect(turn.persisted).toBeUndefined();
    });

    it('bounds the ordinary summarisation by the same character budget', async () => {
      // No pin, 200 rows of 2,000+ characters at the default cap: the call would
      // cover 160 rows (~320k characters). One call's budget stops it earlier; the
      // rest are left for the next turn, which reads from the pin this one sets.
      mockSummariser();
      capAgent(50);
      const rows = makeHistoryMessages(200);
      for (const r of rows) (r as { content: string }).content = `${'z'.repeat(2500)}`;

      const turn = await runTurn('conv-main-bounded', rows, NO_SUMMARY);

      const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
      const delta = summarize.mock.calls[0][0] as { content: string }[];
      const total = delta.reduce((n, m) => n + m.content.length, 0);
      expect(total).toBeLessThanOrEqual(252_001);
      expect(delta.length).toBeLessThan(160);
      expect(turn.persisted?.summaryUpToMessageId).toBe(`hist-msg-${delta.length - 1}`);
    });

    it('stops skipping error markers once the client has gone', async () => {
      mockSummariser();
      capAgent(500);
      const controller = new AbortController();
      controller.abort();
      const rows = makeHistoryMessages(1000);
      for (let i = 101; i < 900; i++) (rows[i] as { metadata: unknown }).metadata = { error: true };

      const turn = await runTurn('conv-marker-abort', rows, STORED, { signal: controller.signal });

      expect(turn.calls).toBe(0);
      expect(turn.persisted).toBeUndefined();
    });

    it('never lets a model echoing the gap sentence double-count the gap', async () => {
      const echoed =
        '(up to 999 earlier messages may not be described in this summary.)\n\nbody-text';
      (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
        summary: echoed,
        fellBack: false,
        model: 'm',
      });
      capAgent(50);

      const turn = await runTurn('conv-echo', makeHistoryMessages(300), NO_SUMMARY);

      expect(turn.persisted?.summary).toBe(
        '(up to 100 earlier messages may not be described in this summary.)\n\nbody-text'
      );
    });

    it('hands the request signal to the summariser', async () => {
      mockSummariser();
      capAgent(500);
      const controller = new AbortController();

      await runTurn('conv-signal', makeHistoryMessages(450), STORED, {
        signal: controller.signal,
      });

      const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
      expect((summarize.mock.calls[0][3] as { signal?: AbortSignal }).signal).toBe(
        controller.signal
      );
    });

    it('does not let a model that drops the gap note drop the gap', async () => {
      // The note is written by the code at the head of the saved text and kept
      // out of what the summariser is given, so a second fold — whose output
      // knows nothing of it — still carries it.
      mockSummariser();
      capAgent(50);

      const turn1 = await runTurn('conv-note', makeHistoryMessages(300), NO_SUMMARY);
      const turn2 = await runTurn('conv-note', makeHistoryMessages(360), turn1.state);

      expect(turn2.calls).toBe(1);
      expect(turn2.options?.previousSummary).toBe('summary-text');
      expect(turn2.persisted?.summary).toMatch(
        /^\(up to 100 earlier messages may not be described in this summary\.\)\n\nsummary-text$/
      );
    });

    it('treats a missing pin row as an announced gap and keeps the old summary', async () => {
      mockSummariser();
      capAgent(500);

      const turn = await runTurn('conv-pin-gone-gap', makeHistoryMessages(300), {
        summary: 'old-summary',
        summaryUpToMessageId: 'hist-msg-gone',
      });

      expect(turn.options?.previousSummary).toBe('old-summary');
      expect(turn.persisted?.summary).toMatch(
        /^\(up to 100 earlier messages may not be described in this summary\.\)\n\nsummary-text$/
      );
    });

    it('writes the pin only if it is still the one it read, and drops its fold if not', async () => {
      // A concurrent turn moved the pin: the compare-and-set matches nothing. This
      // turn must not pair its text with that turn's pin, so it stops folding.
      mockSummariser();
      capAgent(500);
      (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mockResolvedValue({
        count: 0,
      });

      const turn = await runTurn('conv-cas', makeHistoryMessages(450), STORED);

      expect(turn.calls).toBe(1);
      const where = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as { where: { summaryUpToMessageId: string } };
      expect(where.where.summaryUpToMessageId).toBe('hist-msg-100');
      // Shown from the pin as persisted: the newest 200, the rest announced.
      expect(
        turn.prompt.some((m) => m.content.includes('up to 149 earlier messages omitted'))
      ).toBe(true);
    });

    it('clips what the summariser is given, so one huge row cannot make a call that always fails', async () => {
      mockSummariser();
      capAgent(500);
      const rows = makeHistoryMessages(450);
      (rows[101] as { content: string }).content = 'y'.repeat(50_000);

      await runTurn('conv-clip', rows, STORED);

      const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
      const delta = summarize.mock.calls[0][0] as { content: string }[];
      expect(delta[0].content.length).toBeLessThanOrEqual(2001);
      expect(delta).toHaveLength(100);
    });

    it('stops after a bounded number of catch-up passes and announces the rest', async () => {
      // 1,000 rows after the pin would be ten passes. One turn runs three, keeps
      // each persisted, and says what is left; the next turn carries on.
      mockSummariser();
      capAgent(500);

      const turn = await runTurn('conv-bounded', makeHistoryMessages(1101), STORED);

      expect(turn.calls).toBe(3);
      const pins = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls
        .map((c: unknown[]) => (c[0] as { data?: { summaryUpToMessageId?: string } }).data)
        .filter((d) => d?.summaryUpToMessageId)
        .map((d) => d!.summaryUpToMessageId);
      expect(pins).toEqual(['hist-msg-200', 'hist-msg-300', 'hist-msg-400']);
      // 1100 - 400 = 700 rows follow the last pin; the newest 200 are shown.
      expect(verbatimHistory(turn.prompt).size).toBe(200);
      expect(
        turn.prompt.some((m) => m.content.includes('up to 500 earlier messages omitted'))
      ).toBe(true);
    });

    it.each([200, 500])(
      'summarises once when 100 rows predate the newest window, even at maxHistoryMessages %i',
      async (cap) => {
        // No pin: the newest 200 of 300 rows are read, 100 never seen by anything.
        // At a cap this high nothing would ever leave the prompt, so without a
        // forced first summary none would ever be built and the 100 would be
        // re-announced as omitted on every turn (#655). The gap is recorded in
        // the summary's own text, so it is announced there rather than twice.
        mockSummariser();
        capAgent(cap);

        const turn = await runTurn(`conv-no-pin-${cap}`, makeHistoryMessages(300), NO_SUMMARY);

        expect(turn.calls).toBe(1);
        expect(turn.persisted?.summary).toContain(
          'up to 100 earlier messages may not be described in this summary'
        );
        expect(turn.persisted).toBeDefined();
        expect(turn.prompt.some((m) => m.content.includes('summary-text'))).toBe(true);
        expect(turn.prompt.some((m) => m.content.includes('older messages omitted'))).toBe(false);
        // Newest rows stay verbatim.
        expect(verbatimHistory(turn.prompt).has('Message 299')).toBe(true);

        // And the next turn reads from the pin it set: nothing re-announced.
        const next = await runTurn(`conv-no-pin-${cap}`, makeHistoryMessages(302), turn.state);
        expect(next.calls).toBe(0);
        expect(next.prompt.some((m) => m.content.includes('omitted'))).toBe(false);
      }
    );

    it('announces the gap when the first summary cannot be built', async () => {
      (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
        summary: '[Summary unavailable — earlier messages omitted]',
        fellBack: true,
      });
      capAgent(500);

      const turn = await runTurn('conv-no-pin-down', makeHistoryMessages(300), NO_SUMMARY);

      expect(turn.persisted).toBeUndefined();
      // The 100 never-read rows; the cap (500) has room for all 200 that were read,
      // so the forced summary failing costs no verbatim row.
      expect(
        turn.prompt.some((m) => m.content.includes('up to 100 earlier messages omitted'))
      ).toBe(true);
      expect(verbatimHistory(turn.prompt).size).toBe(200);
    });

    it('counts the gap from the pin it already moved to when a later catch-up pass fails', async () => {
      // Pass 1 folds rows 101-200 and persists the pin; pass 2 fails. Rows 101-200
      // are in the persisted summary, so only 201..249 — 49 — are unseen, not 149.
      const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
      summarize
        .mockResolvedValueOnce({ summary: 'pass-one', fellBack: false, model: 'm' })
        .mockResolvedValue({ summary: 'pass-one', fellBack: true });
      capAgent(500);

      const turn = await runTurn('conv-partial', makeHistoryMessages(450), STORED);

      expect(turn.calls).toBe(2);
      expect(turn.prompt.some((m) => m.content.includes('up to 49 earlier messages omitted'))).toBe(
        true
      );
      expect(turn.prompt.some((m) => m.content.includes('pass-one'))).toBe(true);
    });

    it('claims no gap when the pin row no longer exists', async () => {
      mockSummariser();
      capAgent(500);

      const turn = await runTurn('conv-pin-deleted', makeHistoryMessages(300), {
        summary: 'old-summary',
        summaryUpToMessageId: 'hist-msg-gone',
      });

      // Not claiming a count: what the stored text covers cannot be told apart
      // from what it does not. The summary is carried forward as it stands.
      expect(turn.calls).toBe(1);
      expect(turn.options?.previousSummary).toBe('old-summary');
      expect(turn.prompt.some((m) => m.content.includes('omitted'))).toBe(false);
    });

    it('records the gap in the summary it first builds, so it is not forgotten', async () => {
      mockSummariser();
      capAgent(50);

      const turn = await runTurn('conv-no-pin-small', makeHistoryMessages(300), NO_SUMMARY);

      expect(turn.calls).toBe(1);
      // Written by the code at the head of the saved text, not left to the model.
      expect(turn.persisted?.summary).toMatch(
        /^\(up to 100 earlier messages may not be described in this summary\.\)\n\nsummary-text$/
      );
      // And never handed to the summariser, which is given only the body.
      expect(turn.options?.previousSummary).toBeUndefined();
    });
  });

  it('never summarises away more than half a small agent window', async () => {
    // Found by /code-review. `maxHistoryMessages` is validated `min(0).max(500)`,
    // so a cap below the lookahead is a supported configuration — and with a
    // fixed 10-message lookahead it was catastrophic rather than merely lossy:
    // at a cap of 4, five loaded rows gave `requiredDrop = 1` and
    // `targetIdx = min(0 + 10, 4) = 4`, so ALL of it was summarised and the
    // prompt carried zero verbatim history, including the assistant turn the
    // user was replying to. Simulated across nine turns, that hit every third.
    //
    // The clamp is `min(lookahead, floor(cap / 2))`, so the agent always keeps
    // at least half its window.
    mockSummariser();
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ maxHistoryMessages: 4 })
    );

    const turn = await runTurn('conv-small-cap', makeHistoryMessages(5), NO_SUMMARY);
    const verbatim = verbatimHistory(turn.prompt);

    // Two of the five rows survive verbatim — floor(4 / 2) = 2 of lookahead is
    // all the summary is allowed to take beyond the one row the cap requires.
    expect(verbatim.size).toBe(2);
    // ...and they are the NEWEST two, which is what makes the turn coherent.
    expect(verbatim.has('Message 3')).toBe(true);
    expect(verbatim.has('Message 4')).toBe(true);
    // The summary still stands in for what went.
    expect(turn.prompt.some((m) => m.content.includes('summary-text'))).toBe(true);
  });

  it('leaves the default window untouched — the clamp only binds where it must', async () => {
    // The control for the clamp. At the platform default of 50,
    // `floor(50 / 2) = 25` is far above the 10-message lookahead, so nothing
    // changes and the reuse cadence is exactly as the cadence test above
    // asserts. Without this, the clamp could quietly have cost the whole fix.
    mockSummariser();

    const turn = await runTurn('conv-default-cap', makeHistoryMessages(52), NO_SUMMARY);

    expect(turn.persisted!.summaryUpToMessageId).toBe('hist-msg-11');
    expect(verbatimHistory(turn.prompt).size).toBe(40);
  });

  it('tells the prompt the truth when it keeps a stale summary after a failure', async () => {
    // /code-review round 2. On the fallback path the handler drops what the cap
    // demands but the stored summary covers less than that, so the prompt used
    // to label the whole span as summarised. Now the uncovered remainder is
    // announced as omitted instead.
    (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      summary: 'a good summary from an earlier turn',
      fellBack: true,
    });

    // 66 rows, cap 50 -> 16 must go; the stored summary covers 12.
    const turn = await runTurn('conv-fallback-label', makeHistoryMessages(66), {
      summary: 'a good summary from an earlier turn',
      summaryUpToMessageId: 'hist-msg-11',
    });

    const summaryBlock = turn.prompt.find((m) => m.content.includes('Conversation summary of'));
    const marker = turn.prompt.find((m) => m.content.includes('older messages omitted'));

    expect(summaryBlock?.content).toContain('[Conversation summary of earlier messages]');
    expect(marker?.content).toContain('4 older messages omitted');
  });

  it('refuses to fold a pre-#654 placeholder row forward as if it were a summary', async () => {
    // /code-review round 3. The code this replaces persisted `fellBack` results
    // unconditionally, so live conversations exist whose `summary` column IS
    // `[Summary unavailable …]` with a valid pin beside it. Treated as real, the
    // extend prompt — which says the earlier content "must be carried forward,
    // not replaced" — would fold the apology into every future summary, forever.
    mockSummariser();

    const turn = await runTurn('conv-legacy-placeholder', makeHistoryMessages(52), {
      summary: '[Summary unavailable — earlier messages omitted]',
      summaryUpToMessageId: 'hist-msg-11',
    });

    // Not reused as a summary...
    expect(turn.calls).toBe(1);
    // ...and not handed to the summariser as something to carry forward.
    expect(turn.options?.previousSummary).toBeUndefined();
    // Re-derived from the start of the window instead.
    expect(turn.delta![0].content).toBe('Message 0');
  });

  it('keeps a scrolled-out summary in the prompt when the summariser then fails', async () => {
    // /code-review round 3. Two different situations both produce a coverage
    // count of zero, and conflating them threw real context away: no stored
    // summary at all, versus a stored summary whose pin has scrolled out of the
    // 200-row window — the case the extend path deliberately folds forward.
    // On the second, one transient provider error used to leave the turn with
    // neither the summary nor the messages it covered.
    (summarizeMessages as ReturnType<typeof vi.fn>).mockResolvedValue({
      summary: 'everything that came before this window',
      fellBack: true,
    });

    const turn = await runTurn('conv-scrolled-fail', makeHistoryMessages(66), {
      summary: 'everything that came before this window',
      summaryUpToMessageId: 'hist-msg-from-a-previous-window',
    });

    const summaryBlock = turn.prompt.find((m) => m.content.includes('Conversation summary'));
    expect(summaryBlock?.content).toContain('everything that came before this window');
    // Unnumbered: it covers none of THIS dropped span, so a count would be a
    // claim about messages it does not describe.
    expect(summaryBlock?.content).toContain('[Conversation summary of earlier messages]');
    expect(summaryBlock?.content).not.toMatch(/summary of \d+ earlier/);
    // And the dropped messages are still announced.
    expect(turn.prompt.some((m) => m.content.includes('older messages omitted'))).toBe(true);
  });

  it('carries the request cost carrier into the summariser', async () => {
    // The roster table in capabilities.md names this boundary; it has to
    // actually carry, or the doc asserts something false about this line.
    mockSummariser();

    const summarize = summarizeMessages as ReturnType<typeof vi.fn>;
    summarize.mockClear();
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [...makeHistoryMessages(52)].reverse()
    );
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: 'conv-carrier', summary: null, summaryUpToMessageId: null })
    );
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'Answer.' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]),
      usedSlug: 'anthropic',
    });

    await collect(
      streamChat({
        ...baseRequest,
        conversationId: 'conv-carrier',
        costLogMetadata: { evaluationRunId: 'run-9' },
      })
    );

    expect(summarize.mock.calls[0][3]).toMatchObject({
      costLogMetadata: { evaluationRunId: 'run-9' },
    });
  });

  it('attributes the assistant-message embedding to its conversation and agent', async () => {
    // The hop, not just the function. `message-embedder`'s own tests prove it
    // uses an attribution when given one; only this proves the handler hands it
    // over — and a sabotage that removed the argument left every other test
    // green, exactly as the `documentSlug` one did.
    mockSummariser();
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: 'conv-embed' })
    );
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'An answer long enough to be worth embedding at all.' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]),
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, conversationId: 'conv-embed' }));

    // Exact object, not objectContaining: the point is that the embedding
    // carries the SAME three attributions as the turn's own cost row. A key
    // silently going missing here is how the embedding spend for a turn ends
    // up owned by nobody while the chat row for that turn is owned by someone.
    expect(vi.mocked(queueMessageEmbedding)).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      { agentId: 'agent-1', conversationId: 'conv-embed', userId: 'u1' }
    );
  });

  it('does not attribute an embedding to an embed visitor', async () => {
    // Mirrors the cost-row case: `userId` reaches `AiCostLog` through the
    // embedder too, so the visitor id has to be reduced to null on this path
    // as well or the guard only covers half the spend a turn produces.
    mockSummariser();
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'An answer long enough to be worth embedding at all.' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
        ],
      ]),
      usedSlug: 'anthropic',
    });

    await collect(
      streamChat({
        ...baseRequest,
        conversationId: 'conv-embed',
        userId: 'embed_deadbeefdeadbeef',
      })
    );

    expect(vi.mocked(queueMessageEmbedding)).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      { agentId: 'agent-1', conversationId: 'conv-embed', userId: null }
    );
  });

  it('attributes the summariser call to the real agent and conversation', async () => {
    // The other half of #654: `summarizeMessages` wrote `agentId: 'system'` and
    // `conversationId: 'summary'` onto its own cost row. Both columns are
    // foreign keys, so both inserts were rejected and swallowed. The handler is
    // the only place that holds the real ids, so it is the only place that can
    // supply them.
    mockSummariser();

    const turn = await runTurn('conv-attribution', makeHistoryMessages(52), NO_SUMMARY);

    expect(turn.options).toMatchObject({
      agentId: 'agent-1',
      conversationId: 'conv-attribution',
    });
  });

  it('reuses existing conversation.summary when summaryUpToMessageId matches the last dropped message id', async () => {
    // Arrange: seed 52 messages; conversation already has a summary covering the
    // first 2 dropped messages (droppedCount = 52 - 50 = 2 → lastDropped = history[1]).
    // Pass conversationId so the existing conversation with the cached summary is
    // loaded via findFirst rather than created fresh.
    // Mock returns descending order (newest first) to match the real DB query.
    const history = makeHistoryMessages(HISTORY_SIZE);
    const lastDroppedId = history[1].id; // droppedCount - 1 = index 1
    // The handler reads from the pin onward: the pin row, then the rows after it.
    (prisma.aiMessage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: lastDroppedId,
      createdAt: history[1].createdAt,
    });
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(history.slice(2));
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({
        id: 'conv-cached',
        summary: 'cached-text',
        summaryUpToMessageId: lastDroppedId,
      })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Answer using cached context.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act — supply conversationId so existing conversation with cached summary is loaded
    await collect(streamChat({ ...baseRequest, conversationId: 'conv-cached' }));

    // Assert: summarizeMessages was NOT called — summary was reused from cache
    expect(summarizeMessages).not.toHaveBeenCalled();

    // Assert: no aiConversation.update call included a 'summary' field.
    // There may be other update calls, so we filter by whether 'summary' is in data.
    const updateCalls = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls;
    const summaryUpdateCall = updateCalls.find(
      (c: unknown[]) =>
        typeof (c[0] as Record<string, unknown>).data === 'object' &&
        'summary' in ((c[0] as Record<string, unknown>).data as object)
    );
    expect(summaryUpdateCall).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Crash-path error-marker persistence
// ---------------------------------------------------------------------------

describe('crash-path error-marker persistence', () => {
  it('persists an error-marker assistant message with metadata.error=true when handler crashes', async () => {
    // Arrange: provider throws so the outer catch fires; a conversationId is set
    // because prisma.aiConversation.create resolves (default beforeEach mock).
    const provider = {
      name: 'mock',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      chatStream: vi.fn(() => {
        throw new Error('Unexpected provider crash');
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    await collect(streamChat(baseRequest));

    // Assert: persistMessage delegates to prisma.aiMessage.create; look for
    // the error-marker row — role=assistant with metadata.error === true.
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const errorMarker = createCalls.find(
      (c: unknown[]) =>
        (c[0] as { data: Record<string, unknown> }).data.role === 'assistant' &&
        typeof (c[0] as { data: Record<string, unknown> }).data.metadata === 'object' &&
        ((c[0] as { data: Record<string, unknown> }).data.metadata as Record<string, unknown>)
          .error === true
    );

    expect(errorMarker).toBeDefined();
    expect((errorMarker![0] as { data: Record<string, unknown> }).data).toMatchObject({
      role: 'assistant',
      content: '[An error occurred and the response could not be completed.]',
      metadata: {
        error: true,
        errorCode: 'internal_error',
      },
    });
  });

  it('logs logger.warn and does not re-throw when persistMessage itself throws during crash handler', async () => {
    // Arrange: provider throws first (triggering the catch block), then
    // prisma.aiMessage.create throws on the error-marker write.
    let createCallCount = 0;
    const createImpl = async ({ data }: { data: Record<string, unknown> }) => {
      createCallCount++;
      // The first create is the user message (persisted before the LLM call).
      // Subsequent create calls are the error-marker write — throw on those.
      if (createCallCount > 1) {
        throw new Error('DB write failed');
      }
      return makeMessage({ ...data, id: `m_${createCallCount}` });
    };
    (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      createImpl
    );

    const provider = {
      name: 'mock',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      chatStream: vi.fn(() => {
        throw new Error('Provider exploded');
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act: collect must resolve without throwing — the nested catch absorbs the error.
    const events = await collect(streamChat(baseRequest));

    // Assert: stream still yields a terminal error event to the consumer.
    expect(events[events.length - 1]).toMatchObject({ type: 'error', code: 'internal_error' });

    // Assert: logger.warn was called with the "Failed to persist error-marker" message.
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to persist error-marker assistant message',
      expect.objectContaining({ conversationId: 'conv-1' })
    );
  });
});

// ---------------------------------------------------------------------------
// New branch-coverage tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Test 1: withToolTimeout — timeout reject fires
// ---------------------------------------------------------------------------

describe('withToolTimeout fires when dispatch hangs', () => {
  it('yields execution_error in capability_result when tool dispatch exceeds timeout', async () => {
    // Arrange: tool call script + dispatcher that never settles (hang)
    // Ensure input guard does not flag the message
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });

    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-hang', name: 'hang_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 2: follow-up after the timed-out result
      [
        { type: 'text', content: 'Handled timeout.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Dispatcher returns a promise that never resolves — the timeout must fire first.
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockReturnValue(
      new Promise(() => {
        /* intentionally never resolves */
      })
    );

    vi.useFakeTimers();
    try {
      // Act: start collecting without awaiting yet
      const streamPromise = collect(streamChat(baseRequest));

      // Advance past the 30 000 ms TOOL_DISPATCH_TIMEOUT_MS
      await vi.advanceTimersByTimeAsync(31_000);

      const events = await streamPromise;

      // Assert: the capability_result event contains an execution_error
      const capResult = events.find(
        (e) => (e as { type: string }).type === 'capability_result'
      ) as { type: 'capability_result'; result: { success: boolean; error?: { code: string } } };

      expect(capResult).toBeDefined();
      expect(capResult.result.success).toBe(false);
      expect(capResult.result.error?.code).toBe('execution_error');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 2: Conversation length cap reached
// ---------------------------------------------------------------------------

describe('conversation length cap', () => {
  it('yields conversation_length_cap_reached error when history meets the cap', async () => {
    // Arrange: capSettings has maxMessagesPerConversation = 5; DB count returns 5
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      maxConversationsPerUser: null,
      maxMessagesPerConversation: 5,
    });
    (prisma.aiMessage.count as ReturnType<typeof vi.fn>).mockResolvedValue(5);

    // Act: use an existing conversationId so findFirst is called
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: 'conv-capped' })
    );

    const events = await collect(streamChat({ ...baseRequest, conversationId: 'conv-capped' }));

    // Assert: error event with the correct code
    const errorEvt = events.find((e) => (e as { type: string }).type === 'error') as {
      type: 'error';
      code: string;
    };
    expect(errorEvt).toBeDefined();
    expect(errorEvt.code).toBe('conversation_length_cap_reached');

    // Provider should never be invoked — request terminated before LLM call
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Test 3: Per-user conversation cap reached
// ---------------------------------------------------------------------------

describe('per-user conversation cap', () => {
  it('yields conversation_cap_reached error when active conversations meet the cap', async () => {
    // Arrange: capSettings has maxConversationsPerUser = 3; count returns 3
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      maxConversationsPerUser: 3,
      maxMessagesPerConversation: null,
    });
    (prisma.aiConversation.count as ReturnType<typeof vi.fn>).mockResolvedValue(3);

    // Act: no conversationId in request → the handler tries to create a new conversation
    const events = await collect(streamChat({ ...baseRequest }));

    // Assert: error event with the correct code
    const errorEvt = events.find((e) => (e as { type: string }).type === 'error') as {
      type: 'error';
      code: string;
    };
    expect(errorEvt).toBeDefined();
    expect(errorEvt.code).toBe('conversation_cap_reached');

    // New conversation should never be created
    expect(prisma.aiConversation.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// An embed visitor owns conversations through `embedVisitorId` (#705, t-765)
// ---------------------------------------------------------------------------

describe('embed visitor conversations', () => {
  // `AiConversation.userId` is a FK to `user`, and a visitor is not a `User`
  // (owner ruling, 2026-10-06). Writing the visitor id there is what made a
  // visitor's first message fail at conversation-create.
  const VISITOR = 'embed_deadbeefdeadbeef';

  function replyOnce(): void {
    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
  }

  it('creates a visitor’s conversation with no userId, owned through embedVisitorId', async () => {
    replyOnce();

    await collect(streamChat({ ...baseRequest, userId: VISITOR }));

    const data = (prisma.aiConversation.create as ReturnType<typeof vi.fn>).mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: null, embedVisitorId: VISITOR, agentId: 'agent-1' });
  });

  it('skips the memory read for a visitor, who has no memory, and reads it for a user', async () => {
    replyOnce();
    await collect(streamChat({ ...baseRequest, userId: VISITOR }));
    expect(prisma.aiUserMemory.findMany).not.toHaveBeenCalled();

    replyOnce();
    await collect(streamChat({ ...baseRequest }));
    expect(prisma.aiUserMemory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', agentId: 'agent-1' } })
    );
  });

  it('names a visitor to hook subscribers as embedVisitorId, with userId null', async () => {
    // A subscriber that reads `userId` as a `User` must not get a visitor id.
    replyOnce();

    await collect(streamChat({ ...baseRequest, userId: VISITOR }));

    for (const event of ['conversation.started', 'message.created']) {
      const calls = (emitHookEvent as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([name]) => name === event
      );
      expect(calls.length).toBeGreaterThan(0);
      for (const [, payload] of calls) {
        expect(payload).toMatchObject({ userId: null, embedVisitorId: VISITOR });
      }
    }
  });

  it('names a visitor in the budget_exceeded webhook as embedVisitorId, with no actorUserId', async () => {
    // A receiver looks `actorUserId` up as a `User`; a visitor is not one.
    (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
      withinBudget: false,
      spent: 100,
      limit: 10,
      remaining: -90,
    });

    await collect(streamChat({ ...baseRequest, userId: VISITOR }));
    await vi.waitFor(() =>
      expect(dispatchWebhookEvent).toHaveBeenCalledWith('budget_exceeded', expect.anything())
    );

    const [, payload] = (dispatchWebhookEvent as ReturnType<typeof vi.fn>).mock.calls.find(
      ([name]) => name === 'budget_exceeded'
    ) as [string, Record<string, unknown>];
    expect(payload.embedVisitorId).toBe(VISITOR);
    expect(payload).not.toHaveProperty('actorUserId');
  });

  it('names a signed-in user to hook subscribers by userId alone', async () => {
    replyOnce();

    await collect(streamChat({ ...baseRequest }));

    const started = (emitHookEvent as ReturnType<typeof vi.fn>).mock.calls.find(
      ([name]) => name === 'conversation.started'
    );
    expect(started?.[1]).toMatchObject({ userId: 'u1' });
    expect(started?.[1]).not.toHaveProperty('embedVisitorId');
  });

  it('creates a signed-in user’s conversation with their userId and no embedVisitorId', async () => {
    replyOnce();

    await collect(streamChat({ ...baseRequest }));

    const data = (prisma.aiConversation.create as ReturnType<typeof vi.fn>).mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: 'u1' });
    expect(data).not.toHaveProperty('embedVisitorId');
  });

  it('continues only a conversation the visitor owns: the load filters on embedVisitorId', async () => {
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const events = await collect(
      streamChat({ ...baseRequest, userId: VISITOR, conversationId: 'conv-1' })
    );

    expect(prisma.aiConversation.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'conv-1',
        userId: null,
        embedVisitorId: VISITOR,
        agentId: 'agent-1',
        isActive: true,
      },
    });
    expect(events[0]).toMatchObject({ type: 'error', code: 'conversation_not_found' });
  });

  it('does not apply the per-user cap to a visitor, who cannot archive conversations', async () => {
    // Owner ruling, 2026-10-06: a visitor shares an identity behind a NAT and
    // cannot get back under the cap, so it would lock a whole address out.
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      maxConversationsPerUser: 3,
      maxMessagesPerConversation: null,
    });
    (prisma.aiConversation.count as ReturnType<typeof vi.fn>).mockResolvedValue(3);
    replyOnce();

    const events = await collect(streamChat({ ...baseRequest, userId: VISITOR }));

    expect(prisma.aiConversation.count).not.toHaveBeenCalled();
    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
    expect(prisma.aiConversation.create).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Test 4: Input guard falls back to global settings ('block')
// ---------------------------------------------------------------------------

describe('input guard global settings fallback (block)', () => {
  it("blocks request when agent has no inputGuardMode and global settings return 'block'", async () => {
    // Arrange: scanner flags; agent has inputGuardMode=null; global settings return 'block'
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: true,
      patterns: ['injection_pattern'],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ inputGuardMode: null })
    );
    (getOrchestrationSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      inputGuardMode: 'block',
      outputGuardMode: 'log_only',
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'Should not appear' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: input_blocked error is emitted
    const errorEvt = events.find((e) => (e as { type: string }).type === 'error') as
      { type: 'error'; code: string } | undefined;
    expect(errorEvt).toBeDefined();
    expect(errorEvt?.code).toBe('input_blocked');

    // Provider must NOT be invoked — request short-circuited
    expect(provider.chatStream).not.toHaveBeenCalled();

    // getOrchestrationSettings fetched to resolve the guard mode, and once
    // before it to route a confidential turn (§130 t-1038)
    expect(getOrchestrationSettings).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Test 5: Output guard 'warn_and_continue' yields warning event
// ---------------------------------------------------------------------------

describe('output guard warn_and_continue', () => {
  it("yields warning event with code 'output_flagged' then done when outputGuardMode='warn_and_continue'", async () => {
    // Arrange: output guard flags content; agent has outputGuardMode='warn_and_continue'
    // Ensure input guard does not flag the message (clear any bleed from test 4)
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ outputGuardMode: 'warn_and_continue', topicBoundaries: ['competitor'] })
    );
    (scanOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      flagged: true,
      topicMatches: ['competitor'],
      builtInMatches: [],
    });

    const provider = mockProvider([
      [
        { type: 'text', content: 'Talking about a competitor.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: warning event with 'output_flagged' code is present
    const warningEvt = events.find(
      (e) =>
        (e as { type: string }).type === 'warning' &&
        (e as { code?: string }).code === 'output_flagged'
    );
    expect(warningEvt).toBeDefined();
    expect(warningEvt).toMatchObject({ type: 'warning', code: 'output_flagged' });

    // Assert: stream still ends with done — not blocked
    expect(events[events.length - 1]).toMatchObject({ type: 'done' });

    // Assert: no 'output_blocked' error event was emitted
    const blockedEvt = events.find(
      (e) =>
        (e as { type: string }).type === 'error' &&
        (e as { code?: string }).code === 'output_blocked'
    );
    expect(blockedEvt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Test 6: Tool failure threshold in parallel dispatch
// ---------------------------------------------------------------------------

describe('tool failure threshold in parallel dispatch', () => {
  it('skips a broken tool and logs warning when failure count reaches threshold in parallel path', async () => {
    // Strategy: run 3 iterations.
    // Turn 1 (serial): broken_tool fails → failCount = 1
    // Turn 2 (serial): broken_tool fails → failCount = 2 (threshold reached)
    // Turn 3 (parallel): broken_tool + good_tool — broken_tool skipped, good_tool dispatched
    // Turn 4: text-only → done

    // Ensure input guard does not flag the message (clear any bleed from test 4)
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });

    const provider = mockProvider([
      // Turn 1: single broken_tool call
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: 'broken_tool', arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 2: single broken_tool call again
      [
        { type: 'tool_call', toolCall: { id: 'tc2', name: 'broken_tool', arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 3: parallel — broken_tool and good_tool
      [
        { type: 'tool_call', toolCall: { id: 'tc3', name: 'broken_tool', arguments: {} } },
        { type: 'tool_call', toolCall: { id: 'tc4', name: 'good_tool', arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 4: final text-only answer
      [
        { type: 'text', content: 'Done despite broken tool.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // broken_tool always fails; good_tool succeeds
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      (slug: string) => {
        if (slug === 'broken_tool') {
          return Promise.resolve({
            success: false,
            error: { code: 'execution_error', message: 'broken' },
          });
        }
        return Promise.resolve({ success: true, data: {} });
      }
    );

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: warning logged that broken_tool was skipped in parallel path
    expect(logger.warn).toHaveBeenCalledWith(
      'Skipping tool after repeated failures (parallel)',
      expect.objectContaining({ tool: 'broken_tool', failures: 2 })
    );

    // Assert: good_tool was dispatched (broken_tool skipped at threshold)
    const dispatchCalls = (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mock.calls;
    const goodToolCalls = dispatchCalls.filter((c: unknown[]) => c[0] === 'good_tool');
    expect(goodToolCalls.length).toBeGreaterThanOrEqual(1);

    // Assert: stream ended normally
    expect(events[events.length - 1]).toMatchObject({ type: 'done' });
  });
});

// ---------------------------------------------------------------------------
// Test 7: Tool execution catch path in serial dispatch
// ---------------------------------------------------------------------------

describe('tool execution catch path (serial dispatch)', () => {
  it('produces execution_error result when capabilityDispatcher.dispatch rejects', async () => {
    // Arrange: single tool call; dispatcher rejects with an Error
    // Ensure input guard does not flag the message (clear any bleed from test 4)
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });

    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc-err', name: 'error_tool', arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 2: follow-up after the error result
      [
        { type: 'text', content: 'The tool errored.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const rejectionError = new Error('Capability crashed unexpectedly');
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockRejectedValue(rejectionError);

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: capability_result event has success=false and code='execution_error'
    const capResult = events.find((e) => (e as { type: string }).type === 'capability_result') as {
      type: 'capability_result';
      result: { success: boolean; error?: { code: string; message: string } };
    };

    expect(capResult).toBeDefined();
    expect(capResult.result.success).toBe(false);
    expect(capResult.result.error?.code).toBe('execution_error');
    expect(capResult.result.error?.message).toBe('Capability crashed unexpectedly');

    // Assert: stream ended with done — not with an uncaught error
    expect(events[events.length - 1]).toMatchObject({ type: 'done' });
  });
});

// ---------------------------------------------------------------------------
// Test 8: Context invalidation after parallel capability results
// ---------------------------------------------------------------------------

describe('context invalidation after parallel capability results', () => {
  it('calls invalidateContext after parallel tool results when contextType/contextId are set', async () => {
    // Arrange: two tool calls in the same turn + request carries contextType/contextId
    // Ensure input guard does not flag the message (clear any bleed from test 4)
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });
    (buildContext as ReturnType<typeof vi.fn>).mockResolvedValue('=== LOCKED CONTEXT ===\ndata');
    (prisma.aiConversation.create as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ contextType: 'page', contextId: 'page-1' })
    );

    const provider = mockProvider([
      // Turn 1: parallel tool calls
      [
        { type: 'tool_call', toolCall: { id: 'tc-a', name: 'tool_alpha', arguments: {} } },
        { type: 'tool_call', toolCall: { id: 'tc-b', name: 'tool_beta', arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
      // Turn 2: final text
      [
        { type: 'text', content: 'Context updated.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    // Act: include contextType and contextId in the request
    const request = { ...baseRequest, contextType: 'page', contextId: 'page-1' };
    await collect(streamChat(request));

    // Assert: invalidateContext was called with the correct arguments (parallel path L781-782)
    expect(invalidateContext).toHaveBeenCalledWith('page', 'page-1', { userId: 'u1' });
  });
});

// ---------------------------------------------------------------------------
// Test 9: Budget re-check during tool loop — limit:null ternary
// ---------------------------------------------------------------------------

describe('mid-loop budget re-check with limit:null', () => {
  it('formats budget_exceeded message as "its" when mid-loop budget limit is null', async () => {
    // Arrange: initial budget OK; after tool call, budget exceeded with limit=null
    // Ensure input guard does not flag the message (clear any bleed from test 4)
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });

    let budgetCallCount = 0;
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (checkBudget as ReturnType<typeof vi.fn>).mockImplementation(() => {
      budgetCallCount++;
      if (budgetCallCount === 1) {
        return Promise.resolve({ withinBudget: true, spent: 0, limit: null, remaining: null });
      }
      // Mid-loop re-check: exceeded with no limit set
      return Promise.resolve({ withinBudget: false, spent: 50, limit: null, remaining: null });
    });

    const provider = mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc-mid', name: 'tool_x', arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'tool_use' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    // Act
    const events = await collect(streamChat(baseRequest));

    // Assert: budget_exceeded error event emitted after the tool call
    const errorEvt = events.find((e) => (e as { type: string }).type === 'error') as
      { type: 'error'; code: string; message: string } | undefined;
    expect(errorEvt).toBeDefined();
    expect(errorEvt?.code).toBe('budget_exceeded');
    // When limit is null, the message should use "its" rather than "$X.XX"
    expect(errorEvt?.message).toContain('its');
    expect(errorEvt?.message).not.toMatch(/\$\d/);

    // Budget was checked at least twice
    expect(budgetCallCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Test 10: History summarization — reuses existing summary
// ---------------------------------------------------------------------------

describe('history summarization — existing summary reuse', () => {
  const HISTORY_SIZE = 52; // exceeds MAX_HISTORY_MESSAGES (50) by 2

  function makeHistoryMessages(count: number) {
    return Array.from({ length: count }, (_, i) =>
      makeMessage({
        id: `reuse-msg-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Content ${i}`,
        conversationId: 'conv-reuse',
      })
    );
  }

  it('does not call summarizeMessages when conversation.summary matches the last dropped message id', async () => {
    // Arrange: 52 history messages; last dropped = index 1 (droppedCount=2)
    // Ensure input guard does not flag the message (clear any bleed from test 4)
    (scanForInjection as ReturnType<typeof vi.fn>).mockReturnValue({
      flagged: false,
      patterns: [],
    });

    // Mock returns descending order (newest first) to match the real DB query.
    const history = makeHistoryMessages(HISTORY_SIZE);
    const lastDroppedId = history[1].id; // droppedCount - 1 = index 1

    // The handler reads from the pin onward: the pin row, then the rows after it.
    (prisma.aiMessage.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: lastDroppedId,
      createdAt: history[1].createdAt,
    });
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(history.slice(2));
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({
        id: 'conv-reuse',
        summary: 'previously-generated-summary',
        summaryUpToMessageId: lastDroppedId,
      })
    );

    const provider = mockProvider([
      [
        { type: 'text', content: 'Using cached summary.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    await collect(streamChat({ ...baseRequest, conversationId: 'conv-reuse' }));

    // Assert: summarizeMessages was NOT called — summary was reused from cache
    expect(summarizeMessages).not.toHaveBeenCalled();

    // Assert: no update with summary key was made (no re-persistence needed)
    const updateCalls = (prisma.aiConversation.updateMany as ReturnType<typeof vi.fn>).mock.calls;
    const summaryUpdateCall = updateCalls.find(
      (c: unknown[]) =>
        typeof (c[0] as Record<string, unknown>).data === 'object' &&
        'summary' in ((c[0] as Record<string, unknown>).data as object)
    );
    expect(summaryUpdateCall).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Evaluation log mirroring (Phase 1 of named-metrics work)
//
// When `contextType === 'evaluation'` and a contextId is present, the
// streaming handler writes `AiEvaluationLog` rows alongside `AiMessage`
// rows. No-op for any other contextType. Failures must not abort the
// chat turn.
// ---------------------------------------------------------------------------

describe('evaluation log mirroring', () => {
  const evalRequest = {
    ...baseRequest,
    contextType: 'evaluation' as const,
    contextId: 'eval-123',
  };

  it('writes user_input and ai_response logs on a no-tool turn', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi there.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(evalRequest));

    const calls = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls;
    const events = calls.map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data);

    expect(events.map((d) => (d as { eventType: string }).eventType)).toEqual([
      'user_input',
      'ai_response',
    ]);
    expect(events.every((d) => (d as { sessionId: string }).sessionId === 'eval-123')).toBe(true);
    expect(events.map((d) => (d as { sequenceNumber: number }).sequenceNumber)).toEqual([1, 2]);
    expect((events[0] as { content: string }).content).toBe('Hello there');
    expect((events[1] as { content: string }).content).toBe('Hi there.');
    expect((events[1] as { tokenUsage: unknown }).tokenUsage).toMatchObject({
      inputTokens: 10,
      outputTokens: 3,
    });
  });

  it('continues monotonic sequenceNumber when the session already has logs', async () => {
    (prisma.aiEvaluationLog.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      sequenceNumber: 7,
    });
    const provider = mockProvider([
      [
        { type: 'text', content: 'Sure.' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(evalRequest));

    const calls = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls;
    const seqs = calls.map(
      (c: unknown[]) => (c[0] as { data: { sequenceNumber: number } }).data.sequenceNumber
    );
    expect(seqs).toEqual([8, 9]);
    // findFirst is cached after first lookup within a turn.
    expect(prisma.aiEvaluationLog.findFirst).toHaveBeenCalledTimes(1);
  });

  it('snapshots citations onto the ai_response log metadata', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { query: 'q' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Answer with [1].' },
        { type: 'done', usage: { inputTokens: 30, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {
        results: [
          {
            chunkId: 'c1',
            documentId: 'd1',
            documentName: 'Doc',
            content: 'Body.',
            patternNumber: null,
            patternName: null,
            section: 'Page 1',
            similarity: 0.9,
          },
        ],
      },
    });

    await collect(streamChat(evalRequest));

    const calls = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls;
    const aiResponseCall = calls.find(
      (c: unknown[]) => (c[0] as { data: { eventType: string } }).data.eventType === 'ai_response'
    );
    expect(aiResponseCall).toBeDefined();
    const meta = (aiResponseCall as unknown[])[0] as {
      data: { metadata?: { citations?: Array<{ marker: number; chunkId: string }> } };
    };
    expect(meta.data.metadata?.citations).toHaveLength(1);
    expect(meta.data.metadata?.citations?.[0]).toMatchObject({ marker: 1, chunkId: 'c1' });
  });

  it('writes capability_call and capability_result for a single-tool turn', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { query: 'q' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await collect(streamChat(evalRequest));

    const calls = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls;
    const types = calls.map(
      (c: unknown[]) => (c[0] as { data: { eventType: string } }).data.eventType
    );
    expect(types).toEqual(['user_input', 'capability_call', 'capability_result', 'ai_response']);

    const callRow = calls[1][0] as {
      data: { capabilitySlug: string; inputData: { query: string } };
    };
    expect(callRow.data.capabilitySlug).toBe('search_knowledge_base');
    expect(callRow.data.inputData).toEqual({ query: 'q' });

    const resultRow = calls[2][0] as {
      data: { capabilitySlug: string; outputData: unknown; executionTimeMs: number };
    };
    expect(resultRow.data.capabilitySlug).toBe('search_knowledge_base');
    expect(resultRow.data.executionTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('does not write evaluation logs when contextType is not "evaluation"', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hi.' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, contextType: 'pattern', contextId: '5' }));

    expect(prisma.aiEvaluationLog.create).not.toHaveBeenCalled();
  });

  it('does not abort the chat turn when an evaluation log write throws', async () => {
    (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('db down')
    );
    const provider = mockProvider([
      [
        { type: 'text', content: 'Still works.' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(evalRequest));
    const types = (events as Array<{ type: string }>).map((e) => e.type);
    expect(types).toContain('done');
    expect(types).not.toContain('error');
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to write evaluation log (non-fatal)',
      expect.objectContaining({ sessionId: 'eval-123' })
    );
  });

  it('writes capability_call and capability_result for a parallel two-tool turn', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-a', name: 'search_knowledge_base', arguments: { query: 'a' } },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-b', name: 'get_weather', arguments: { city: 'LDN' } },
        },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 30, outputTokens: 4 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation((slug: string) =>
      Promise.resolve({ success: true, data: { source: slug } })
    );

    await collect(streamChat(evalRequest));

    const calls = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls;
    const events = calls.map(
      (c: unknown[]) => (c[0] as { data: { eventType: string; capabilitySlug?: string } }).data
    );
    // Expected order:
    //   1 user_input
    //   2 capability_call (tc-a)
    //   3 capability_call (tc-b)   ← both call events fire before any result
    //   4 capability_result (tc-a)
    //   5 capability_result (tc-b)
    //   6 ai_response (terminal)
    expect(events.map((e) => e.eventType)).toEqual([
      'user_input',
      'capability_call',
      'capability_call',
      'capability_result',
      'capability_result',
      'ai_response',
    ]);
    expect(events[1].capabilitySlug).toBe('search_knowledge_base');
    expect(events[2].capabilitySlug).toBe('get_weather');
    expect(events[3].capabilitySlug).toBe('search_knowledge_base');
    expect(events[4].capabilitySlug).toBe('get_weather');
  });

  it('writes capability_call and capability_result for skipped parallel tools', async () => {
    // Trigger skipped path for the parallel branch by using two tools where
    // one was already failing past TOOL_FAILURE_THRESHOLD before this turn.
    // We seed three turns: two early failures so the failure counter for
    // `broken` clears the threshold, then a third turn that calls broken
    // alongside good_tool — broken is skipped, good_tool dispatches.
    const provider = mockProvider([
      // Turn 1: broken tool only — fails
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-1', name: 'broken_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 2: broken tool again — fails again, now at threshold
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-2', name: 'broken_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 3: parallel — broken_tool will be skipped, good_tool dispatches
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-3', name: 'broken_tool', arguments: {} },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc-4', name: 'good_tool', arguments: {} },
        },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      // Turn 4: final answer
      [
        { type: 'text', content: 'Wrap.' },
        { type: 'done', usage: { inputTokens: 8, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation((slug: string) => {
      if (slug === 'broken_tool')
        return Promise.resolve({ success: false, error: { code: 'oops', message: 'broken' } });
      return Promise.resolve({ success: true, data: { ok: true } });
    });

    await collect(streamChat(evalRequest));

    const calls = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls;
    // The skipped-tool branch in the parallel path should still emit a
    // call+result pair for `broken_tool` on turn 3 (so the transcript
    // is complete) — capability_result carries the unavailable error.
    const skippedResultRows = calls
      .map(
        (c: unknown[]) =>
          c[0] as { data: { eventType: string; capabilitySlug?: string; outputData?: unknown } }
      )
      .filter(
        (d) => d.data.eventType === 'capability_result' && d.data.capabilitySlug === 'broken_tool'
      );
    // Three turns of broken_tool: turn 1 (single-tool failure), turn 2
    // (single-tool failure), turn 3 (parallel skipped). All three result
    // rows must exist in the eval log.
    expect(skippedResultRows.length).toBeGreaterThanOrEqual(3);

    // The turn-3 skipped result must carry the tool_unavailable code.
    const turn3Skip = skippedResultRows[skippedResultRows.length - 1];
    const out = turn3Skip.data.outputData as
      { success: boolean; error?: { code: string } } | undefined;
    expect(out?.success).toBe(false);
    expect(out?.error?.code).toBe('tool_unavailable');
  });

  // ── Ownership enforcement (security review fix) ────────────────────────

  it('refuses to write logs when the caller does not own the eval session', async () => {
    // The ownership check uses findFirst({ id, userId }) — when the caller
    // is not the owner, that call returns null. Simulate that here.
    (prisma.aiEvaluationSession.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const provider = mockProvider([
      [
        { type: 'text', content: 'denied response' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(streamChat(evalRequest));

    // Chat completes normally — denial must never abort the turn.
    expect((events as Array<{ type: string }>).map((e) => e.type)).toContain('done');
    // Zero eval log writes for this session.
    expect(prisma.aiEvaluationLog.create).not.toHaveBeenCalled();
    // Warn logged with sessionId + userId for incident triage.
    expect(logger.warn).toHaveBeenCalledWith(
      'Evaluation log write denied — session not owned by caller',
      expect.objectContaining({ sessionId: 'eval-123', userId: 'u1' })
    );
  });

  it('refuses to write logs when the eval session does not exist', async () => {
    // Same code path as cross-user — findFirst returns null.
    (prisma.aiEvaluationSession.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const provider = mockProvider([
      [
        { type: 'text', content: 'still no logs' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...evalRequest, contextId: 'no-such-session' }));
    expect(prisma.aiEvaluationLog.create).not.toHaveBeenCalled();
  });

  it('caches the ownership check across many events in the same turn', async () => {
    // A turn with several events — user_input, capability_call,
    // capability_result, ai_response — should produce exactly one
    // ownership-check query.
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { q: '?' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 0 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'final.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await collect(streamChat(evalRequest));

    // Ownership lookup is cached — exactly one call per turn.
    expect(prisma.aiEvaluationSession.findFirst).toHaveBeenCalledTimes(1);
    // But four eval log rows were written (user_input, call, result,
    // ai_response).
    expect(prisma.aiEvaluationLog.create).toHaveBeenCalledTimes(4);
  });
});

// ---------------------------------------------------------------------------
// Attachment gate (Phase 2 image/PDF input)
// ---------------------------------------------------------------------------

describe('attachment gate', () => {
  const PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

  function imageAttachment() {
    return { name: 'photo.png', mediaType: 'image/png', data: PNG_BASE64 };
  }

  function pdfAttachment() {
    return {
      name: 'doc.pdf',
      mediaType: 'application/pdf',
      data: Buffer.from('%PDF-1.4\nfake').toString('base64'),
    };
  }

  it('returns SSE IMAGE_DISABLED when the per-agent toggle is off', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableImageInput: false })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    });

    const events = await collect(streamChat({ ...baseRequest, attachments: [imageAttachment()] }));

    const errorEvent = events.find((e) => (e as { type: string }).type === 'error');
    expect(errorEvent).toMatchObject({ type: 'error', code: 'IMAGE_DISABLED' });
    // Gate fires before any provider work, so the chat call never happens.
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
    // And the capability assert is never reached because the toggle gate fires first.
    expect(assertModelSupportsAttachments).not.toHaveBeenCalled();
  });

  it('returns SSE IMAGE_DISABLED when the global kill switch is off', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableImageInput: true })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: false,
      documentInputGloballyEnabled: true,
    });

    const events = await collect(streamChat({ ...baseRequest, attachments: [imageAttachment()] }));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      code: 'IMAGE_DISABLED',
    });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });

  it('returns SSE PDF_DISABLED when the per-agent document toggle is off', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableDocumentInput: false })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    });

    const events = await collect(streamChat({ ...baseRequest, attachments: [pdfAttachment()] }));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      code: 'PDF_DISABLED',
    });
    expect(assertModelSupportsAttachments).not.toHaveBeenCalled();
  });

  it('returns SSE PDF_DISABLED when the global document kill switch is off', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableDocumentInput: true })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: false,
    });

    const events = await collect(streamChat({ ...baseRequest, attachments: [pdfAttachment()] }));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      code: 'PDF_DISABLED',
    });
  });

  describe.each([
    ['a text file', 'notes.txt', 'text/plain', () => Buffer.from('Plain notes.')],
    [
      'a CSV file',
      'rows.csv',
      'text/csv',
      () => Buffer.from('name,email\nPriya,priya@example.com'),
    ],
    ['a markdown file', 'notes.md', 'text/markdown', () => Buffer.from('# Notes')],
    ['a DOCX', 'letter.docx', DOCX_MEDIA_TYPE, () => makeDocx(['Dear customer'])],
  ] as const)('%s is a document for the document switches (t-1263)', (_what, name, type, bytes) => {
    it("is refused when the agent's document toggle is off, before anything is saved or sent", async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ enableDocumentInput: false })
      );
      (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        imageInputGloballyEnabled: true,
        documentInputGloballyEnabled: true,
      });

      const events = await collect(
        streamChat({ ...baseRequest, attachments: [makeAttachment(name, type, bytes())] })
      );

      expect(events).toEqual([
        {
          type: 'error',
          code: 'PDF_DISABLED',
          message: 'Document input is not enabled for this agent. Ask an admin to turn it on.',
        },
      ]);
      expect(prisma.aiMessage.create).not.toHaveBeenCalled();
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
    });

    it('is refused when document input is off for the whole install', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ enableDocumentInput: true })
      );
      (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        imageInputGloballyEnabled: true,
        documentInputGloballyEnabled: false,
      });

      const events = await collect(
        streamChat({ ...baseRequest, attachments: [makeAttachment(name, type, bytes())] })
      );

      expect(events).toEqual([
        {
          type: 'error',
          code: 'PDF_DISABLED',
          message: 'Document input is currently disabled platform-wide. Try again later.',
        },
      ]);
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
    });
  });

  it('returns SSE IMAGE_NOT_SUPPORTED when the model lacks the vision capability', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableImageInput: true })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    });
    const { ProviderError } = await import('@/lib/orchestration/llm/provider');
    (assertModelSupportsAttachments as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ProviderError('Model lacks vision', {
        code: 'CAPABILITY_NOT_SUPPORTED',
        retriable: false,
      })
    );

    const events = await collect(streamChat({ ...baseRequest, attachments: [imageAttachment()] }));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      code: 'IMAGE_NOT_SUPPORTED',
    });
    expect(getProviderWithFallbacks).not.toHaveBeenCalled();
  });

  it('returns SSE PDF_NOT_SUPPORTED when only PDFs are attached and the model lacks documents', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableDocumentInput: true })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    });
    const { ProviderError } = await import('@/lib/orchestration/llm/provider');
    (assertModelSupportsAttachments as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ProviderError('Model lacks documents', {
        code: 'CAPABILITY_NOT_SUPPORTED',
        retriable: false,
      })
    );

    const events = await collect(streamChat({ ...baseRequest, attachments: [pdfAttachment()] }));

    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      code: 'PDF_NOT_SUPPORTED',
    });
  });

  it('falls back to the generic IMAGE_NOT_SUPPORTED when both attachment kinds fail', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableImageInput: true, enableDocumentInput: true })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    });
    const { ProviderError } = await import('@/lib/orchestration/llm/provider');
    (assertModelSupportsAttachments as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ProviderError('Model lacks both', {
        code: 'CAPABILITY_NOT_SUPPORTED',
        retriable: false,
      })
    );

    const events = await collect(
      streamChat({
        ...baseRequest,
        attachments: [imageAttachment(), pdfAttachment()],
      })
    );

    // Mixed mode collapses to IMAGE_NOT_SUPPORTED with a "all of the
    // attached files" copy; assert the code, not the message.
    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      code: 'IMAGE_NOT_SUPPORTED',
    });
  });

  it.each([
    ['the org’s own key', true],
    ['the platform’s key', false],
  ])(
    'marks the attachment row with the key of the provider the turn picked: %s (§137)',
    async (_label, onOwnKey) => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ enableImageInput: true, enableDocumentInput: true })
      );
      (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        imageInputGloballyEnabled: true,
        documentInputGloballyEnabled: true,
      });
      (assertModelSupportsAttachments as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
      const picked = mockProvider([
        [
          { type: 'text', content: 'I can see it.' },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
        ],
      ]);
      // A fallback, not the agent's primary ('anthropic').
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: picked,
        usedSlug: 'openai',
      });
      // Whatever the primary is, the row follows the provider the call went to.
      vi.mocked(providerUsesOrgOwnKey).mockResolvedValue(!onOwnKey);
      vi.mocked(usesOrgOwnKey).mockImplementation((p) => onOwnKey && p === picked);

      try {
        await collect(streamChat({ ...baseRequest, attachments: [imageAttachment()] }));

        expect(logCost).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: CostOperation.VISION,
            provider: 'openai',
            ownKey: onOwnKey,
          })
        );
      } finally {
        vi.mocked(usesOrgOwnKey).mockImplementation(() => false);
        vi.mocked(providerUsesOrgOwnKey).mockImplementation(async () => false);
      }
    }
  );

  it('never persists attachment bytes on a successful attachment turn', async () => {
    // The invariant `tests/helpers/no-attachment-persistence.ts` was written
    // for — and, until now, was not wired to anything, so nothing enforced it.
    //
    // It holds today only by construction: `persistMessage` builds its `data`
    // from a fixed allowlist (conversationId, role, content, metadata,
    // provenance, …) with no attachment field, so bytes cannot reach
    // `aiMessage.create`. That is exactly the kind of implicit guarantee a
    // later contributor breaks silently — by adding `attachments` to
    // `PersistMessageParams`, or by folding base64 into `metadata`.
    //
    // The guard detects both a suspect KEY name and a base64 payload SHAPE.
    // The shape check is load-bearing, not belt-and-braces: the first version
    // of this test checked keys only, and a mutation persisting the real
    // field (`metadata.files[].data` — attachments are `{name, mediaType,
    // data}`) passed it while writing the whole PNG to the database. Verified
    // by mutation both ways: keys-only passed, shape-aware fails naming the
    // PNG and PDF magic bytes.
    //
    // Every other test in this block exercises a REJECTION path, which errors
    // before any persistence happens. The turn has to succeed for the
    // assertion to mean anything.
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ enableImageInput: true, enableDocumentInput: true })
    );
    (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    });
    (assertModelSupportsAttachments as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const provider = mockProvider([
      [
        { type: 'text', content: 'I can see it.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = await collect(
      streamChat({
        ...baseRequest,
        attachments: [imageAttachment(), pdfAttachment()],
      })
    );

    // Guard the guard: if the turn errored, the assertion below passes
    // vacuously because nothing was ever persisted.
    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeUndefined();
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    expect(createCalls.some((c: any) => c[0].data.role === 'user')).toBe(true);

    // Every sink this turn writes to, not just the message row. The invariant
    // in the helper's docblock is "only the user's text becomes an AiMessage,
    // and only an aggregate cost row goes to AiCostLog" — asserting on
    // aiMessage.create alone would leave base64 folded into a conversation
    // title, an eval log or a logCost metadata field completely uncovered.
    // Both existing audio-guard consumers assert over logCost for this reason.
    const sinks: Array<[string, unknown]> = [
      ['prisma.aiMessage.create', prisma.aiMessage.create],
      ['prisma.aiConversation.create', prisma.aiConversation.create],
      ['prisma.aiConversation.update', prisma.aiConversation.update],
      ['prisma.aiEvaluationLog.create', prisma.aiEvaluationLog.create],
      ['logCost', logCost],
    ];
    for (const [label, sink] of sinks) {
      assertNoAttachmentPersistence(sink as { mock: { calls: unknown[][] } }, label);
    }
  });

  it('does not run the gate when there are no attachments', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(makeAgent());
    // Even without a settings mock, the no-attachment path should
    // skip the gate completely. We don't run the full stream here —
    // just assert the gate calls never fired before downstream
    // dependencies are exercised.
    const provider = mockProvider([[{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 } }]]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    await collect(streamChat(baseRequest));
    expect(assertModelSupportsAttachments).not.toHaveBeenCalled();
  });

  // ─── Reasoning summary (t-953) ─────────────────────────────────────────────

  describe('reasoning summary', () => {
    function setupReasoningTurns() {
      const provider = mockProvider([
        [
          { type: 'reasoning', text: 'Need the order. ' },
          { type: 'reasoning', text: 'Look it up.' },
          {
            type: 'tool_call',
            toolCall: { id: 'tc1', name: 'lookup_order', arguments: { orderId: 'o_1' } },
          },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'tool_use' },
        ],
        [
          { type: 'reasoning', text: 'It shipped.' },
          { type: 'text', content: 'Your order shipped.' },
          { type: 'done', usage: { inputTokens: 6, outputTokens: 4 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: { id: 'o_1' },
      });
    }

    function persistedAssistantMetadata(): Array<Record<string, unknown> | undefined> {
      return (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls
        .map(
          ([args]) => (args as { data: { role: string; metadata?: Record<string, unknown> } }).data
        )
        .filter((data) => data.role === 'assistant')
        .map((data) => data.metadata);
    }

    it('streams reasoning deltas on includeTrace, with a paragraph break between iterations', async () => {
      setupReasoningTurns();
      const events = await collect(streamChat({ ...baseRequest, includeTrace: true }));
      const reasoning = events.filter((e) => (e as { type: string }).type === 'reasoning');
      expect(reasoning).toEqual([
        { type: 'reasoning', delta: 'Need the order. ' },
        { type: 'reasoning', delta: 'Look it up.' },
        { type: 'reasoning', delta: '\n\nIt shipped.' },
      ]);
    });

    it('streams no reasoning event when includeTrace is unset (consumer and embed)', async () => {
      setupReasoningTurns();
      const events = await collect(streamChat(baseRequest));
      expect(events.some((e) => (e as { type: string }).type === 'content')).toBe(true);
      expect(events.some((e) => (e as { type: string }).type === 'reasoning')).toBe(false);
    });

    it('persists each iteration’s reasoning on its own assistant message, with or without includeTrace', async () => {
      setupReasoningTurns();
      await collect(streamChat(baseRequest));
      expect(persistedAssistantMetadata().map((m) => m?.reasoningSummary)).toEqual([
        'Need the order. Look it up.',
        'It shipped.',
      ]);
    });

    it('leaves reasoningSummary off when the provider streamed none', async () => {
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hi.' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      await collect(streamChat({ ...baseRequest, includeTrace: true }));
      const metadata = persistedAssistantMetadata();
      expect(metadata).toHaveLength(1);
      expect(metadata[0]).not.toHaveProperty('reasoningSummary');
    });
  });

  // ─── includeTrace opt-in ─────────────────────────────────────────────────

  describe('includeTrace', () => {
    function setupToolTurn() {
      const provider = mockProvider([
        [
          { type: 'text', content: 'Looking it up. ' },
          {
            type: 'tool_call',
            toolCall: { id: 'tc1', name: 'lookup_order', arguments: { orderId: 'o_1' } },
          },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'tool_use' },
        ],
        [
          { type: 'text', content: 'Here is the answer.' },
          { type: 'done', usage: { inputTokens: 6, outputTokens: 4 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: { id: 'o_1' },
      });
      return provider;
    }

    it('omits the trace field from capability_result when includeTrace is unset', async () => {
      setupToolTurn();
      const events = await collect(streamChat(baseRequest));
      const cap = events.find((e) => (e as { type: string }).type === 'capability_result') as {
        type: 'capability_result';
        trace?: unknown;
      };
      expect(cap).toBeDefined();
      expect(cap.trace).toBeUndefined();
    });

    it('attaches a trace object with args + latency + success when includeTrace: true', async () => {
      setupToolTurn();
      const events = await collect(streamChat({ ...baseRequest, includeTrace: true }));
      const cap = events.find((e) => (e as { type: string }).type === 'capability_result') as {
        type: 'capability_result';
        trace?: {
          slug: string;
          arguments: { orderId: string };
          latencyMs: number;
          success: boolean;
          errorCode?: string;
          resultPreview?: string;
        };
      };
      expect(cap.trace).toBeDefined();
      expect(cap.trace?.slug).toBe('lookup_order');
      expect(cap.trace?.arguments).toEqual({ orderId: 'o_1' });
      expect(cap.trace?.success).toBe(true);
      expect(cap.trace?.errorCode).toBeUndefined();
      // Latency must be non-negative (real clock-derived value)
      expect(cap.trace?.latencyMs).toBeGreaterThanOrEqual(0);
      // resultPreview is the truncated JSON of the dispatch result
      expect(cap.trace?.resultPreview).toContain('o_1');
    });

    it('captures errorCode on a failing dispatch when includeTrace: true', async () => {
      const provider = mockProvider([
        [
          {
            type: 'tool_call',
            toolCall: { id: 'tc1', name: 'lookup_order', arguments: { orderId: 'x' } },
          },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 0 }, finishReason: 'tool_use' },
        ],
        [
          { type: 'text', content: 'Sorry, no luck.' },
          { type: 'done', usage: { inputTokens: 6, outputTokens: 4 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        error: { code: 'not_found', message: 'no such order' },
      });

      const events = await collect(streamChat({ ...baseRequest, includeTrace: true }));
      const cap = events.find((e) => (e as { type: string }).type === 'capability_result') as {
        type: 'capability_result';
        trace?: { success: boolean; errorCode?: string };
      };
      expect(cap.trace?.success).toBe(false);
      expect(cap.trace?.errorCode).toBe('not_found');
    });

    it('persists capabilityCalls onto the terminal assistant message provenance bundle (includeTrace=true)', async () => {
      setupToolTurn();
      await collect(streamChat({ ...baseRequest, includeTrace: true }));

      const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
      const assistantCalls = createCalls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      // The handler persists one assistant row per LLM iteration (here 2 — interim + terminal).
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: { provenance?: { capabilityCalls?: Array<{ slug: string }> } };
      };
      expect(terminal.data.provenance?.capabilityCalls).toBeDefined();
      expect(terminal.data.provenance?.capabilityCalls?.[0]?.slug).toBe('lookup_order');
    });

    // Audit substrate is always-on. The `includeTrace` flag still
    // controls the live SSE event surface, but persisted provenance is
    // unconditional.
    it('persists capabilityCalls onto the terminal assistant message provenance bundle (includeTrace=false)', async () => {
      setupToolTurn();
      await collect(streamChat(baseRequest));

      const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
      const assistantCalls = createCalls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: { provenance?: { capabilityCalls?: Array<{ slug: string }> } };
      };
      expect(terminal.data.provenance?.capabilityCalls).toBeDefined();
      expect(terminal.data.provenance?.capabilityCalls?.[0]?.slug).toBe('lookup_order');
    });

    it('fits a turn with more provider runs than provenance keeps to its limit (t-956)', async () => {
      const runs = Array.from({ length: 70 }, (_, i) => ({
        type: 'openai_code_interpreter_call' as const,
        id: `ci_${i}`,
        status: 'completed' as const,
        containerId: 'cntr_1',
        code: `print(${i})`,
        outputs: [{ type: 'logs' as const, logs: String(i) }],
        durationMs: 10,
      }));
      const provider = mockProvider([
        [
          { type: 'text', content: 'Done.' },
          {
            type: 'done',
            usage: { inputTokens: 5, outputTokens: 2 },
            finishReason: 'stop',
            reasoning: runs,
          },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'openai',
      });

      await collect(streamChat(baseRequest));

      const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
      const terminal = createCalls
        .filter((c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant')
        .at(-1)?.[0] as {
        data: { provenance?: { capabilityCalls?: Array<{ arguments: unknown }> } };
      };
      const kept = terminal.data.provenance?.capabilityCalls ?? [];
      // The read schema's limit: a 70-entry list would fail it and lose the provenance.
      expect(kept).toHaveLength(64);
      expect(kept[0].arguments).toEqual({ code: 'print(0)' });
      expect(kept[63].arguments).toEqual({ code: 'print(63)' });
    });

    it('omits the SSE `trace` field on capability_result events when includeTrace=false', async () => {
      setupToolTurn();
      const events = await collect(streamChat(baseRequest));
      const cap = events.find((e) => (e as { type: string }).type === 'capability_result') as {
        type: 'capability_result';
        trace?: unknown;
      };
      expect(cap).toBeDefined();
      // Audit substrate is persisted, but the live SSE payload stays
      // minimal — only admin internal surfaces opt in to the trace shape.
      expect(cap.trace).toBeUndefined();
    });
  });

  describe('provenance scalars', () => {
    it('pins modelId + providerSlug on the terminal assistant message', async () => {
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hello.' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      await collect(streamChat(baseRequest));

      const assistantCalls = (
        prisma.aiMessage.create as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: { modelId?: string; providerSlug?: string };
      };
      expect(terminal.data.modelId).toBeTruthy();
      expect(terminal.data.providerSlug).toBeTruthy();
    });

    it('does not pin scalars on user messages', async () => {
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hi.' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      await collect(streamChat(baseRequest));

      const userCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'user'
      );
      expect(userCalls).toHaveLength(1);
      const user = userCalls[0][0] as {
        data: { modelId?: string; providerSlug?: string };
      };
      expect(user.data.modelId).toBeUndefined();
      expect(user.data.providerSlug).toBeUndefined();
    });
  });

  describe('agent version pin (#811)', () => {
    type Row = {
      data: {
        role: string;
        agentVersionId?: string;
        metadata?: Record<string, unknown>;
      };
    };
    const persistedMessages = (): Row[] =>
      (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0] as Row
      );
    const assistantRows = (): Row[] =>
      persistedMessages().filter((m) => m.data.role === 'assistant');

    function setupTextTurn() {
      const provider = mockProvider([
        [
          { type: 'text', content: 'Hello.' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
    }

    it('loads only the latest AiAgentVersion id alongside the agent', async () => {
      setupTextTurn();
      await collect(streamChat(baseRequest));

      const query = (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        include: { versions?: unknown };
      };
      expect(query.include.versions).toEqual({
        orderBy: { version: 'desc' },
        take: 1,
        select: { id: true },
      });
    });

    it('reads the agent and its newest version through one consistent read', async () => {
      setupTextTurn();
      await collect(streamChat(baseRequest));

      // A bare `prisma.aiAgent.findFirst` would read the version in a second
      // snapshot and could pin a turn to a version it did not run (t-779).
      expect(readAgentConsistently).toHaveBeenCalledWith(prisma, expect.any(Function));
    });

    it('pins the latest version id on the terminal assistant message', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ versions: [{ id: 'ver-latest' }] })
      );
      setupTextTurn();
      await collect(streamChat(baseRequest));

      const rows = assistantRows();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.data.agentVersionId).toBe('ver-latest');
      }
    });

    it('pins the version on the error marker once the agent has loaded', async () => {
      const failingProvider = {
        name: 'failing',
        isLocal: false,
        chat: vi.fn(),
        embed: vi.fn(),
        listModels: vi.fn(),
        testConnection: vi.fn(),
        // eslint-disable-next-line require-yield
        chatStream: vi.fn(async function* () {
          throw new ProviderError('hit max_completion_tokens', {
            code: 'truncated_no_output',
            retriable: false,
          });
        }),
      };
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ fallbackProviders: [], versions: [{ id: 'ver-latest' }] })
      );
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider: failingProvider,
        usedSlug: 'anthropic',
      });
      await collect(streamChat(baseRequest));

      const marker = assistantRows().find((m) => m.data.metadata?.error === true);
      expect(marker).toBeDefined();
      expect(marker?.data.agentVersionId).toBe('ver-latest');
    });

    it('leaves the pin unset on every row for an agent with no version history', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ versions: [] })
      );
      setupTextTurn();
      await collect(streamChat(baseRequest));

      const rows = persistedMessages();
      expect(rows.length).toBeGreaterThan(1);
      for (const row of rows) {
        expect(row.data).not.toHaveProperty('agentVersionId');
      }
    });

    it('pins the user message too, matching the workflow chat_turn executor', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ versions: [{ id: 'ver-latest' }] })
      );
      setupTextTurn();
      await collect(streamChat(baseRequest));

      const user = persistedMessages().find((m) => m.data.role === 'user');
      expect(user).toBeDefined();
      expect(user?.data.agentVersionId).toBe('ver-latest');
    });

    it('leaves tool-result rows unpinned', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ versions: [{ id: 'ver-latest' }] })
      );
      const provider = mockProvider([
        [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'tool_use' },
        ],
        [
          { type: 'text', content: 'Done.' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: 'result',
      });
      await collect(streamChat(baseRequest));

      const tools = persistedMessages().filter((m) => m.data.role === 'tool');
      expect(tools.length).toBeGreaterThan(0);
      for (const row of tools) expect(row.data).not.toHaveProperty('agentVersionId');
    });

    it('pins the budget-exceeded assistant message', async () => {
      (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
        withinBudget: true,
        spent: 0.1,
        limit: 100,
        remaining: 99.9,
      });
      // The default cost fixture is $0.03 per iteration; a $0.02 cap trips it.
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ maxCostPerTurnUsd: 0.02, versions: [{ id: 'ver-latest' }] })
      );
      const provider = mockProvider([
        [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'search', arguments: {} } },
          { type: 'done', usage: { inputTokens: 1000, outputTokens: 500 } },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      await collect(streamChat(baseRequest));

      const breach = assistantRows().find(
        (m) =>
          (m.data.metadata as { endedReason?: string } | undefined)?.endedReason ===
          'budget_exceeded'
      );
      expect(breach).toBeDefined();
      expect(breach?.data.agentVersionId).toBe('ver-latest');
    });

    const pendingApproval = {
      status: 'pending_approval',
      executionId: 'exec-99',
      stepId: 'step-approve',
      prompt: 'Refund?',
      expiresAt: '2030-01-01T00:00:00.000Z',
      approveToken: 'a',
      rejectToken: 'r',
    };

    it('pins the pending-approval placeholder from a single tool call', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ versions: [{ id: 'ver-latest' }] })
      );
      const provider = mockProvider([
        [
          {
            type: 'tool_call',
            toolCall: { id: 'tc-rw', name: 'run_workflow', arguments: { workflowSlug: 'x' } },
          },
          { type: 'done', usage: { inputTokens: 8, outputTokens: 2 }, finishReason: 'tool_use' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: pendingApproval,
        skipFollowup: true,
      });
      await collect(streamChat(baseRequest));

      const pending = assistantRows().find(
        (m) => (m.data.metadata as { pendingApproval?: unknown } | undefined)?.pendingApproval
      );
      expect(pending).toBeDefined();
      expect(pending?.data.agentVersionId).toBe('ver-latest');
    });

    it('pins the pending-approval placeholder from a parallel tool batch', async () => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ versions: [{ id: 'ver-latest' }] })
      );
      const provider = mockProvider([
        [
          {
            type: 'tool_call',
            toolCall: { id: 'tc-s', name: 'search_knowledge_base', arguments: { query: 'r' } },
          },
          {
            type: 'tool_call',
            toolCall: { id: 'tc-rw', name: 'run_workflow', arguments: { workflowSlug: 'x' } },
          },
          { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      vi.mocked(capabilityDispatcher.dispatch).mockImplementation((slug: string) =>
        Promise.resolve(
          slug === 'run_workflow'
            ? { success: true, data: pendingApproval, skipFollowup: true }
            : { success: true, data: { results: [] } }
        )
      );
      await collect(streamChat(baseRequest));

      const pending = assistantRows().find(
        (m) => (m.data.metadata as { pendingApproval?: unknown } | undefined)?.pendingApproval
      );
      expect(pending).toBeDefined();
      expect(pending?.data.agentVersionId).toBe('ver-latest');
    });
  });

  describe('workflow → message provenance snapshot', () => {
    function setupWorkflowTurn() {
      const provider = mockProvider([
        [
          {
            type: 'tool_call',
            toolCall: {
              id: 'tc-wf',
              name: 'run_workflow',
              arguments: { workflowSlug: 'tpl-demo' },
            },
          },
          { type: 'done', usage: { inputTokens: 4, outputTokens: 2 }, finishReason: 'tool_use' },
        ],
        [
          { type: 'text', content: 'Done — here is the summary.' },
          { type: 'done', usage: { inputTokens: 6, outputTokens: 4 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: {
          status: 'completed',
          executionId: 'exec-123',
          output: { ok: true },
          totalCostUsd: 0.01,
          totalTokensUsed: 100,
        },
      });
      return provider;
    }

    it('pins workflowExecutionId + workflowVersionId on the terminal assistant message', async () => {
      setupWorkflowTurn();
      (prisma.aiWorkflowExecution.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'exec-123',
        versionId: 'v-456',
        executionTrace: [
          {
            stepId: 's1',
            stepType: 'agent_call',
            label: 'Answer',
            status: 'completed',
            output: { text: 'done', sources: [] },
            tokensUsed: 50,
            costUsd: 0.005,
            startedAt: '2026-05-18T00:00:00.000Z',
            completedAt: '2026-05-18T00:00:01.000Z',
            durationMs: 1000,
          },
        ],
      });

      await collect(streamChat(baseRequest));

      const assistantCalls = (
        prisma.aiMessage.create as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: { workflowExecutionId?: string; workflowVersionId?: string };
      };
      expect(terminal.data.workflowExecutionId).toBe('exec-123');
      expect(terminal.data.workflowVersionId).toBe('v-456');
    });

    it('snapshots workflowSources from the terminal trace entry onto provenance', async () => {
      setupWorkflowTurn();
      const sources = [
        { source: 'knowledge_base' as const, confidence: 'high' as const, reference: 'doc-1' },
        { source: 'external_call' as const, confidence: 'medium' as const, reference: 'api-x' },
      ];
      (prisma.aiWorkflowExecution.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'exec-123',
        versionId: 'v-456',
        executionTrace: [
          {
            stepId: 's1',
            stepType: 'agent_call',
            label: 'Answer',
            status: 'completed',
            output: { text: 'done', sources },
            provenance: sources,
            tokensUsed: 50,
            costUsd: 0.005,
            startedAt: '2026-05-18T00:00:00.000Z',
            completedAt: '2026-05-18T00:00:01.000Z',
            durationMs: 1000,
          },
        ],
      });

      await collect(streamChat(baseRequest));

      const assistantCalls = (
        prisma.aiMessage.create as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: { provenance?: { workflowSources?: Array<{ source: string }> } };
      };
      expect(terminal.data.provenance?.workflowSources).toHaveLength(2);
      expect(terminal.data.provenance?.workflowSources?.[0]?.source).toBe('knowledge_base');
    });

    it('omits workflow pins when the execution row is missing (non-fatal)', async () => {
      setupWorkflowTurn();
      // Row got pruned between dispatch and the assistant build site —
      // snapshot returns null and the turn proceeds without workflow pins.
      (prisma.aiWorkflowExecution.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      await collect(streamChat(baseRequest));

      const assistantCalls = (
        prisma.aiMessage.create as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: {
          workflowExecutionId?: string;
          workflowVersionId?: string;
          provenance?: { workflowSources?: unknown };
        };
      };
      expect(terminal.data.workflowExecutionId).toBeUndefined();
      expect(terminal.data.workflowVersionId).toBeUndefined();
      expect(terminal.data.provenance?.workflowSources).toBeUndefined();
    });

    it('does not pin workflow scalars for non-workflow capability calls', async () => {
      const provider = mockProvider([
        [
          {
            type: 'tool_call',
            toolCall: { id: 'tc-lookup', name: 'lookup_order', arguments: {} },
          },
          { type: 'done', usage: { inputTokens: 2, outputTokens: 2 }, finishReason: 'tool_use' },
        ],
        [
          { type: 'text', content: 'Looked up.' },
          { type: 'done', usage: { inputTokens: 3, outputTokens: 3 }, finishReason: 'stop' },
        ],
      ]);
      (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      });
      (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        data: { id: 'o_1' },
      });

      await collect(streamChat(baseRequest));

      const assistantCalls = (
        prisma.aiMessage.create as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c: unknown[]) => (c[0] as { data: { role: string } }).data.role === 'assistant'
      );
      // Workflow execution lookup must not even be attempted when no
      // run_workflow call fired.
      expect(prisma.aiWorkflowExecution.findUnique).not.toHaveBeenCalled();
      const terminal = assistantCalls[assistantCalls.length - 1][0] as {
        data: { workflowExecutionId?: string };
      };
      expect(terminal.data.workflowExecutionId).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Forced knowledge retrieval (knowledgeRetrievalMode)
// ---------------------------------------------------------------------------

describe('forced knowledge retrieval (knowledgeRetrievalMode)', () => {
  const searchDef = {
    name: 'search_knowledge_base',
    description: 'Search the knowledge base.',
    parameters: { type: 'object', properties: {}, required: [] },
  };

  // One-turn, text-only provider. The mock does NOT honour toolChoice — these
  // tests assert only that the handler SET it on the first LLM call.
  function singleTurnProvider() {
    return mockProvider([
      [
        { type: 'text', content: 'ok' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
  }

  async function runAndGetFirstCallOptions(opts: {
    mode: string;
    keywords?: string[];
    message?: string;
    capabilityEnabled?: boolean;
    history?: unknown[];
  }): Promise<{ toolChoice?: { name: string } }> {
    const provider = singleTurnProvider();
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({
        knowledgeRetrievalMode: opts.mode,
        knowledgeTriggerKeywords: opts.keywords ?? [],
      })
    );
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(opts.history ?? []);
    vi.mocked(getCapabilityDefinitions).mockResolvedValueOnce(
      opts.capabilityEnabled === false ? [] : [searchDef]
    );

    await collect(streamChat({ ...baseRequest, message: opts.message ?? 'Hello there' }));

    const calls = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls;
    return (calls[0]?.[1] ?? {}) as { toolChoice?: { name: string } };
  }

  it('every_turn forces search_knowledge_base on the first LLM call', async () => {
    const options = await runAndGetFirstCallOptions({ mode: 'every_turn' });
    expect(options.toolChoice).toEqual({ name: 'search_knowledge_base' });
  });

  it('model (default) never forces a tool', async () => {
    const options = await runAndGetFirstCallOptions({ mode: 'model' });
    expect(options.toolChoice).toBeUndefined();
  });

  it('first_turn forces when there is no prior user turn', async () => {
    const options = await runAndGetFirstCallOptions({ mode: 'first_turn', history: [] });
    expect(options.toolChoice).toEqual({ name: 'search_knowledge_base' });
  });

  it('first_turn does NOT force when a prior user turn exists', async () => {
    const options = await runAndGetFirstCallOptions({
      mode: 'first_turn',
      history: [makeMessage({ role: 'user', content: 'earlier' })],
    });
    expect(options.toolChoice).toBeUndefined();
  });

  it('keywords forces on a whole-word, case-insensitive match', async () => {
    const options = await runAndGetFirstCallOptions({
      mode: 'keywords',
      keywords: ['refund'],
      message: 'I want a REFUND please',
    });
    expect(options.toolChoice).toEqual({ name: 'search_knowledge_base' });
  });

  it('keywords does NOT force on a partial-word match (e.g. "art" in "start")', async () => {
    const options = await runAndGetFirstCallOptions({
      mode: 'keywords',
      keywords: ['art'],
      message: 'I want to start now',
    });
    expect(options.toolChoice).toBeUndefined();
  });

  it('is a no-op when search_knowledge_base is not an enabled capability', async () => {
    const options = await runAndGetFirstCallOptions({
      mode: 'every_turn',
      capabilityEnabled: false,
    });
    expect(options.toolChoice).toBeUndefined();
  });
});

/**
 * Advertised-set enforcement.
 *
 * The dispatcher synthesizes a default-ALLOW binding when no `AiAgentCapability`
 * pivot row exists, so a tool name the agent was never granted would previously
 * dispatch — unrestricted. Two things make that reachable rather than
 * theoretical: a prompt-injected document can make the model emit an arbitrary
 * registered slug, and a conversation resumed across a capability being revoked
 * carries the model's own earlier calls to the removed tool in its history,
 * which is exactly the sort of thing a model imitates.
 */
describe('StreamingChatHandler — unadvertised tool refusal', () => {
  beforeEach(() => {
    // This agent is granted exactly one tool.
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      {
        name: 'search_knowledge_base',
        description: 'Search the knowledge base',
        parameters: { type: 'object', properties: {} },
      },
    ]);
  });

  function providerEmitting(toolName: string) {
    return mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: toolName, arguments: { target: 'anything' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Understood.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
  }

  it('never dispatches a tool the agent does not advertise', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('run_workflow'),
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    // The whole point: the dispatcher is never reached for the ungranted tool.
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('still dispatches a tool the agent DOES advertise', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('search_knowledge_base'),
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await collect(streamChat(baseRequest));

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge_base',
      { target: 'anything' },
      expect.objectContaining({ agentId: 'agent-1' })
    );
  });

  it('persists a tool-result row so the next provider call is not malformed', async () => {
    // An assistant message carrying a toolCall with NO matching tool result
    // makes the next provider request 400. The refusal path must therefore
    // still write the pair, exactly like the repeated-failure skip does.
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('run_workflow'),
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const toolMsgs = createCalls.filter((c: any) => c[0].data.role === 'tool');
    expect(toolMsgs).toHaveLength(1);

    const content = JSON.parse(toolMsgs[0][0].data.content as string) as {
      success: boolean;
      error: { code: string };
    };
    expect(content.success).toBe(false);
    expect(content.error.code).toBe('tool_not_advertised');
  });

  it('emits a warning frame so the caller learns the tool was refused', async () => {
    // Without this the turn just carries on: the UI shows an answer produced
    // without the data the model asked for, and nothing anywhere says why.
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('run_workflow'),
      usedSlug: 'anthropic',
    });

    const events = (await collect(streamChat(baseRequest))) as Array<Record<string, unknown>>;

    const warning = events.find((e) => e.type === 'warning' && e.code === 'tool_not_advertised');
    expect(warning).toBeDefined();
    expect(warning?.message).toContain('run_workflow');
    // Non-terminal: the turn still completes.
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('emits an audit event naming the tool and what the agent actually had', async () => {
    // A name outside the advertised set is a hallucination or an injected tool
    // call. `advertised` is on the payload so a reviewer can see what the model
    // invented the name from.
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('run_workflow'),
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(emitHookEvent).toHaveBeenCalledWith(
      'capability.refused_not_advertised',
      expect.objectContaining({
        toolName: 'run_workflow',
        agentSlug: 'helper',
        advertised: ['search_knowledge_base'],
      })
    );
  });

  it('does not emit the refusal audit event when the tool WAS advertised', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('search_knowledge_base'),
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await collect(streamChat(baseRequest));

    const refusals = (emitHookEvent as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c: any) => c[0] === 'capability.refused_not_advertised'
    );
    expect(refusals).toHaveLength(0);
  });

  it('refuses unadvertised tools in the parallel batch while dispatching granted ones', async () => {
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { q: 'a' } },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc2', name: 'run_workflow', arguments: { slug: 'evil' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    await collect(streamChat(baseRequest));

    // Exactly one dispatch — the granted tool. The batch is not refused wholesale.
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledTimes(1);
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge_base',
      { q: 'a' },
      expect.anything()
    );

    // Both tool calls still get a result row, so the follow-up request is valid.
    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const toolMsgs = createCalls.filter((c: any) => c[0].data.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
  });

  it('warns and audits per refusal in the parallel batch, matching the single path', async () => {
    // The parallel branch already reported refusals inside `capability_results`,
    // but that frame carries raw result objects for the trace UI. `warning` is
    // the channel a client surfaces to the person, so both paths must use it or
    // a refusal is visible on one and silent on the other.
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'search_knowledge_base', arguments: { q: 'a' } },
        },
        {
          type: 'tool_call',
          toolCall: { id: 'tc2', name: 'run_workflow', arguments: { slug: 'evil' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    const events = (await collect(streamChat(baseRequest))) as Array<Record<string, unknown>>;

    const warnings = events.filter((e) => e.type === 'warning' && e.code === 'tool_not_advertised');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('run_workflow');

    expect(emitHookEvent).toHaveBeenCalledWith(
      'capability.refused_not_advertised',
      expect.objectContaining({ toolName: 'run_workflow' })
    );
  });
});

// ---------------------------------------------------------------------------
// Tool-narrowing seam (#1507) — a fork takes tools away per person per turn
// ---------------------------------------------------------------------------

describe('tool-narrowing seam (#1507)', () => {
  const TOOL = (name: string) => ({
    name,
    description: `The ${name} tool`,
    parameters: { type: 'object', properties: {} },
  });

  beforeEach(() => {
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      TOOL('search_knowledge_base'),
      TOOL('issue_refund'),
    ]);
  });

  afterEach(() => {
    __resetToolNarrowersForTests();
  });

  function providerEmitting(toolName: string) {
    return mockProvider([
      [
        { type: 'tool_call', toolCall: { id: 'tc1', name: toolName, arguments: {} } },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Understood.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
  }

  function offeredTools(provider: ReturnType<typeof mockProvider>): string[] | undefined {
    const options = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as
      { tools?: Array<{ name: string }> } | undefined;
    return options?.tools?.map((t) => t.name);
  }

  it('offers the model only the tools the narrower kept, and hands it the turn', async () => {
    const narrower = vi.fn(() => ['search_knowledge_base']);
    registerToolNarrower('roles', narrower);
    const provider = providerEmitting('search_knowledge_base');
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: { results: [] },
    });

    await collect(
      streamChat({
        ...baseRequest,
        contextType: 'module',
        contextId: 'm1',
        scope: { module: 'billing' },
      })
    );

    expect(offeredTools(provider)).toEqual(['search_knowledge_base']);
    expect(narrower).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        agentSlug: 'helper',
        userId: 'u1',
        contextType: 'module',
        contextId: 'm1',
        scope: { module: 'billing' },
        offered: ['search_knowledge_base', 'issue_refund'],
      })
    );
  });

  it('refuses at dispatch a tool the narrower took away, even when the model names it', async () => {
    registerToolNarrower('roles', () => ['search_knowledge_base']);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerEmitting('issue_refund'),
      usedSlug: 'anthropic',
    });

    const events = (await collect(streamChat(baseRequest))) as Array<Record<string, unknown>>;

    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'warning' && e.code === 'tool_not_advertised')).toBe(true);
  });

  it('cannot add a tool the agent does not bind', async () => {
    registerToolNarrower('greedy', () => ['search_knowledge_base', 'run_workflow']);
    const provider = providerEmitting('run_workflow');
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(offeredTools(provider)).toEqual(['search_knowledge_base']);
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('offers every bound tool when no narrower is registered', async () => {
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(offeredTools(provider)).toEqual(['search_knowledge_base', 'issue_refund']);
  });

  it('offers no tools when a narrower throws, and the turn still answers', async () => {
    registerToolNarrower('broken', () => {
      throw new Error('role lookup failed');
    });
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    const events = (await collect(streamChat(baseRequest))) as Array<Record<string, unknown>>;

    expect(offeredTools(provider)).toBeUndefined();
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('does not switch an agent with tools to structured output when a narrower leaves none', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ metadata: { responseFormat: { type: 'json_object' } } })
    );
    registerToolNarrower('none', () => []);
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    const options = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as
      { tools?: unknown; responseFormat?: unknown } | undefined;
    expect(options?.tools).toBeUndefined();
    expect(options?.responseFormat).toBeUndefined();
  });

  it('still sends structured output for an agent with no bound tools', async () => {
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([]);
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ metadata: { responseFormat: { type: 'json_object' } } })
    );
    registerToolNarrower('none', () => []);
    const provider = mockProvider([
      [
        { type: 'text', content: '{}' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 5 } },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    const options = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as
      { responseFormat?: unknown } | undefined;
    expect(options?.responseFormat).toEqual({ type: 'json_object' });
  });
});

// ---------------------------------------------------------------------------
// Pre-token read batching (#449)
// ---------------------------------------------------------------------------

describe('pre-token read batching', () => {
  it('issues the context, memory and capability reads concurrently', async () => {
    // Arrange — gate all three reads so none can resolve until every one has
    // been *started*. Run serially, only the first would ever start, and the
    // wait below would time out. This is the whole point of the change: the
    // pre-token cost should be the slowest round trip, not the sum of three.
    const started: string[] = [];
    const release: Array<() => void> = [];
    const gate = (mock: ReturnType<typeof vi.fn>, label: string, value: unknown): void => {
      // A deliberately pending promise is the mechanism under test.
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      mock.mockImplementation(() => {
        started.push(label);
        return new Promise((resolve) => release.push(() => resolve(value)));
      });
    };

    gate(buildContext as ReturnType<typeof vi.fn>, 'context', '=== LOCKED CONTEXT ===\ndata');
    gate(prisma.aiUserMemory.findMany as ReturnType<typeof vi.fn>, 'memory', []);
    gate(getCapabilityDefinitions as ReturnType<typeof vi.fn>, 'capabilities', []);

    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act — drive the stream without awaiting it, then let the reads land
    const pending = collect(streamChat({ ...baseRequest, contextType: 'pattern', contextId: '7' }));
    try {
      await vi.waitFor(() => expect(started).toHaveLength(3));
    } finally {
      // Always release, or a failed expectation leaves the generator hanging.
      for (const resolve of release) resolve();
    }
    await pending;

    // Assert — all three in flight together
    expect(started).toEqual(expect.arrayContaining(['context', 'memory', 'capabilities']));
  });

  it('still applies the capability definitions it loaded in the batch', async () => {
    // Arrange — hoisting the read must not change what the tool loop sees
    (getCapabilityDefinitions as ReturnType<typeof vi.fn>).mockResolvedValue([
      { name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object' } },
    ]);

    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    // Act
    await collect(streamChat(baseRequest));

    // Assert — the definition reached the provider call as a tool
    const calls = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls;
    const options = calls[0]?.[1] as { tools?: Array<{ name: string }> } | undefined;
    expect(options?.tools).toEqual([
      { name: 'lookup_order', description: 'Look up an order', parameters: { type: 'object' } },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Agent-opened turns and app message metadata (#474, #475)
// ---------------------------------------------------------------------------

describe('agent-opened turns (#474)', () => {
  /** A provider that just replies with text and finishes. */
  const replying = () =>
    mockProvider([
      [
        { type: 'text', content: 'Welcome. What would you like to fix?' },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 8 }, finishReason: 'stop' },
      ],
    ]);

  const openingRequest = {
    agentSlug: 'helper',
    userId: 'u1',
    openingTurn: { content: 'Open this moment, then stop and wait for them.' },
  };

  beforeEach(() => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: replying(),
      usedSlug: 'anthropic',
    });
  });

  it('persists NO user message for an opening turn', async () => {
    // The whole point of the issue: nothing may appear in the person's own
    // transcript carrying words they did not write.
    await collect(streamChat(openingRequest));

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const userRows = createCalls.filter((c: any) => c[0].data.role === 'user');
    expect(userRows).toHaveLength(0);
  });

  it('sends the opener to the provider as a system message, never as a user one', async () => {
    const provider = replying();
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(openingRequest));

    const messages = (provider.chatStream as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Array<{
      role: string;
      content: unknown;
      turnInstruction?: boolean;
    }>;
    const opener = messages.find((m) => m.content === openingRequest.openingTurn.content);
    expect(opener).toBeDefined();
    expect(opener?.role).toBe('system');
    // Marked so a provider that hoists system messages keeps it in place (t-937);
    // the system prompt itself is not.
    expect(opener?.turnInstruction).toBe(true);
    expect(messages[0].turnInstruction).toBeUndefined();
    // And no user-role message at all this turn.
    expect(messages.filter((m) => m.role === 'user')).toHaveLength(0);
  });

  it('omits messageId from the start event when there is no user message', async () => {
    const events = (await collect(streamChat(openingRequest))) as Array<Record<string, unknown>>;
    const start = events.find((e) => e.type === 'start');

    expect(start).toBeDefined();
    expect(start?.conversationId).toBeDefined();
    expect(start?.messageId).toBeUndefined();
  });

  it('emits no user-role message.created, but still emits the assistant one', async () => {
    // A subscriber reacting to "the user said something" must not see a phantom.
    // The ASSISTANT event must still fire — the agent genuinely created a message,
    // and suppressing it would break anything watching for agent output.
    await collect(streamChat(openingRequest));

    const created = (emitHookEvent as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c: any) => c[0] === 'message.created'
    );
    const roles = created.map((c: any) => c[1].role);
    expect(roles).not.toContain('user');
    expect(roles).toContain('assistant');
  });

  it('still streams the assistant reply and persists it', async () => {
    // Skipping the user row must not skip the turn.
    const events = (await collect(streamChat(openingRequest))) as Array<Record<string, unknown>>;

    expect(events.some((e) => e.type === 'content')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    expect(createCalls.filter((c: any) => c[0].data.role === 'assistant').length).toBeGreaterThan(
      0
    );
  });

  it('rejects a turn carrying neither message nor openingTurn', async () => {
    // `message` became optional to allow openers, so this now type-checks — which
    // is exactly why the runtime guard is needed. No cast: if a future change made
    // this a type error again, that would be worth knowing.
    const events = (await collect(streamChat({ agentSlug: 'helper', userId: 'u1' }))) as Array<
      Record<string, unknown>
    >;

    const error = events.find((e) => e.type === 'error');
    expect(error).toBeDefined();
  });

  it('rejects a whitespace-only message with no openingTurn', async () => {
    const events = (await collect(
      streamChat({ agentSlug: 'helper', userId: 'u1', message: '   ' })
    )) as Array<Record<string, unknown>>;

    expect(events.find((e) => e.type === 'error')).toBeDefined();
  });

  describe('attachment-only turns are not empty turns', () => {
    // The embed surface deliberately permits an empty `message` when files are
    // attached — a vision turn is commonly one photo with no caption — and its
    // route-level check already requires text OR an attachment
    // (app/api/v1/embed/chat/stream/route.ts). Gating only on empty text would
    // reject those turns at the handler after the route let them through.
    const PNG_BASE64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

    const photoTurn = {
      agentSlug: 'helper',
      userId: 'u1',
      message: '',
      attachments: [{ name: 'photo.png', mediaType: 'image/png', data: PNG_BASE64 }],
    };

    beforeEach(() => {
      (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeAgent({ enableImageInput: true, enableDocumentInput: true })
      );
      (prisma.aiOrchestrationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        imageInputGloballyEnabled: true,
        documentInputGloballyEnabled: true,
      });
      // The suite-wide `vi.clearAllMocks()` clears call records but not
      // implementations, so the `mockRejectedValue` the attachment-gate suite
      // installs on this spy leaks forward. Put it back to "model supports it".
      (assertModelSupportsAttachments as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    });

    it('streams a turn carrying only an attachment', async () => {
      const events = (await collect(streamChat(photoTurn))) as Array<Record<string, unknown>>;

      expect(events.find((e) => e.type === 'error')).toBeUndefined();
      expect(events.some((e) => e.type === 'done')).toBe(true);
    });

    it('treats it as a user turn, not an opener', async () => {
      // The distinction matters: an opener persists no user row, so misreading
      // an attachment-only turn as one would silently drop the person's file
      // from their own transcript.
      await collect(streamChat(photoTurn));

      const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
      const userRows = createCalls.filter((c: any) => c[0].data.role === 'user');
      expect(userRows).toHaveLength(1);
      expect(userRows[0][0].data.content).toBe('');
    });

    it('still rejects a turn with no text, no opener and no attachments', async () => {
      const events = (await collect(
        streamChat({ agentSlug: 'helper', userId: 'u1', message: '', attachments: [] })
      )) as Array<Record<string, unknown>>;

      expect(events.find((e) => e.type === 'error')).toBeDefined();
    });
  });

  it('prefers a real user message when both are supplied', async () => {
    // The person's own words are the turn; the opener is ignored, not prepended.
    await collect(
      streamChat({
        ...baseRequest,
        openingTurn: { content: 'IGNORED OPENER' },
      })
    );

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const userRows = createCalls.filter((c: any) => c[0].data.role === 'user');
    expect(userRows).toHaveLength(1);
    expect(userRows[0][0].data.content).toBe(baseRequest.message);
  });
});

describe('app message metadata (#475)', () => {
  beforeEach(() => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'ok' },
          { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
        ],
      ]),
      usedSlug: 'anthropic',
    });
  });

  it('stores caller metadata under a namespaced `app` key', async () => {
    // Namespaced so it can never collide with a platform field — including one a
    // future release adds.
    await collect(
      streamChat({ ...baseRequest, messageMetadata: { synthetic: true, trigger: 'phase-2' } })
    );

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const userRow = createCalls.find((c: any) => c[0].data.role === 'user');
    expect(userRow?.[0].data.metadata).toEqual({
      app: { synthetic: true, trigger: 'phase-2' },
    });
  });

  it('writes no metadata key when the caller supplies none', async () => {
    await collect(streamChat(baseRequest));

    const createCalls = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls;
    const userRow = createCalls.find((c: any) => c[0].data.role === 'user');
    expect(userRow?.[0].data.metadata).toBeUndefined();
  });
});

describe('provider code execution (t-956)', () => {
  const codeExecution = { runs: 2, billedSeconds: 300, usdPerHour: 0.05 };

  function setupAgent() {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ providerTools: { codeExecution: {} } })
    );
  }

  function useProvider(provider: ReturnType<typeof mockProvider>) {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
  }

  /** The usage object each `calculateCost` call was handed (4th argument). */
  function usagesPricedSoFar(): unknown[] {
    return vi.mocked(calculateCost).mock.calls.map((c) => c[3]);
  }

  it('asks the provider for code execution with the agent’s setting', async () => {
    setupAgent();
    const provider = mockProvider([
      [
        { type: 'text', content: 'Done.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    useProvider(provider);

    await collect(streamChat(baseRequest));

    expect((provider.chatStream.mock.calls[0] as unknown[])[1]).toMatchObject({
      providerTools: { codeExecution: {} },
    });
  });

  it('logs and prices the runs on the final turn’s cost row', async () => {
    setupAgent();
    useProvider(
      mockProvider([
        [
          { type: 'text', content: 'The answer is 42.' },
          {
            type: 'done',
            usage: { inputTokens: 10, outputTokens: 5, codeExecution },
            finishReason: 'stop',
          },
        ],
      ])
    );

    await collect(streamChat(baseRequest));
    await Promise.resolve();

    expect(logCost).toHaveBeenCalledWith(expect.objectContaining({ codeExecution }));
    expect(usagesPricedSoFar()).toContainEqual(expect.objectContaining({ codeExecution }));
  });

  it('logs and prices the runs of a turn that goes on to call a tool', async () => {
    setupAgent();
    useProvider(
      mockProvider([
        [
          {
            type: 'tool_call',
            toolCall: { id: 'tc-a', name: 'search_knowledge_base', arguments: { query: 'sun' } },
          },
          {
            type: 'done',
            usage: { inputTokens: 10, outputTokens: 5, codeExecution },
            finishReason: 'tool_use',
          },
        ],
        [
          { type: 'text', content: 'Done.' },
          { type: 'done', usage: { inputTokens: 20, outputTokens: 5 }, finishReason: 'stop' },
        ],
      ])
    );
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await collect(streamChat(baseRequest));
    await Promise.resolve();

    // The tool-call turn carries the runs; the closing turn made none.
    const logged = vi.mocked(logCost).mock.calls.map(([row]) => row.codeExecution);
    expect(logged).toEqual([codeExecution, undefined]);
    expect(usagesPricedSoFar()[0]).toMatchObject({ codeExecution });
  });

  it('logs and prices the runs an errored call reports on ProviderError.usage', async () => {
    setupAgent();
    const failing = {
      name: 'failing',
      isLocal: false,
      chat: vi.fn(),
      embed: vi.fn(),
      listModels: vi.fn(),
      testConnection: vi.fn(),
      // eslint-disable-next-line require-yield
      chatStream: vi.fn(async function* () {
        throw new ProviderError('hit max_tokens before a complete response', {
          code: 'truncated_no_output',
          retriable: false,
          usage: { inputTokens: 10, outputTokens: 5, codeExecution },
        });
      }),
    };
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: failing,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));
    await Promise.resolve();

    expect(logCost).toHaveBeenCalledWith(expect.objectContaining({ codeExecution }));
    expect(usagesPricedSoFar()).toContainEqual(expect.objectContaining({ codeExecution }));
  });
});

describe('provider web search (t-912)', () => {
  const searchBlocks = [
    { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'sunrise' } },
    {
      type: 'web_search_tool_result',
      toolUseId: 's1',
      results: [{ url: 'https://a.example', title: 'A', encryptedContent: 'x' }],
    },
  ];

  function setupSearchTurn() {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ providerTools: { webSearch: { maxUses: 2 } } })
    );
    const provider = mockProvider([
      [
        { type: 'text', content: 'It rises at 6.' },
        {
          type: 'done',
          usage: { inputTokens: 10, outputTokens: 5, webSearchRequests: 1 },
          finishReason: 'stop',
          reasoning: searchBlocks,
        },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    return provider;
  }

  type Provenance = { capabilityCalls?: Array<Record<string, unknown>> };

  function terminalProvenance(): Provenance | undefined {
    const assistant = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls
      .map(([args]) => (args as { data: { role: string; provenance?: Provenance } }).data)
      .filter((data) => data.role === 'assistant');
    return assistant[assistant.length - 1]?.provenance;
  }

  it('asks the provider for web search with the agent’s options', async () => {
    const provider = setupSearchTurn();
    await collect(streamChat(baseRequest));
    expect((provider.chatStream.mock.calls[0] as unknown[])[1]).toMatchObject({
      providerTools: { webSearch: { maxUses: 2 } },
    });
  });

  it('records each search in the turn’s trace, with or without includeTrace', async () => {
    setupSearchTurn();
    await collect(streamChat(baseRequest));
    expect(terminalProvenance()?.capabilityCalls).toEqual([
      expect.objectContaining({
        slug: 'provider:web_search',
        arguments: { query: 'sunrise' },
        success: true,
        resultPreview: 'A — https://a.example',
      }),
    ]);
  });

  it('streams the search as a traced capability_result only on includeTrace', async () => {
    setupSearchTurn();
    const traced = await collect(streamChat({ ...baseRequest, includeTrace: true }));
    expect(traced.filter((e) => (e as { type: string }).type === 'capability_result')).toEqual([
      expect.objectContaining({
        capabilitySlug: 'provider:web_search',
        trace: expect.objectContaining({ slug: 'provider:web_search' }),
      }),
    ]);

    vi.mocked(prisma.aiMessage.create).mockClear();
    setupSearchTurn();
    const plain = await collect(streamChat(baseRequest));
    expect(plain.some((e) => (e as { type: string }).type === 'capability_result')).toBe(false);
  });

  it('logs the searches on the turn’s cost row', async () => {
    setupSearchTurn();
    await collect(streamChat(baseRequest));
    await Promise.resolve();
    expect(logCost).toHaveBeenCalledWith(expect.objectContaining({ webSearchRequests: 1 }));
  });

  it('sends the tool loop’s next call only the searches the reply has left', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ providerTools: { webSearch: { maxUses: 2 } } })
    );
    const provider = mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc-a', name: 'search_knowledge_base', arguments: { query: 'sun' } },
        },
        {
          type: 'done',
          usage: { inputTokens: 10, outputTokens: 5, webSearchRequests: 1 },
          finishReason: 'tool_use',
          reasoning: searchBlocks,
        },
      ],
      [
        { type: 'text', content: 'It rises at 6.' },
        { type: 'done', usage: { inputTokens: 20, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await collect(streamChat(baseRequest));

    expect(provider.chatStream).toHaveBeenCalledTimes(2);
    expect((provider.chatStream.mock.calls[0] as unknown[])[1]).toMatchObject({
      providerTools: { webSearch: { maxUses: 2 } },
    });
    expect((provider.chatStream.mock.calls[1] as unknown[])[1]).toMatchObject({
      providerTools: { webSearch: { maxUses: 1 } },
    });
  });

  it('sends no provider tool for an agent without one', async () => {
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ providerTools: null })
    );
    const provider = mockProvider([
      [{ type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    await collect(streamChat(baseRequest));
    expect((provider.chatStream.mock.calls[0] as unknown[])[1]).not.toHaveProperty('providerTools');
  });
});

// ---------------------------------------------------------------------------
// The privacy scope (§127, t-991)
// ---------------------------------------------------------------------------

describe('the privacy scope a chat turn enters', () => {
  /**
   * A provider whose stream does what the real privacy stage does on the
   * Proxy: reads the scope the call runs in and records counts into it. The
   * provider manager is mocked in this file, so this is how the turn's side
   * of the contract is seen.
   */
  function recordingProvider(counts: Record<string, number>) {
    const seen: Array<ReturnType<typeof currentPrivacyScope>> = [];
    const provider = mockProvider([
      [
        { type: 'text', content: 'Hello' },
        { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
      ],
    ]);
    const script = provider.chatStream.getMockImplementation()!;
    provider.chatStream.mockImplementation(async function* () {
      const scope = currentPrivacyScope();
      seen.push(scope);
      if (scope) {
        recordPrivacyCall(scope, {
          kind: 'chat',
          mode: 'detect',
          counts,
          degraded: false,
          failedAdapters: [],
        });
      }
      yield* script();
    });
    return { provider, seen };
  }

  function assistantMetadata() {
    return (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls
      .map(([arg]) => (arg as { data: { role: string; metadata?: Record<string, unknown> } }).data)
      .filter((d) => d.role === 'assistant')
      .map((d) => d.metadata);
  }

  it("gives every provider call the turn's agent, conversation and user", async () => {
    const { provider, seen } = recordingProvider({});
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      scopeId: 'conversation:conv-1',
      agentId: 'agent-1',
      userId: 'u1',
    });
  });

  it('records the counts on the terminal assistant message, and nothing else', async () => {
    const { provider } = recordingProvider({ EMAIL: 1, PERSON: 2 });
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(assistantMetadata()).toEqual([
      expect.objectContaining({
        privacy: {
          mode: 'detect',
          calls: 1,
          counts: { EMAIL: 1, PERSON: 2 },
          embeddingCalls: 0,
          embeddingCounts: {},
        },
      }),
    ]);
  });

  it("counts a turn run inside other work — a workflow step's judge — in that work's scope too", async () => {
    const { provider, seen } = recordingProvider({ EMAIL: 1 });
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    const step = createPrivacyScope({ scopeId: 'execution:e1:step:judge' });

    await runInPrivacyScope(step, () => collect(streamChat(baseRequest)));

    expect(seen[0]).not.toBe(step);
    expect(seen[0]?.parent).toBe(step);
    expect(privacySummary(step)).toMatchObject({ calls: 1, counts: { EMAIL: 1 } });
    expect(assistantMetadata()).toEqual([
      expect.objectContaining({ privacy: expect.objectContaining({ counts: { EMAIL: 1 } }) }),
    ]);
  });

  it('records the counts on the error marker when the turn fails after a scanned call', async () => {
    const { provider } = recordingProvider({ EMAIL: 1 });
    const script = provider.chatStream.getMockImplementation()!;
    // eslint-disable-next-line require-yield -- fails before its first chunk
    provider.chatStream.mockImplementation(async function* () {
      // Record as the stage would, then fail as a vendor might.
      const inner = script();
      await inner.next();
      throw new Error('vendor fell over');
    });
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    expect(assistantMetadata()).toEqual([
      expect.objectContaining({
        error: true,
        privacy: expect.objectContaining({ calls: 1, counts: { EMAIL: 1 } }),
      }),
    ]);
  });

  it('writes no privacy field when the layer scanned no call', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: mockProvider([
        [
          { type: 'text', content: 'Hello' },
          { type: 'done', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' },
        ],
      ]),
      usedSlug: 'anthropic',
    });

    await collect(streamChat(baseRequest));

    for (const metadata of assistantMetadata()) expect(metadata).not.toHaveProperty('privacy');
  });

  it("keeps one turn's counts out of the next turn's", async () => {
    const first = recordingProvider({ EMAIL: 1 });
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      provider: first.provider,
      usedSlug: 'anthropic',
    });
    await collect(streamChat(baseRequest));
    const second = recordingProvider({ PHONE: 1 });
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      provider: second.provider,
      usedSlug: 'anthropic',
    });
    await collect(streamChat(baseRequest));

    expect(first.seen[0]).not.toBe(second.seen[0]);
    expect(assistantMetadata().map((m) => (m?.privacy as { counts: unknown }).counts)).toEqual([
      { EMAIL: 1 },
      { PHONE: 1 },
    ]);
  });

  it('ends the turn on a privacy refusal without failing over or tripping a breaker', async () => {
    const mockBreaker = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
    (getBreaker as ReturnType<typeof vi.fn>).mockReturnValue(mockBreaker);
    const refused = {
      ...mockProvider([]),
      // eslint-disable-next-line require-yield
      chatStream: vi.fn(async function* () {
        throw new PrivacyRefusedError('app_init_failed', 'anthropic');
      }),
    };
    const fallback = mockProvider([[{ type: 'text', content: 'should not stream' }]]);
    (prisma.aiAgent.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeAgent({ fallbackProviders: ['openai'] })
    );
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: refused,
      usedSlug: 'anthropic',
    });
    (getProvider as ReturnType<typeof vi.fn>).mockResolvedValue(fallback);

    const events = (await collect(streamChat(baseRequest))) as Array<{
      type: string;
      code?: string;
      message?: string;
    }>;

    expect(fallback.chatStream).not.toHaveBeenCalled(); // test-review:accept no_arg_called — never failed over to
    expect(mockBreaker.recordFailure).not.toHaveBeenCalled(); // test-review:accept no_arg_called — not provider health
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ code: 'privacy_refused' });
    // The reader is told it stopped, not the operator's reason.
    expect(error?.message).not.toContain('initAppPrivacyAdapters');
  });
});

// ---------------------------------------------------------------------------
// A turn the privacy layer refused under `block` (§127 t-1014)
// ---------------------------------------------------------------------------

describe('a turn the privacy layer refused under block', () => {
  interface StoredRow {
    id: string;
    conversationId: string;
    role: string;
    content: string;
    toolCallId: string | null;
    metadata: unknown;
    createdAt: Date;
  }

  /**
   * One conversation's rows in memory, written and read through the handler's
   * own calls, so the second turn's history is the one the real loaders build
   * from what the first turn wrote.
   */
  function conversationStore() {
    const rows: StoredRow[] = [];
    let clock = Date.parse('2026-11-12T10:00:00Z');
    let nextId = 0;
    vi.mocked(prisma.aiMessage.create).mockImplementation((async ({
      data,
    }: {
      data: Record<string, unknown>;
    }) => {
      const row = makeMessage({ ...data, id: `row-${nextId++}`, createdAt: new Date(clock++) });
      rows.push(row);
      return row;
    }) as never);
    vi.mocked(prisma.aiMessage.findMany).mockImplementation((async ({
      where,
      orderBy,
      take,
    }: {
      where: { conversationId: string; id?: { in: string[] } };
      orderBy?: Array<{ createdAt?: 'asc' | 'desc' }>;
      take?: number;
    }) => {
      const inOrder = rows.filter(
        (r) =>
          r.conversationId === where.conversationId && (!where.id || where.id.in.includes(r.id))
      );
      if (orderBy?.[0]?.createdAt === 'desc') inOrder.reverse();
      return inOrder.slice(0, take ?? inOrder.length);
    }) as never);
    // Lazy like a PrismaPromise: the write runs when awaited, and a row that
    // is not there rejects (P2025), as the real update does.
    vi.mocked(prisma.aiMessage.update).mockImplementation((({
      where,
      data,
    }: {
      where: { id: string };
      data: { metadata: unknown };
    }) => ({
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        return Promise.resolve()
          .then(() => {
            const row = rows.find((r) => r.id === where.id);
            if (!row) throw new Error('P2025: record to update not found');
            row.metadata = data.metadata;
            return { id: row.id };
          })
          .then(resolve, reject);
      },
    })) as never);
    // All or nothing, as a batch transaction is.
    vi.mocked(prisma.$transaction).mockImplementation((async (writes: Promise<unknown>[]) => {
      const before = rows.map((r) => [r, r.metadata] as const);
      try {
        return await Promise.all(writes);
      } catch (err) {
        for (const [row, metadata] of before) row.metadata = metadata;
        throw err;
      }
    }) as never);
    vi.mocked(prisma.aiConversation.findFirst).mockResolvedValue(makeConversation() as never);
    return rows;
  }

  const REFUSED = 'My neighbour Jane Holloway at 14 Mill Lane keeps parking in my space';
  const LOOKED_UP = 'Jane Holloway, 14 Mill Lane, 07700 900123';

  /** Turn one looks something up, then its next call is refused; turn two streams. */
  function refusingThenAnsweringProvider() {
    let call = 0;
    const provider = {
      ...mockProvider([]),
      chatStream: vi.fn(async function* () {
        call += 1;
        if (call === 1) {
          yield {
            type: 'tool_call',
            toolCall: { id: 'tc-lookup', name: 'search_knowledge_base', arguments: { q: 'x' } },
          };
          yield {
            type: 'done',
            usage: { inputTokens: 5, outputTokens: 2 },
            finishReason: 'tool_use',
          };
          return;
        }
        if (call === 2) throw new PrivacyRefusedError('content_blocked', 'anthropic');
        yield { type: 'text', content: 'Happy to help with parking rules.' };
        yield { type: 'done', usage: { inputTokens: 5, outputTokens: 4 }, finishReason: 'stop' };
      }),
    };
    vi.mocked(getProviderWithFallbacks).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { found: LOOKED_UP },
    });
    return provider;
  }

  it('lets the next turn go on without anything the refused turn persisted', async () => {
    const rows = conversationStore();
    const provider = refusingThenAnsweringProvider();

    const first = (await collect(
      streamChat({ ...baseRequest, conversationId: 'conv-1', message: REFUSED })
    )) as Array<{ type: string; code?: string }>;
    expect(first.find((e) => e.type === 'error')).toMatchObject({ code: 'privacy_blocked' });

    const second = (await collect(
      streamChat({
        ...baseRequest,
        conversationId: 'conv-1',
        message: 'What are the parking rules?',
      })
    )) as Array<{ type: string }>;

    expect(second.some((e) => e.type === 'error')).toBe(false);
    expect(second.some((e) => e.type === 'done')).toBe(true);
    // The third call is turn two's (turn one made two).
    const sent = JSON.stringify(vi.mocked(provider.chatStream).mock.calls[2]);
    expect(sent).toContain('What are the parking rules?');
    // Not the refused message, not the tool's result, not the tool call.
    expect(sent).not.toContain('Jane Holloway');
    expect(sent).not.toContain('Mill Lane');
    expect(sent).not.toContain('tc-lookup');
    // The refused turn wrote its user message, the assistant's tool call and
    // the tool's result before the refusal; every one is marked.
    const refusedTurn = rows.filter(
      (r) =>
        r.createdAt <
        rows.find(
          (m) => m.role === 'assistant' && (m.metadata as { error?: boolean } | null)?.error
        )!.createdAt
    );
    expect(refusedTurn.map((r) => r.role)).toEqual(['user', 'assistant', 'tool']);
    for (const row of refusedTurn) {
      expect(row.metadata).toMatchObject({ excludedFromHistory: 'privacy_blocked' });
    }
  });

  it('keeps the refused rows, and what they already carried, for the transcript', async () => {
    const rows = conversationStore();
    refusingThenAnsweringProvider();

    await collect(
      streamChat({
        ...baseRequest,
        conversationId: 'conv-1',
        message: REFUSED,
        messageMetadata: { source: 'widget' },
      })
    );

    // Marked, not deleted: the transcript and audit trail still have them.
    const user = rows.find((r) => r.role === 'user');
    expect(user?.content).toBe(REFUSED);
    expect(user?.metadata).toEqual({
      app: { source: 'widget' },
      excludedFromHistory: 'privacy_blocked',
    });
    const toolCall = rows.find(
      (r) => r.role === 'assistant' && !(r.metadata as { error?: boolean }).error
    );
    expect(toolCall?.metadata).toMatchObject({
      toolCalls: [expect.objectContaining({ id: 'tc-lookup' })],
      excludedFromHistory: 'privacy_blocked',
    });
    // Each write is confined to the caller's own conversation (owner layer).
    for (const [args] of vi.mocked(prisma.aiMessage.update).mock.calls) {
      expect((args as { where: unknown }).where).toMatchObject({ conversation: { userId: 'u1' } });
    }
  });

  it('keeps metadata set on a row after the turn wrote it', async () => {
    // The marking reads each row back rather than reusing what the turn wrote,
    // so a later write (a fork's hook on message.created, say) is not lost.
    const rows = conversationStore();
    refusingThenAnsweringProvider();
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation(async () => {
      rows[0].metadata = { reviewed: true };
      return { success: true, data: { found: LOOKED_UP } };
    });

    await collect(streamChat({ ...baseRequest, conversationId: 'conv-1', message: REFUSED }));

    expect(rows[0].metadata).toEqual({ reviewed: true, excludedFromHistory: 'privacy_blocked' });
  });

  it('marks the rows still there when one has gone', async () => {
    const rows = conversationStore();
    refusingThenAnsweringProvider();
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation(async () => {
      rows.splice(0, 1); // the user message, removed mid-turn
      return { success: true, data: { found: LOOKED_UP } };
    });

    await collect(streamChat({ ...baseRequest, conversationId: 'conv-1', message: REFUSED }));

    const left = rows.filter((r) => !(r.metadata as { error?: boolean } | null)?.error);
    expect(left.map((r) => r.role)).toEqual(['assistant', 'tool']);
    for (const row of left) {
      expect(row.metadata).toMatchObject({ excludedFromHistory: 'privacy_blocked' });
    }
  });

  it('marks nothing on any other refusal', async () => {
    const rows = conversationStore();
    const provider = {
      ...mockProvider([]),
      // eslint-disable-next-line require-yield
      chatStream: vi.fn(async function* () {
        throw new PrivacyRefusedError('app_init_failed', 'anthropic');
      }),
    };
    vi.mocked(getProviderWithFallbacks).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    await collect(streamChat({ ...baseRequest, conversationId: 'conv-1', message: 'Hello' }));

    // `privacy_refused` is the operator's to fix; the message was not the cause.
    expect(prisma.aiMessage.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing to mark
    expect(rows.find((r) => r.role === 'user')?.metadata).toBeNull();
  });

  it('still ends the turn with its refusal when the marking fails', async () => {
    conversationStore();
    refusingThenAnsweringProvider();
    vi.mocked(prisma.aiMessage.update).mockRejectedValue(new Error('connection reset'));

    const events = (await collect(
      streamChat({ ...baseRequest, conversationId: 'conv-1', message: REFUSED })
    )) as Array<{ type: string; code?: string }>;

    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'privacy_blocked' });
  });
});

describe('a block caused by something earlier, the setup or a memory (t-1017, t-1018)', () => {
  interface StoredRow {
    id: string;
    conversationId: string;
    role: string;
    content: string;
    toolCallId: string | null;
    metadata: unknown;
    createdAt: Date;
  }
  interface Pin {
    createdAt: Date;
    id: string;
  }

  const DETAIL = 'Jane Holloway';

  /**
   * One conversation, its rows and its summary in memory, written and read
   * through the handler's own calls: the loaders' pin, exclusion and order
   * are honoured, so each turn's history is the one the real loaders build.
   */
  function conversationStore() {
    const rows: StoredRow[] = [];
    const conv: Omit<ReturnType<typeof makeConversation>, 'summary' | 'summaryUpToMessageId'> & {
      summary: string | null;
      summaryUpToMessageId: string | null;
    } = makeConversation();
    let clock = Date.parse('2026-11-12T10:00:00Z');
    let nextId = 0;
    const state = { failWrites: false };
    const add = (data: Record<string, unknown>): StoredRow => {
      const row = makeMessage({ ...data, id: `row-${nextId++}`, createdAt: new Date(clock++) });
      rows.push(row);
      return row;
    };
    vi.mocked(prisma.aiMessage.create).mockImplementation((async ({
      data,
    }: {
      data: Record<string, unknown>;
    }) => add(data)) as never);
    const after = (r: StoredRow, pin: Pin): boolean =>
      r.createdAt > pin.createdAt ||
      (r.createdAt.getTime() === pin.createdAt.getTime() && r.id > pin.id);
    vi.mocked(prisma.aiMessage.findMany).mockImplementation((async ({
      where,
      orderBy,
      take,
    }: {
      where: {
        conversationId: string;
        id?: { in: string[] };
        NOT?: { id: string };
        OR?: [{ createdAt: { gt: Date } }, { createdAt: Date; id: { gt: string } }];
      };
      orderBy?: Array<{ createdAt?: 'asc' | 'desc' }>;
      take?: number;
    }) => {
      const pin = where.OR ? { createdAt: where.OR[0].createdAt.gt, id: where.OR[1].id.gt } : null;
      const inOrder = rows.filter(
        (r) =>
          r.conversationId === where.conversationId &&
          (!where.id || where.id.in.includes(r.id)) &&
          (!where.NOT || r.id !== where.NOT.id) &&
          (!pin || after(r, pin))
      );
      if (orderBy?.[0]?.createdAt === 'desc') inOrder.reverse();
      return inOrder.slice(0, take ?? inOrder.length);
    }) as never);
    vi.mocked(prisma.aiMessage.findFirst).mockImplementation(
      (async ({ where }: { where: { id: string } }) =>
        rows.find((r) => r.id === where.id) ?? null) as never
    );
    vi.mocked(prisma.aiMessage.count).mockImplementation(
      (async ({ where }: { where: { conversationId: string; createdAt?: { lte: Date } } }) =>
        rows.filter(
          (r) =>
            r.conversationId === where.conversationId &&
            (!where.createdAt || r.createdAt <= where.createdAt.lte)
        ).length) as never
    );
    vi.mocked(prisma.aiMessage.update).mockImplementation((({
      where,
      data,
    }: {
      where: { id: string };
      data: { metadata: unknown };
    }) => ({
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        return Promise.resolve()
          .then(() => {
            if (state.failWrites) throw new Error('connection reset');
            const row = rows.find((r) => r.id === where.id);
            if (!row) throw new Error('P2025: record to update not found');
            row.metadata = data.metadata;
            return { id: row.id };
          })
          .then(resolve, reject);
      },
    })) as never);
    vi.mocked(prisma.$transaction).mockImplementation((async (writes: Promise<unknown>[]) => {
      const before = rows.map((r) => [r, r.metadata] as const);
      try {
        return await Promise.all(writes);
      } catch (err) {
        for (const [row, metadata] of before) row.metadata = metadata;
        throw err;
      }
    }) as never);
    vi.mocked(prisma.aiConversation.findFirst).mockImplementation((async () => ({
      ...conv,
    })) as never);
    // A compare-and-set on the pin, as the handler's summary writes are.
    vi.mocked(prisma.aiConversation.updateMany).mockImplementation((async ({
      where,
      data,
    }: {
      where: { summaryUpToMessageId?: string | null };
      data: Record<string, unknown>;
    }) => {
      if (
        'summaryUpToMessageId' in where &&
        where.summaryUpToMessageId !== conv.summaryUpToMessageId
      ) {
        return { count: 0 };
      }
      Object.assign(conv, data);
      return { count: 1 };
    }) as never);
    return { rows, conv, add, state };
  }

  /**
   * Stands in for the privacy stage under `block`: refuses any call with the
   * detail in it, saying which messages held it, as the stage does (its own
   * tests pin how it finds them). Otherwise answers.
   */
  function blockingProvider(beforeRefusing?: () => void) {
    const provider = {
      ...mockProvider([]),
      chatStream: vi.fn(async function* (
        messages: unknown[]
      ): AsyncGenerator<Record<string, unknown>> {
        const holding = messages.flatMap((m, i) => (JSON.stringify(m).includes(DETAIL) ? [i] : []));
        if (holding.length > 0) {
          beforeRefusing?.();
          throw new PrivacyRefusedError('content_blocked', 'anthropic', {
            messageCount: messages.length,
            messageIndices: holding,
          });
        }
        yield { type: 'text', content: 'Here are the parking rules.' };
        yield { type: 'done', usage: { inputTokens: 5, outputTokens: 4 }, finishReason: 'stop' };
      }),
    };
    vi.mocked(getProviderWithFallbacks).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    } as never);
    return provider;
  }

  /**
   * The user's memories of this agent, read and deleted through the handler's
   * own calls: the delete honours its owner and its compare-and-set on when
   * each memory was last written.
   */
  function memoryStore(entries: Array<{ key: string; value: string }>) {
    const memories = entries.map((m, i) => ({
      id: `mem-${i}`,
      userId: 'u1',
      agentId: 'agent-1',
      ...m,
      updatedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + i),
    }));
    vi.mocked(prisma.aiUserMemory.findMany).mockImplementation((async ({
      where,
    }: {
      where: { userId: string; agentId: string };
    }) =>
      memories.filter((m) => m.userId === where.userId && m.agentId === where.agentId)) as never);
    vi.mocked(prisma.aiUserMemory.deleteMany).mockImplementation((async ({
      where,
    }: {
      where: { userId?: string; agentId?: string; OR: Array<{ id: string; updatedAt?: Date }> };
    }) => {
      // As Prisma reads a filter: a field left out matches anything.
      const doomed = memories.filter(
        (m) =>
          (where.userId === undefined || m.userId === where.userId) &&
          (where.agentId === undefined || m.agentId === where.agentId) &&
          where.OR.some(
            (w) =>
              w.id === m.id &&
              (w.updatedAt === undefined || w.updatedAt.getTime() === m.updatedAt.getTime())
          )
      );
      for (const m of doomed) memories.splice(memories.indexOf(m), 1);
      return { count: doomed.length };
    }) as never);
    return memories;
  }

  type Event = { type: string; code?: string; message?: string };
  const turn = async (message: string): Promise<Event[]> =>
    (await collect(streamChat({ ...baseRequest, conversationId: 'conv-1', message }))) as Event[];
  const errorOf = (events: Event[]) => events.find((e) => e.type === 'error');
  const lastSent = (provider: { chatStream: Mock }) =>
    JSON.stringify(provider.chatStream.mock.calls[provider.chatStream.mock.calls.length - 1]);
  const marked = (row: StoredRow | undefined) =>
    (row?.metadata as { excludedFromHistory?: string } | null)?.excludedFromHistory;

  it('leaves out an earlier row written before the block, and the next turn goes on', async () => {
    // Written while the mode was `detect`: sent then, refused now.
    const { rows, add } = conversationStore();
    const earlier = add({ role: 'user', content: `My name is ${DETAIL}.` });
    const reply = add({ role: 'assistant', content: 'Thanks, noted.' });
    const provider = blockingProvider();

    const refused = await turn('What are the parking rules?');
    expect(errorOf(refused)).toEqual({
      type: 'error',
      code: 'privacy_blocked_earlier',
      message: getUserFacingError('privacy_blocked_earlier').message,
    });
    expect(marked(earlier)).toBe('privacy_blocked');
    // Its reply goes with it, so no answer is resent without its question.
    expect(marked(reply)).toBe('privacy_blocked');
    // The refused turn is left out, as every refused turn is.
    const refusedQuestion = rows.find((r) => r.content === 'What are the parking rules?');
    expect(marked(refusedQuestion)).toBe('privacy_blocked');

    const answered = await turn('What are the parking rules?');
    expect(errorOf(answered)).toBeUndefined();
    const sent = lastSent(provider);
    expect(sent).not.toContain(DETAIL);
    expect(sent).not.toContain('Thanks, noted.');
    // Once, from this turn: the refused copy was left out.
    expect(sent.split('What are the parking rules?')).toHaveLength(2);
  });

  it('leaves out an earlier exchange whole, through its approval marker to its reply', async () => {
    // A pending approval writes an empty assistant row mid-turn; it is not a
    // finished reply, so the reply after it is the same exchange.
    const { add } = conversationStore();
    const question = add({ role: 'user', content: `Book a slot for ${DETAIL}.` });
    const call = add({
      role: 'assistant',
      content: '',
      metadata: { toolCalls: [{ id: 'tc-b', name: 'run_workflow', arguments: {} }] },
    });
    const result = add({ role: 'tool', content: '{"pending":true}', toolCallId: 'tc-b' });
    const marker = add({ role: 'assistant', content: '', metadata: { pendingApproval: {} } });
    const reply = add({ role: 'assistant', content: 'Waiting for approval.' });
    blockingProvider();

    expect(errorOf(await turn('Any news?'))?.code).toBe('privacy_blocked_earlier');
    for (const row of [question, call, result, marker, reply]) {
      expect(marked(row)).toBe('privacy_blocked');
    }
  });

  it('marks a refused turn whose own marking failed, at the next refusal', async () => {
    const { rows, state } = conversationStore();
    const provider = blockingProvider();

    state.failWrites = true;
    expect(errorOf(await turn(`I'm ${DETAIL}, can I park here?`))?.code).toBe('privacy_blocked');
    const first = rows.find((r) => r.content.includes(DETAIL));
    expect(marked(first)).toBeUndefined();

    // Nothing retried it, so the next turn resends it and is refused: for
    // something earlier, which it now leaves out.
    state.failWrites = false;
    expect(errorOf(await turn('Can I park here?'))?.code).toBe('privacy_blocked_earlier');
    expect(marked(first)).toBe('privacy_blocked');

    expect(errorOf(await turn('Can I park here?'))).toBeUndefined();
    expect(lastSent(provider)).not.toContain(DETAIL);
  });

  it('replaces a summary that holds personal details with a note of what it no longer describes', async () => {
    const pinned = { id: '', createdAt: new Date(0) };
    const store = conversationStore();
    const before = store.add({ role: 'user', content: 'Where can I park?' });
    const covered = store.add({ role: 'assistant', content: 'In bay 4.' });
    Object.assign(pinned, { id: covered.id, createdAt: covered.createdAt });
    store.conv.summary = `The user, ${DETAIL}, asked where to park.`;
    store.conv.summaryUpToMessageId = covered.id;
    store.add({ role: 'user', content: 'Thanks.' });
    const provider = blockingProvider();

    expect(errorOf(await turn('And at weekends?'))?.code).toBe('privacy_blocked_earlier');
    // The two rows up to the pin; the pin stays, so they are never read again.
    expect(store.conv.summary).toBe(
      '(up to 2 earlier messages may not be described in this summary.)\n\n'
    );
    expect(store.conv.summaryUpToMessageId).toBe(pinned.id);
    // Owner-scoped, and only if the pin is still the one the turn read.
    expect(vi.mocked(prisma.aiConversation.updateMany)).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 'conv-1',
        userId: 'u1',
        summaryUpToMessageId: pinned.id,
      }),
      data: { summary: store.conv.summary },
    });
    expect(vi.mocked(prisma.aiMessage.count)).toHaveBeenCalledWith({
      where: {
        conversationId: 'conv-1',
        conversation: { userId: 'u1' },
        createdAt: { lte: covered.createdAt },
      },
    });
    // No row held the details, so none was marked for them.
    expect(marked(before)).toBeUndefined();
    expect(marked(covered)).toBeUndefined();

    expect(errorOf(await turn('And at weekends?'))).toBeUndefined();
    const sent = lastSent(provider);
    expect(sent).not.toContain(DETAIL);
    // The model is told what it no longer has; the rows the summary covered
    // stay behind the pin, and what follows it is sent.
    expect(sent).toContain('up to 2 earlier messages may not be described');
    expect(sent).not.toContain('In bay 4.');
    expect(sent).toContain('Thanks.');
  });

  it('clears a summary whose pin row has gone, since there is no pin to keep', async () => {
    const store = conversationStore();
    store.conv.summary = `The user, ${DETAIL}, asked where to park.`;
    store.conv.summaryUpToMessageId = 'row-gone';
    blockingProvider();

    expect(errorOf(await turn('And at weekends?'))?.code).toBe('privacy_blocked_earlier');
    expect(store.conv.summary).toBeNull();
    expect(store.conv.summaryUpToMessageId).toBeNull();
  });

  it('leaves a summary alone that another turn wrote since this one read it', async () => {
    const store = conversationStore();
    const covered = store.add({ role: 'assistant', content: 'In bay 4.' });
    store.conv.summary = `The user, ${DETAIL}, asked where to park.`;
    store.conv.summaryUpToMessageId = covered.id;
    const newer = store.add({ role: 'assistant', content: 'Bay 5 at weekends.' });
    blockingProvider(() => {
      store.conv.summary = 'A concurrent turn’s own summary.';
      store.conv.summaryUpToMessageId = newer.id;
    });

    expect(errorOf(await turn('And at night?'))?.code).toBe('privacy_blocked_earlier');
    expect(store.conv.summary).toBe('A concurrent turn’s own summary.');
    expect(store.conv.summaryUpToMessageId).toBe(newer.id);
  });

  it('tells the reader to ask an administrator when the system prompt holds the details, and marks, forgets and deletes nothing else', async () => {
    const store = conversationStore();
    const earlier = store.add({ role: 'user', content: 'Where can I park?' });
    store.conv.summary = 'The user asked where to park.';
    store.conv.summaryUpToMessageId = earlier.id;
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
      makeAgent({ systemInstructions: `Escalate to ${DETAIL}.` }) as never
    );
    // A memory holding them too is kept: until an administrator changes the
    // setup, deleting it cannot help, and cannot be undone.
    const memories = memoryStore([{ key: 'contact', value: DETAIL }]);
    blockingProvider();
    // No request id: the handler logs on the root logger.
    const log = logger;

    const events = await turn('And at weekends?');

    expect(errorOf(events)).toEqual({
      type: 'error',
      code: 'privacy_blocked_setup',
      message: getUserFacingError('privacy_blocked_setup').message,
    });
    expect(marked(earlier)).toBeUndefined();
    expect(store.conv.summary).toBe('The user asked where to park.');
    expect(memories.map((m) => m.key)).toEqual(['contact']);
    // The refused turn itself is left out, as every refused turn is.
    expect(marked(store.rows.find((r) => r.content === 'And at weekends?'))).toBe(
      'privacy_blocked'
    );
    // The log says where, never what.
    expect(log.warn).toHaveBeenCalledWith('Chat turn refused for personal details', {
      conversationId: 'conv-1',
      code: 'privacy_blocked_setup',
      turn: false,
      earlierRows: 0,
      summary: false,
      memories: 0,
      setup: ['system_prompt'],
    });
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain(DETAIL);
  });

  it('deletes a memory holding the details, keeps the others, and the next turn goes on (t-1018)', async () => {
    // Remembered while the mode was `detect`: sent in every conversation with
    // this agent since, and refused in every one of them now.
    const store = conversationStore();
    const earlier = store.add({ role: 'user', content: 'Where can I park?' });
    store.add({ role: 'assistant', content: 'Bay 4.' });
    const memories = memoryStore([
      { key: 'full_name', value: DETAIL },
      { key: 'language', value: 'French' },
    ]);
    const provider = blockingProvider();
    const log = logger;

    const refused = await turn('And at weekends?');

    expect(errorOf(refused)).toEqual({
      type: 'error',
      code: 'privacy_blocked_memory',
      message: getUserFacingError('privacy_blocked_memory').message,
    });
    expect(memories.map((m) => m.key)).toEqual(['language']);
    // Scoped to the user and the agent: the owner layer does not check a
    // `deleteMany`, so this filter is the only thing that does.
    expect(prisma.aiUserMemory.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        agentId: 'agent-1',
        OR: [{ id: 'mem-0', updatedAt: new Date('2026-11-01T00:00:00Z') }],
      },
    });
    // Nothing else is forgotten for it.
    expect(marked(earlier)).toBeUndefined();
    expect(marked(store.rows.find((r) => r.content === 'And at weekends?'))).toBe(
      'privacy_blocked'
    );
    // Where, never what: a count, not a key or a value.
    expect(log.warn).toHaveBeenCalledWith('Chat turn refused for personal details', {
      conversationId: 'conv-1',
      code: 'privacy_blocked_memory',
      turn: false,
      earlierRows: 0,
      summary: false,
      memories: 1,
      setup: [],
    });
    const said = JSON.stringify([refused, vi.mocked(log.warn).mock.calls]);
    expect(said).not.toContain(DETAIL);
    expect(said).not.toContain('full_name');

    const answered = await turn('And at weekends?');
    expect(errorOf(answered)).toBeUndefined();
    const sent = lastSent(provider);
    expect(sent).not.toContain(DETAIL);
    expect(sent).toContain('- language: French');
    expect(sent).toContain('Bay 4.');
  });

  it('leaves out an earlier exchange before deleting a memory, then the memory, then goes on (t-1018)', async () => {
    // Raised to `block` on a live conversation: the name is in an earlier
    // message and in what the agent remembered from it.
    const store = conversationStore();
    const earlier = store.add({ role: 'user', content: `I'm ${DETAIL}.` });
    const memories = memoryStore([{ key: 'full_name', value: DETAIL }]);
    blockingProvider();

    expect(errorOf(await turn('Where can I park?'))?.code).toBe('privacy_blocked_earlier');
    expect(marked(earlier)).toBe('privacy_blocked');
    // Kept: deleting cannot be undone, and the next attempt shows whether it
    // holds the details on its own.
    expect(memories).toHaveLength(1);

    expect(errorOf(await turn('Where can I park?'))?.code).toBe('privacy_blocked_memory');
    expect(memories).toHaveLength(0);

    expect(errorOf(await turn('Where can I park?'))).toBeUndefined();
  });

  it('keeps a memory rewritten since the turn read it (t-1018)', async () => {
    conversationStore();
    const memories = memoryStore([{ key: 'full_name', value: DETAIL }]);
    // A concurrent turn's write_user_memory, between the read and the delete.
    blockingProvider(() => {
      memories[0].value = 'Prefers bay 4';
      memories[0].updatedAt = new Date('2026-11-12T12:00:00Z');
    });

    expect(errorOf(await turn('Where can I park?'))?.code).toBe('privacy_blocked_memory');
    expect(memories.map((m) => m.value)).toEqual(['Prefers bay 4']);
    // Said in the log, with counts only.
    expect(logger.warn).toHaveBeenCalledWith(
      'Some privacy-refused user memories were not deleted',
      {
        memories: 1,
        deleted: 0,
      }
    );
  });

  it('still answers with the memory code when the delete fails, and logs no value (t-1018)', async () => {
    conversationStore();
    memoryStore([{ key: 'full_name', value: DETAIL }]);
    vi.mocked(prisma.aiUserMemory.deleteMany).mockRejectedValue(new Error('connection reset'));
    blockingProvider();
    const log = logger;

    expect(errorOf(await turn('Where can I park?'))?.code).toBe('privacy_blocked_memory');
    expect(log.warn).toHaveBeenCalledWith('Failed to forget privacy-refused user memories', {
      memories: 1,
      error: 'connection reset',
    });
    const logged = JSON.stringify(vi.mocked(log.warn).mock.calls);
    expect(logged).not.toContain(DETAIL);
    expect(logged).not.toContain('full_name');
  });

  it('places a tool result the turn fetched as this turn, on a later pass of the tool loop', async () => {
    const { rows } = conversationStore();
    const provider = blockingProvider();
    // The first pass asks for a lookup; the tool's result brings the detail in.
    const answers = provider.chatStream.getMockImplementation()!;
    let pass = 0;
    provider.chatStream.mockImplementation(async function* (messages: unknown[]) {
      pass += 1;
      if (pass === 1) {
        yield {
          type: 'tool_call',
          toolCall: { id: 'tc-1', name: 'search_knowledge_base', arguments: { q: 'x' } },
        };
        yield {
          type: 'done',
          usage: { inputTokens: 5, outputTokens: 2 },
          finishReason: 'tool_use',
        };
        return;
      }
      yield* answers(messages);
    });
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { found: DETAIL },
    });

    const events = await turn('Who is in bay 4?');

    expect(errorOf(events)?.code).toBe('privacy_blocked');
    // Placed, not a fallback: the refused call carried the tool loop's rows.
    expect(logger.warn).toHaveBeenCalledWith('Chat turn refused for personal details', {
      conversationId: 'conv-1',
      code: 'privacy_blocked',
      turn: true,
      earlierRows: 0,
      summary: false,
      memories: 0,
      setup: [],
    });
    const turnRows = rows.filter((r) => !(r.metadata as { error?: boolean } | null)?.error);
    expect(turnRows.map((r) => r.role)).toEqual(['user', 'assistant', 'tool']);
    for (const row of turnRows) expect(marked(row)).toBe('privacy_blocked');
  });

  it('leaves earlier rows and the summary alone when this turn holds the details too', async () => {
    // Detection runs over the whole call: a name this turn introduces is found
    // in earlier rows that passed every scan before. They are not forgotten
    // for it; the reader asks again without the name.
    const store = conversationStore();
    const earlier = store.add({ role: 'user', content: `Ask ${DETAIL} about bay 4.` });
    store.conv.summary = `The user mentioned ${DETAIL}.`;
    store.conv.summaryUpToMessageId = earlier.id;
    const after = store.add({ role: 'assistant', content: 'Will do.' });
    blockingProvider();

    expect(errorOf(await turn(`Is ${DETAIL} in today?`))?.code).toBe('privacy_blocked');
    expect(marked(after)).toBeUndefined();
    expect(store.conv.summary).toBe(`The user mentioned ${DETAIL}.`);
    expect(marked(store.rows.find((r) => r.content === `Is ${DETAIL} in today?`))).toBe(
      'privacy_blocked'
    );
  });

  it('leaves out only the turn when the location is not for the call it sent', async () => {
    const { add } = conversationStore();
    const earlier = add({ role: 'user', content: `My name is ${DETAIL}.` });
    const provider = {
      ...mockProvider([]),
      // eslint-disable-next-line require-yield
      chatStream: vi.fn(async function* (messages: unknown[]) {
        // A location for a call of another length: not positions in these messages.
        throw new PrivacyRefusedError('content_blocked', 'anthropic', {
          messageCount: messages.length + 1,
          messageIndices: [1],
        });
      }),
    };
    vi.mocked(getProviderWithFallbacks).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });

    expect(errorOf(await turn('Can I park here?'))?.code).toBe('privacy_blocked');
    expect(marked(earlier)).toBeUndefined();
  });

  // ── Confidential content (§130 t-1037) ────────────────────────────────────

  const DISCLOSURE = 'signed off with depression';

  /**
   * Stands in for the privacy stage refusing confidential content under a
   * group's policy (`local_only` on a cloud provider): refuses any call with
   * the disclosure in it, saying which messages held it, as the stage does.
   * `place: false` refuses without a place, as when a classifier failed.
   */
  function confidentialProvider({ place = true }: { place?: boolean } = {}) {
    const provider = {
      ...mockProvider([]),
      chatStream: vi.fn(async function* (
        messages: unknown[]
      ): AsyncGenerator<Record<string, unknown>> {
        const holding = messages.flatMap((m, i) =>
          JSON.stringify(m).includes(DISCLOSURE) ? [i] : []
        );
        if (holding.length > 0 || !place) {
          throw new PrivacyRefusedError(
            'confidential_not_permitted',
            'anthropic',
            place ? { messageCount: messages.length, messageIndices: holding } : undefined
          );
        }
        yield { type: 'text', content: 'Here are the parking rules.' };
        yield { type: 'done', usage: { inputTokens: 5, outputTokens: 4 }, finishReason: 'stop' };
      }),
    };
    vi.mocked(getProviderWithFallbacks).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    } as never);
    return provider;
  }

  it('refuses a turn for confidential content in its own words, and leaves the turn out', async () => {
    const { rows } = conversationStore();
    const provider = confidentialProvider();

    const refused = await turn(`I've been ${DISCLOSURE}, what do I tell HR?`);
    expect(errorOf(refused)).toEqual({
      type: 'error',
      code: 'privacy_confidential',
      message: getUserFacingError('privacy_confidential').message,
    });
    expect(getUserFacingError('privacy_confidential').title).toBe('Confidential Content Not Sent');
    expect(marked(rows.find((r) => r.content.includes(DISCLOSURE)))).toBe('privacy_confidential');

    // The conversation carries on without it.
    expect(errorOf(await turn('What are the parking rules?'))).toBeUndefined();
    expect(lastSent(provider)).not.toContain(DISCLOSURE);
  });

  it('places a disclosure written before the policy was strict, says so, and forgets it', async () => {
    // Sent while the policy was `allow`; refused now.
    const { add } = conversationStore();
    const earlier = add({ role: 'user', content: `FYI I was ${DISCLOSURE} last month.` });
    const reply = add({ role: 'assistant', content: 'Sorry to hear that.' });
    const provider = confidentialProvider();

    const refused = await turn('What are the parking rules?');
    expect(errorOf(refused)).toEqual({
      type: 'error',
      code: 'privacy_confidential_earlier',
      message: getUserFacingError('privacy_confidential_earlier').message,
    });
    expect(marked(earlier)).toBe('privacy_confidential');
    expect(marked(reply)).toBe('privacy_confidential');

    expect(errorOf(await turn('What are the parking rules?'))).toBeUndefined();
    expect(lastSent(provider)).not.toContain(DISCLOSURE);
  });

  it('leaves out only the turn when the refusal has no place (a classifier failed)', async () => {
    const { add, rows } = conversationStore();
    const earlier = add({ role: 'user', content: 'Where can I park?' });
    confidentialProvider({ place: false });

    expect(errorOf(await turn('And at weekends?'))?.code).toBe('privacy_confidential');
    expect(marked(earlier)).toBeUndefined();
    expect(marked(rows.find((r) => r.content === 'And at weekends?'))).toBe('privacy_confidential');
  });

  describe('the note a warn policy shows (§130 t-1037)', () => {
    /**
     * Answers every call, and records in the turn's privacy scope what the
     * stage would have for a call under `warn`: the groups found, warned.
     */
    function warningProvider(groups: () => Array<'personal' | 'commercial'>) {
      const provider = {
        ...mockProvider([]),
        chatStream: vi.fn(async function* (): AsyncGenerator<Record<string, unknown>> {
          const scope = currentPrivacyScope();
          if (!scope) throw new Error('the call ran outside the turn scope');
          const found = groups();
          recordPrivacySensitivity(scope, {
            mode: 'detect',
            categories: found.map((group) => ({
              category: group === 'personal' ? 'health' : 'not_public',
              group,
            })),
            failedAdapters: [],
          });
          recordConfidentialDecision(
            scope,
            Object.fromEntries(found.map((g) => [g, 'warned' as const]))
          );
          yield { type: 'text', content: 'Noted.' };
          yield { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' };
        }),
      };
      vi.mocked(getProviderWithFallbacks).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      } as never);
      return provider;
    }

    const notes = (events: Event[]) => events.filter((e) => e.type === 'warning');

    it('shows it after the answer, once per conversation per group', async () => {
      const { conv } = conversationStore();
      let groups: Array<'personal' | 'commercial'> = ['personal'];
      warningProvider(() => groups);

      const first = await turn(`I was ${DISCLOSURE}.`);
      expect(notes(first)).toEqual([
        { type: 'warning', code: 'confidential_personal', message: CONFIDENTIAL_NOTES.personal },
      ]);
      // After the answer, before the turn ends.
      const kinds = first.map((e) => e.type);
      expect(kinds.lastIndexOf('content')).toBeLessThan(kinds.indexOf('warning'));
      expect(kinds.indexOf('warning')).toBeLessThan(kinds.indexOf('done'));
      expect((conv as { metadata?: unknown }).metadata).toEqual({
        confidentialNoted: ['personal'],
      });

      // Every later call resends the disclosure; the note is not repeated.
      expect(notes(await turn('Anything else?'))).toEqual([]);

      // A group not noted before is.
      groups = ['personal', 'commercial'];
      expect(notes(await turn('The S27 is unannounced.')).map((e) => e.code)).toEqual([
        'confidential_commercial',
      ]);
    });

    it('never names what was found', async () => {
      conversationStore();
      warningProvider(() => ['personal', 'commercial']);
      for (const note of notes(await turn(`I was ${DISCLOSURE}.`))) {
        expect(note.message).not.toMatch(/depression|health_|not_public/);
      }
    });

    it('shows nothing when the turn was allowed, not warned', async () => {
      conversationStore();
      const provider = {
        ...mockProvider([]),
        chatStream: vi.fn(async function* (): AsyncGenerator<Record<string, unknown>> {
          const scope = currentPrivacyScope();
          if (scope) recordConfidentialDecision(scope, { personal: 'allowed' });
          yield { type: 'text', content: 'Noted.' };
          yield { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' };
        }),
      };
      vi.mocked(getProviderWithFallbacks).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      } as never);
      expect(notes(await turn(`I was ${DISCLOSURE}.`))).toEqual([]);
    });

    it('shows it when the turn ends on a tool that skips the follow-up (an approval pause)', async () => {
      conversationStore();
      const provider = {
        ...mockProvider([]),
        chatStream: vi.fn(async function* (): AsyncGenerator<Record<string, unknown>> {
          const scope = currentPrivacyScope();
          if (scope) {
            // As the stage records a warned call: its categories, then the decision.
            recordPrivacySensitivity(scope, {
              mode: 'detect',
              categories: [{ category: 'health', group: 'personal' }],
              failedAdapters: [],
            });
            recordConfidentialDecision(scope, { personal: 'warned' });
          }
          yield { type: 'tool_call', toolCall: { id: 'tc-w', name: 'do_thing', arguments: {} } };
          yield {
            type: 'done',
            usage: { inputTokens: 5, outputTokens: 1 },
            finishReason: 'tool_use',
          };
        }),
      };
      vi.mocked(getProviderWithFallbacks).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      } as never);
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
        success: true,
        data: {},
        skipFollowup: true,
      });

      const events = await turn(`I was ${DISCLOSURE}.`);
      expect(notes(events).map((e) => e.code)).toEqual(['confidential_personal']);
      const kinds = events.map((e) => e.type);
      expect(kinds.indexOf('warning')).toBeLessThan(kinds.indexOf('done'));
    });

    it('records over metadata that is null as well, so the note is not shown every turn', async () => {
      conversationStore();
      warningProvider(() => ['personal']);
      await turn(`I was ${DISCLOSURE}.`);
      expect(vi.mocked(prisma.aiConversation.updateMany)).toHaveBeenCalledWith({
        where: { id: 'conv-1', userId: 'u1', metadata: { equals: PrismaValues.AnyNull } },
        data: { metadata: { confidentialNoted: ['personal'] } },
      });
    });

    it('records the note only over the metadata it read, so a write made since is kept', async () => {
      const { conv } = conversationStore();
      (conv as { metadata?: unknown }).metadata = { channelState: 'kept' };
      warningProvider(() => ['personal']);

      await turn(`I was ${DISCLOSURE}.`);

      expect(vi.mocked(prisma.aiConversation.updateMany)).toHaveBeenCalledWith({
        where: {
          id: 'conv-1',
          userId: 'u1',
          metadata: { equals: { channelState: 'kept' } },
        },
        data: { metadata: { channelState: 'kept', confidentialNoted: ['personal'] } },
      });
    });

    it('still shows it when recording that it was shown fails, rather than never', async () => {
      conversationStore();
      warningProvider(() => ['personal']);
      vi.mocked(prisma.aiConversation.updateMany).mockRejectedValueOnce(new Error('reset'));
      expect(notes(await turn(`I was ${DISCLOSURE}.`)).map((e) => e.code)).toEqual([
        'confidential_personal',
      ]);
    });

    // ── A turn that ends in an error after a warned call was sent (t-1039) ──

    const TOOL_CALL = [
      { type: 'tool_call', toolCall: { id: 'tc-e', name: 'do_thing', arguments: {} } },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
    ];
    const ANSWER = [
      { type: 'text', content: 'Noted.' },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
    ];

    /**
     * Each call by its number: a script, which is sent and recorded as the
     * stage records a sent call under `warn`, or an error, which is thrown
     * before anything is recorded, as a refused or failed call records nothing.
     */
    function sentThen(step: (call: number) => Array<Record<string, unknown>> | Error) {
      let call = 0;
      const provider = {
        ...mockProvider([]),
        chatStream: vi.fn(async function* (): AsyncGenerator<Record<string, unknown>> {
          const script = step(call++);
          if (script instanceof Error) throw script;
          const scope = currentPrivacyScope();
          if (!scope) throw new Error('the call ran outside the turn scope');
          recordPrivacySensitivity(scope, {
            mode: 'detect',
            categories: [{ category: 'health', group: 'personal' }],
            failedAdapters: [],
          });
          recordConfidentialDecision(scope, { personal: 'warned' });
          yield* script;
        }),
      };
      vi.mocked(getProviderWithFallbacks).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      } as never);
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });
      return provider;
    }

    /** The note, then the error: the embed widget stops reading at an error. */
    function expectNoteBeforeError(events: Event[], conv: unknown, code: string) {
      expect(notes(events)).toEqual([
        { type: 'warning', code: 'confidential_personal', message: CONFIDENTIAL_NOTES.personal },
      ]);
      expect(errorOf(events)?.code).toBe(code);
      const note = events.findIndex((e) => e.code === 'confidential_personal');
      expect(note).toBeLessThan(events.findIndex((e) => e.type === 'error'));
      expect((conv as { metadata?: unknown }).metadata).toEqual({
        confidentialNoted: ['personal'],
      });
    }

    it('shows it before the error when the output guard blocks the reply', async () => {
      const { conv } = conversationStore();
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({ outputGuardMode: 'block' }) as never
      );
      vi.mocked(scanOutput).mockResolvedValue({
        flagged: true,
        topicMatches: ['forbidden-topic'],
        builtInMatches: [],
      });
      sentThen(() => ANSWER);

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'output_blocked');
    });

    it('shows it before the error when the citation guard blocks the reply', async () => {
      const { conv } = conversationStore();
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({ citationGuardMode: 'block' }) as never
      );
      vi.mocked(scanCitations).mockReturnValue({
        flagged: true,
        underCited: true,
        hallucinatedMarkers: [],
      });
      sentThen(() => ANSWER);

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'citation_required');
    });

    it('shows it before the error when the budget runs out between tool calls', async () => {
      const { conv } = conversationStore();
      let checks = 0;
      vi.mocked(checkBudget).mockImplementation(() =>
        Promise.resolve(
          ++checks === 1
            ? { withinBudget: true, spent: 5, limit: 10, remaining: 5 }
            : { withinBudget: false, spent: 11, limit: 10, remaining: -1 }
        )
      );
      sentThen(() => TOOL_CALL);

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'budget_exceeded');
    });

    it('shows it before the error when the tool loop hits its cap', async () => {
      const { conv } = conversationStore();
      sentThen(() => TOOL_CALL);

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'tool_loop_cap');
    });

    it('shows it before the error when a later call fails', async () => {
      const { conv } = conversationStore();
      sentThen((call) =>
        call === 0
          ? TOOL_CALL
          : new ProviderError('socket closed', { code: 'http_500', status: 500 })
      );

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'http_500');
    });

    it('shows it before the error when a later call is refused for confidential content', async () => {
      // The first call was sent and warned; a later one is refused under
      // another group's policy. What went out was still sent.
      const { conv } = conversationStore();
      sentThen((call) =>
        call === 0
          ? TOOL_CALL
          : new PrivacyRefusedError('confidential_not_permitted', 'anthropic', undefined)
      );

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'privacy_confidential');
    });

    it('shows it before the error when the turn crashes after a call was sent', async () => {
      const { conv } = conversationStore();
      sentThen((call) => (call === 0 ? TOOL_CALL : new Error('Unexpected provider crash')));

      expectNoteBeforeError(await turn(`I was ${DISCLOSURE}.`), conv, 'internal_error');
    });

    it('shows nothing when the only flagged call was refused, since nothing was sent', async () => {
      const { conv } = conversationStore();
      const provider = confidentialProvider();

      const refused = await turn(`I was ${DISCLOSURE}.`);
      expect(errorOf(refused)?.code).toBe('privacy_confidential');
      expect(notes(refused)).toEqual([]);
      expect(provider.chatStream).toHaveBeenCalled();
      expect((conv as { metadata?: unknown }).metadata).toBeNull();
    });

    it('lets the turn finish its work before the note, for a reader that stops there', async () => {
      // The visitor presses Stop as the note arrives: the error marker and
      // leaving the refused turn out of history have already happened.
      const { rows } = conversationStore();
      sentThen((call) =>
        call === 0
          ? TOOL_CALL
          : new PrivacyRefusedError('confidential_not_permitted', 'anthropic', undefined)
      );

      const stream = streamChat({
        ...baseRequest,
        conversationId: 'conv-1',
        message: `I was ${DISCLOSURE}.`,
      });
      for await (const event of stream as AsyncGenerator<Event>) {
        if (event.code === 'confidential_personal') break;
      }

      expect(marked(rows.find((r) => r.content === `I was ${DISCLOSURE}.`))).toBe(
        'privacy_confidential'
      );
      expect(
        rows.some(
          (r) =>
            r.role === 'assistant' &&
            (r.metadata as { error?: boolean } | null)?.error === true &&
            (r.metadata as { errorCode?: string }).errorCode === 'privacy_confidential'
        )
      ).toBe(true);
    });

    it('shows it once in a turn that the per-turn cap ends, even when recording it fails', async () => {
      // The cap's event and then `done` both end the turn; the failed write
      // leaves nothing on the conversation to say the note was shown.
      conversationStore();
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({ maxCostPerTurnUsd: 0.02 }) as never
      );
      vi.mocked(prisma.aiConversation.updateMany).mockRejectedValue(new Error('reset'));
      sentThen(() => [
        { type: 'text', content: 'Noted.' },
        { type: 'done', usage: { inputTokens: 1000, outputTokens: 500 }, finishReason: 'stop' },
      ]);

      const events = await turn(`I was ${DISCLOSURE}.`);
      expect(notes(events).map((e) => e.code)).toEqual(['confidential_personal']);
      const kinds = events.map((e) => e.type);
      const note = events.findIndex((e) => e.code === 'confidential_personal');
      expect(note).toBeLessThan(kinds.indexOf('budget_exceeded_per_turn'));
      expect(kinds.indexOf('budget_exceeded_per_turn')).toBeLessThan(kinds.indexOf('done'));
    });

    it('drops the note, not the turn, when showing it fails', async () => {
      // Outside the handler's own catch: a failure here must not end the
      // stream without the turn's `done`.
      conversationStore();
      warningProvider(() => ['personal']);
      // The read fails, and so does logging that it failed: the error leaves
      // the note's own handling.
      vi.mocked(prisma.aiConversation.findFirst)
        .mockImplementationOnce((async () => makeConversation()) as never)
        .mockRejectedValueOnce(new Error('connection reset'));
      vi.mocked(logger.warn).mockImplementation((message: string) => {
        if (message === 'Failed to read which confidential-content notes were shown') {
          throw new Error('the note blew up');
        }
      });

      try {
        const events = await turn(`I was ${DISCLOSURE}.`);
        expect(notes(events)).toEqual([]);
        expect(events.at(-1)?.type).toBe('done');
        expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
          'Failed to show the confidential-content note',
          expect.objectContaining({ error: 'the note blew up' })
        );
      } finally {
        // The suite's clearAllMocks keeps implementations; the logger's is a bare vi.fn().
        vi.mocked(logger.warn).mockReset();
      }
    });
  });

  // ── Moving a turn to the model for confidential messages (§130 t-1038) ──

  describe('moving a turn to the model for confidential messages (§130 t-1038)', () => {
    const LOCAL = { providerSlug: 'ollama-local', model: 'llama3.1:8b' };
    const DEFAULT_SETTINGS = {
      inputGuardMode: 'log_only',
      outputGuardMode: 'log_only',
      citationGuardMode: 'log_only',
    };

    /**
     * The install's settings: a Personal policy and the model for
     * confidential messages. Routing, its policy resolution and core's phrase
     * classifier are real, so a turn moves because of what it says.
     */
    function confidentialSettings(personal: string, model: typeof LOCAL | null = LOCAL): void {
      vi.mocked(getOrchestrationSettings).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        privacyMode: 'detect',
        privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
        privacyProtectLocalProviders: false,
        privacyEmbeddingsPolicy: 'allow',
        privacyConfidentialPersonal: personal,
        privacyConfidentialCommercial: 'allow',
        confidentialModel: model,
      } as never);
      vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === LOCAL.providerSlug);
      vi.mocked(prisma.aiProviderConfig.findUnique).mockResolvedValue({
        isActive: true,
        isLocal: true,
        providerType: 'openai-compatible',
        trustedForConfidential: false,
      } as never);
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValue({
        isActive: true,
        capabilities: ['chat'],
      } as never);
    }

    const answer = (text: string) => [
      { type: 'text', content: text },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
    ];

    /** One double per provider, handed out by slug: which one a call reached is the test. */
    function providers() {
      const cloud = mockProvider(Array.from({ length: 5 }, () => answer('From the cloud.')));
      const local = mockProvider(Array.from({ length: 5 }, () => answer('From the local model.')));
      vi.mocked(getProviderWithFallbacks).mockImplementation((async (slug: string) => ({
        provider: slug === LOCAL.providerSlug ? local : cloud,
        usedSlug: slug,
      })) as never);
      return { cloud, local };
    }

    const notes = (events: Event[]) => events.filter((e) => e.type === 'warning');
    const metadataOf = (conv: unknown) => (conv as { metadata?: Record<string, unknown> }).metadata;

    afterEach(() => {
      // `clearAllMocks` keeps implementations: put back the file's defaults.
      vi.mocked(getOrchestrationSettings).mockImplementation(async () => DEFAULT_SETTINGS as never);
      vi.mocked(isLocalProvider).mockImplementation(async () => false);
    });

    it("answers a flagged turn on the local model, and nothing reaches the agent's provider", async () => {
      confidentialSettings('local_only');
      const { conv } = conversationStore();
      const { cloud, local } = providers();

      const events = await turn(`I've been ${DISCLOSURE}, what do I tell HR?`);

      // The precondition: a call was made, so "none to the cloud" is not vacuous.
      expect(local.chatStream).toHaveBeenCalledTimes(1);
      expect(cloud.chatStream).not.toHaveBeenCalled();
      expect(errorOf(events)).toBeUndefined();
      expect(getProviderWithFallbacks).toHaveBeenCalledWith('ollama-local', [], {
        task: 'chat',
        primary: 'explicit',
        fallbacks: 'explicit',
      });
      // The model id sent is the confidential model's, not the agent's.
      const [, options] = local.chatStream.mock.calls[0] as unknown[];
      expect(options).toMatchObject({ model: 'llama3.1:8b' });
      // Costed against the model that answered.
      expect(logCost).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'llama3.1:8b', provider: 'ollama-local' })
      );
      // Told once, before the turn ends; the conversation keeps that it is flagged.
      expect(notes(events)).toEqual([
        {
          type: 'warning',
          code: 'confidential_moved',
          // The English-only catalogue's words (#1450), unchanged.
          message:
            'This conversation includes confidential information, so it is now answered by an AI model your organisation runs itself.',
        },
      ]);
      const kinds = events.map((e) => e.type);
      expect(kinds.indexOf('warning')).toBeLessThan(kinds.indexOf('done'));
      expect(metadataOf(conv)).toEqual({
        confidentialFlagged: ['personal'],
        confidentialMoved: true,
      });

      // The next turn stays on it, and is not told again.
      const next = await turn('And what about my pay?');
      expect(local.chatStream).toHaveBeenCalledTimes(2);
      expect(cloud.chatStream).not.toHaveBeenCalled();
      expect(notes(next)).toEqual([]);
    });

    it.each([
      [
        'on the org’s own key is refused cleanly when the model it moves to is on the platform’s key',
        true,
        false,
      ],
      ['on the org’s own key is answered when the model it moves to is on it too', true, true],
      // t-1057: the start of the turn must not refuse it on its primary alone.
      [
        'on the platform’s key is answered when the model it moves to is on the org’s own key',
        false,
        true,
      ],
    ])(
      'with the org cap reached, a turn bound %s (§137)',
      async (_label, primaryOnOwnKey, targetOnOwnKey) => {
        // The model for confidential messages: a trusted cloud provider.
        const TRUSTED = { providerSlug: 'anthropic-eu', model: 'claude-trusted' };
        confidentialSettings('approved_only', TRUSTED);
        vi.mocked(isLocalProvider).mockImplementation(async () => false);
        vi.mocked(prisma.aiProviderConfig.findUnique).mockResolvedValue({
          isActive: true,
          isLocal: false,
          providerType: 'anthropic',
          trustedForConfidential: true,
        } as never);
        const { isTrustedProvider } = await import('@/lib/orchestration/llm/provider-manager');
        vi.mocked(isTrustedProvider).mockImplementation(async (slug) => slug === 'anthropic-eu');
        vi.mocked(providerUsesOrgOwnKey).mockImplementation(
          async (slug) =>
            (primaryOnOwnKey && slug === 'anthropic') || (targetOnOwnKey && slug === 'anthropic-eu')
        );
        (checkBudget as ReturnType<typeof vi.fn>).mockResolvedValue({
          withinBudget: false,
          spent: 1,
          limit: null,
          remaining: null,
          orgCapExceeded: true,
          org: { limit: 10, spent: 11 },
        });
        conversationStore();
        const { cloud } = providers();

        try {
          const events = await turn(`I've been ${DISCLOSURE}, what do I tell HR?`);

          if (targetOnOwnKey) {
            expect(errorOf(events)).toBeUndefined();
            expect(getProviderWithFallbacks).toHaveBeenCalledWith(
              'anthropic-eu',
              [],
              expect.anything()
            );
          } else {
            expect(errorOf(events)).toMatchObject({ code: 'org_budget_exceeded' });
            expect(cloud.chatStream).not.toHaveBeenCalled();
            // Refused before the person's message is saved.
            expect(prisma.aiMessage.create).not.toHaveBeenCalled();
          }
        } finally {
          vi.mocked(providerUsesOrgOwnKey).mockImplementation(async () => false);
          vi.mocked(isTrustedProvider).mockImplementation(async () => false);
        }
      }
    );

    it('stays on the local model once the message that moved it is no longer in the history', async () => {
      confidentialSettings('local_only');
      const { conv } = conversationStore();
      Object.assign(conv, {
        metadata: { confidentialFlagged: ['personal'], confidentialMoved: true },
      });
      const { cloud, local } = providers();

      await turn('What time is the standup tomorrow?');

      expect(local.chatStream).toHaveBeenCalledTimes(1);
      expect(cloud.chatStream).not.toHaveBeenCalled();
    });

    it('summarises a moved conversation on the local model, with no fallbacks', async () => {
      confidentialSettings('local_only');
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({ maxHistoryMessages: 4 }) as never
      );
      const { add } = conversationStore();
      add({ role: 'user', content: `I was ${DISCLOSURE} in May.` });
      for (let i = 0; i < 7; i++) {
        add({ role: i % 2 ? 'user' : 'assistant', content: `Message ${i}.` });
      }
      vi.mocked(summarizeMessages).mockResolvedValue({
        summary: 'The user was off sick.',
        fellBack: false,
        usage: { inputTokens: 10, outputTokens: 5 },
        costUsd: 0,
      } as never);
      const { cloud, local } = providers();

      await turn('Can you remind me what we said?');

      expect(summarizeMessages).toHaveBeenCalled();
      for (const [, slug, fallbacks, options] of vi.mocked(summarizeMessages).mock.calls) {
        expect(slug).toBe('ollama-local');
        expect(fallbacks).toEqual([]);
        expect(options).toMatchObject({ model: 'llama3.1:8b' });
      }
      expect(local.chatStream).toHaveBeenCalled();
      expect(cloud.chatStream).not.toHaveBeenCalled();
    });

    it('does not fail a moved turn over to another provider when the local model fails', async () => {
      confidentialSettings('local_only');
      conversationStore();
      const { cloud, local } = providers();
      local.chatStream.mockImplementation(async function* () {
        yield* [];
        throw new ProviderError('connection refused', { code: 'http_503', retriable: true });
      });

      const events = await turn(`I've been ${DISCLOSURE}.`);

      expect(local.chatStream).toHaveBeenCalled();
      expect(errorOf(events)).toBeDefined();
      expect(cloud.chatStream).not.toHaveBeenCalled();
      expect(getProvider).not.toHaveBeenCalled();
    });

    it("leaves a turn with nothing confidential on the agent's provider", async () => {
      confidentialSettings('local_only');
      const { conv } = conversationStore();
      const { cloud, local } = providers();

      const events = await turn('What are the parking rules?');

      expect(cloud.chatStream).toHaveBeenCalledTimes(1);
      expect(local.chatStream).not.toHaveBeenCalled();
      expect(getProviderWithFallbacks).toHaveBeenCalledWith('anthropic', [], expect.anything());
      expect(notes(events)).toEqual([]);
      expect(metadataOf(conv)).toBeNull();
    });

    it('with no model set, keeps the turn where it is, for the backstop to refuse', async () => {
      confidentialSettings('local_only', null);
      const { conv } = conversationStore();
      confidentialProvider();

      const events = await turn(`I've been ${DISCLOSURE}.`);

      expect(errorOf(events)?.code).toBe('privacy_confidential');
      expect(getProviderWithFallbacks).toHaveBeenCalledWith('anthropic', [], expect.anything());
      expect(notes(events)).toEqual([]);
      // Still kept as flagged: a model chosen later moves the conversation.
      expect(metadataOf(conv)).toEqual({ confidentialFlagged: ['personal'] });
    });

    it('ends a moved turn whose model cannot read its attachment, before the message is saved', async () => {
      confidentialSettings('local_only');
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({ enableImageInput: true }) as never
      );
      vi.mocked(assertModelSupportsAttachments).mockImplementation(async (slug: string) => {
        if (slug === LOCAL.providerSlug) {
          throw new ProviderError('no vision', {
            code: 'CAPABILITY_NOT_SUPPORTED',
            retriable: false,
          });
        }
      });
      const { rows } = conversationStore();
      const { cloud, local } = providers();

      const events = (await collect(
        streamChat({
          ...baseRequest,
          conversationId: 'conv-1',
          message: `I've been ${DISCLOSURE}, here is my fit note.`,
          attachments: [{ name: 'note.png', mediaType: 'image/png', data: 'aGVsbG8=' }],
        })
      )) as Event[];

      expect(errorOf(events)).toEqual({
        type: 'error',
        code: 'IMAGE_NOT_SUPPORTED',
        message:
          "The model for confidential messages can't process images. Switch the model to one with vision support.",
      });
      expect(rows).toEqual([]);
      expect(local.chatStream).not.toHaveBeenCalled();
      expect(cloud.chatStream).not.toHaveBeenCalled();
      // Not answered there, so not told it moved.
      expect(notes(events)).toEqual([]);
      vi.mocked(assertModelSupportsAttachments).mockReset();
    });

    it('creates no conversation for a first turn its moved model cannot serve', async () => {
      confidentialSettings('local_only');
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({ enableImageInput: true }) as never
      );
      vi.mocked(assertModelSupportsAttachments).mockImplementation(async (slug: string) => {
        if (slug === LOCAL.providerSlug) {
          throw new ProviderError('no vision', {
            code: 'CAPABILITY_NOT_SUPPORTED',
            retriable: false,
          });
        }
      });
      providers();

      const events = (await collect(
        streamChat({
          ...baseRequest,
          message: `I've been ${DISCLOSURE}, here is my fit note.`,
          attachments: [{ name: 'note.png', mediaType: 'image/png', data: 'aGVsbG8=' }],
        })
      )) as Event[];

      expect(errorOf(events)?.code).toBe('IMAGE_NOT_SUPPORTED');
      // Routed before it would be created, as the agent's own gate is.
      expect(prisma.aiConversation.create).not.toHaveBeenCalled();
      expect(notes(events)).toEqual([]);
      vi.mocked(assertModelSupportsAttachments).mockReset();
    });
  });

  // ── An ending that does not throw still saves an error reply (t-1040) ──

  describe('a turn that ends in an error without throwing (t-1040)', () => {
    const BLOCKED_REPLY = 'The reply the guard would not let through.';
    const TOOL_CALL = [
      { type: 'tool_call', toolCall: { id: 'tc-x', name: 'do_thing', arguments: {} } },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 1 }, finishReason: 'tool_use' },
    ];
    const REPLY = [
      { type: 'text', content: BLOCKED_REPLY },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
    ];

    function answering(script: Array<Record<string, unknown>>) {
      const provider = {
        ...mockProvider([]),
        chatStream: vi.fn(async function* (): AsyncGenerator<Record<string, unknown>> {
          yield* script;
        }),
      };
      vi.mocked(getProviderWithFallbacks).mockResolvedValue({
        provider,
        usedSlug: 'anthropic',
      } as never);
      vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });
    }

    const ENDINGS: Array<{ code: string; arrange: () => void }> = [
      {
        code: 'input_blocked',
        arrange: () => {
          vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
            makeAgent({ inputGuardMode: 'block' }) as never
          );
          vi.mocked(scanForInjection).mockReturnValueOnce({
            flagged: true,
            patterns: ['system_override'],
          });
          answering(REPLY);
        },
      },
      {
        code: 'tool_loop_cap',
        arrange: () => answering(TOOL_CALL),
      },
      {
        code: 'budget_exceeded',
        arrange: () => {
          // Within budget before the turn, over it at the re-check between tool calls.
          let checks = 0;
          vi.mocked(checkBudget).mockImplementation(() =>
            Promise.resolve(
              ++checks === 1
                ? { withinBudget: true, spent: 5, limit: 10, remaining: 5 }
                : { withinBudget: false, spent: 11, limit: 10, remaining: -1 }
            )
          );
          answering(TOOL_CALL);
        },
      },
      {
        code: 'output_blocked',
        arrange: () => {
          vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
            makeAgent({ outputGuardMode: 'block' }) as never
          );
          vi.mocked(scanOutput).mockResolvedValue({
            flagged: true,
            topicMatches: ['forbidden-topic'],
            builtInMatches: [],
          });
          answering(REPLY);
        },
      },
      {
        code: 'citation_required',
        arrange: () => {
          vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
            makeAgent({ citationGuardMode: 'block' }) as never
          );
          vi.mocked(scanCitations).mockReturnValue({
            flagged: true,
            underCited: true,
            hallucinatedMarkers: [],
          });
          answering(REPLY);
        },
      },
    ];

    const QUESTION = 'Can you look that up for me?';
    const isMarker = (r: StoredRow) =>
      r.role === 'assistant' && (r.metadata as { error?: unknown } | null)?.error === true;
    /** The conversation as a reload reads it: its rows, oldest first. */
    const reload = (rows: StoredRow[]) =>
      rows
        .filter((r) => r.conversationId === 'conv-1')
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    it.each(ENDINGS)(
      'saves one error reply after the question when the turn ends on $code',
      async ({ code, arrange }) => {
        const { rows } = conversationStore();
        arrange();

        const events = await turn(QUESTION);
        expect(errorOf(events)?.code).toBe(code);

        const saved = reload(rows);
        const question = saved.findIndex((r) => r.role === 'user' && r.content === QUESTION);
        expect(question).toBeGreaterThanOrEqual(0);
        const markers = saved.filter(isMarker);
        expect(markers).toHaveLength(1);
        expect(saved.at(-1)).toBe(markers[0]);
        expect(saved.indexOf(markers[0])).toBeGreaterThan(question);
        expect(markers[0].metadata).toMatchObject({ error: true, errorCode: code });
        expect(markers[0].content).toBe(
          '[An error occurred and the response could not be completed.]'
        );
        // A blocked reply is never saved, in the marker or anywhere else.
        expect(JSON.stringify(saved)).not.toContain(BLOCKED_REPLY);
      }
    );

    it.each(ENDINGS)(
      'has saved it before the error reaches a reader that stops there ($code)',
      async ({ code, arrange }) => {
        const { rows } = conversationStore();
        arrange();

        const stream = streamChat({ ...baseRequest, conversationId: 'conv-1', message: QUESTION });
        let seen: string | undefined;
        for await (const event of stream as AsyncGenerator<Event>) {
          if (event.type === 'error') {
            seen = event.code;
            break;
          }
        }

        expect(seen).toBe(code);
        expect(
          reload(rows)
            .filter(isMarker)
            .map((r) => r.metadata)
        ).toEqual([expect.objectContaining({ error: true, errorCode: code })]);
      }
    );

    it('sends the budget_exceeded webhook when the budget runs out between tool calls', async () => {
      conversationStore();
      ENDINGS.find((e) => e.code === 'budget_exceeded')!.arrange();

      expect(errorOf(await turn(QUESTION))?.code).toBe('budget_exceeded');
      await vi.waitFor(() =>
        expect(dispatchWebhookEvent).toHaveBeenCalledWith(
          'budget_exceeded',
          expect.objectContaining({
            agentId: 'agent-1',
            conversationId: 'conv-1',
            usedUsd: 11,
            limitUsd: 10,
            cap: 'agent',
          })
        )
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Attachment preparation (§129)
// ---------------------------------------------------------------------------

describe('attachment preparation (§129)', () => {
  const DEFAULT_SETTINGS = {
    inputGuardMode: 'log_only',
    outputGuardMode: 'log_only',
    citationGuardMode: 'log_only',
  };
  const EMAIL = 'priya.sharma@example.com';

  const photo = makeAttachment('photo.png', 'image/png', TINY_PNG);
  const scan = makeAttachment('scan.pdf', 'application/pdf', makePdf([null]));
  const invoice = makeAttachment(
    'invoice.pdf',
    'application/pdf',
    makePdf([[`Please contact ${EMAIL} about the invoice raised last week for the order.`]])
  );
  const letter = makeAttachment(
    'letter.docx',
    DOCX_MEDIA_TYPE,
    makeDocx(['Dear customer thanks for your order'])
  );
  const notes = makeAttachment('notes.txt', 'text/plain', Buffer.from('Plain notes.'));

  /** The install's privacy mode, read by the real stage the handler asks. */
  function privacyMode(mode: string): void {
    vi.mocked(getOrchestrationSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      privacyMode: mode,
      privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
      privacyProtectLocalProviders: false,
      privacyEmbeddingsPolicy: 'allow',
      privacyConfidentialPersonal: 'allow',
      privacyConfidentialCommercial: 'allow',
    } as never);
  }

  function arrange() {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
      makeAgent({ enableImageInput: true, enableDocumentInput: true }) as never
    );
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue({
      imageInputGloballyEnabled: true,
      documentInputGloballyEnabled: true,
    } as never);
    vi.mocked(assertModelSupportsAttachments).mockResolvedValue(undefined);
    const provider = mockProvider([
      [
        { type: 'text', content: 'Read them.' },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, finishReason: 'stop' },
      ],
    ]);
    vi.mocked(getProviderWithFallbacks).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    } as never);
    return provider;
  }

  const errors = (events: unknown[]) =>
    events.filter((e) => (e as { type: string }).type === 'error') as Array<{
      type: 'error';
      code: string;
      message: string;
    }>;

  /** The messages the provider was sent on its first call. */
  const sentMessages = (provider: ReturnType<typeof mockProvider>) =>
    (provider.chatStream.mock.calls[0] as unknown as unknown[][])[0] as Array<{
      role: string;
      content: string | Array<{ type: string; text?: string }>;
    }>;

  afterEach(() => {
    vi.mocked(getOrchestrationSettings).mockImplementation(async () => DEFAULT_SETTINGS as never);
    vi.mocked(assertModelSupportsAttachments).mockReset();
    vi.mocked(isLocalProvider).mockImplementation(async () => false);
  });

  describe.each(['pseudonymise', 'redact', 'block'])('under %s', (mode) => {
    it('ends a turn carrying a file nothing can read with one error naming it, before anything is saved or sent', async () => {
      privacyMode(mode);
      const provider = arrange();

      const events = await collect(streamChat({ ...baseRequest, attachments: [notes, photo] }));

      expect(events).toEqual([
        {
          type: 'error',
          code: 'ATTACHMENT_UNREADABLE',
          message:
            '"photo.png" could not be checked for personal details, so your message was not sent.',
        },
      ]);
      expect(prisma.aiConversation.create).not.toHaveBeenCalled();
      expect(prisma.aiMessage.create).not.toHaveBeenCalled();
      expect(getProviderWithFallbacks).not.toHaveBeenCalled();
      expect(provider.chatStream).not.toHaveBeenCalled();
      expect(assertModelSupportsAttachments).not.toHaveBeenCalled();
      expect(logCost).not.toHaveBeenCalled();
    });

    it('names every unreadable file, in upload order, and saves nothing on an existing conversation either', async () => {
      privacyMode(mode);
      const provider = arrange();
      vi.mocked(prisma.aiConversation.findFirst).mockResolvedValue(makeConversation() as never);

      const events = await collect(
        streamChat({
          ...baseRequest,
          conversationId: 'conv-1',
          attachments: [photo, invoice, scan],
        })
      );

      expect(errors(events)).toEqual([
        {
          type: 'error',
          code: 'ATTACHMENT_UNREADABLE',
          message:
            '"photo.png" and "scan.pdf" could not be checked for personal details, so your message was not sent.',
        },
      ]);
      expect(events).toHaveLength(1);
      expect(prisma.aiMessage.create).not.toHaveBeenCalled();
      expect(prisma.aiConversation.update).not.toHaveBeenCalled();
      expect(provider.chatStream).not.toHaveBeenCalled();
    });

    it('sends a PDF with a text layer as text, so the model is not asked for the documents capability', async () => {
      privacyMode(mode);
      const provider = arrange();

      const events = await collect(streamChat({ ...baseRequest, attachments: [invoice, letter] }));

      expect(errors(events)).toEqual([]);
      expect(assertModelSupportsAttachments).not.toHaveBeenCalled();
      // No file went, so no vision cost row either.
      expect(logCost).not.toHaveBeenCalledWith(
        expect.objectContaining({ operation: CostOperation.VISION })
      );
      const user = sentMessages(provider).at(-1);
      expect(user?.role).toBe('user');
      const parts = user?.content as Array<{ type: string; text?: string }>;
      expect(parts.map((p) => p.type)).toEqual(['text', 'text', 'text']);
      expect(parts[0].text).toBe('Hello there');
      expect(parts[1].text).toContain('[Document: invoice.pdf]');
      expect(parts[1].text).toContain(EMAIL);
      expect(parts[2].text).toContain('[Document: letter.docx]');
      expect(parts[2].text).toContain('Dear customer thanks for your order');
    });

    it('saves the typed message only: nothing read from a file is stored', async () => {
      privacyMode(mode);
      arrange();

      await collect(streamChat({ ...baseRequest, attachments: [invoice] }));

      const userRows = vi
        .mocked(prisma.aiMessage.create)
        .mock.calls.map(([args]) => (args as { data: Record<string, unknown> }).data)
        .filter((d) => d.role === 'user');
      expect(userRows).toHaveLength(1);
      expect(userRows[0].content).toBe('Hello there');
      expect(JSON.stringify(vi.mocked(prisma.aiMessage.create).mock.calls)).not.toContain(EMAIL);
    });
  });

  describe("the agent's sendUncheckedAttachments switch (t-1259)", () => {
    it('sends a file nothing can read as uploaded under pseudonymise when the agent has it on', async () => {
      privacyMode('pseudonymise');
      const provider = arrange();
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({
          enableImageInput: true,
          enableDocumentInput: true,
          sendUncheckedAttachments: true,
        }) as never
      );

      const events = await collect(streamChat({ ...baseRequest, attachments: [scan] }));

      expect(errors(events)).toEqual([]);
      const parts = sentMessages(provider).at(-1)?.content as Array<{ type: string }>;
      expect(parts.map((p) => p.type)).toEqual(['text', 'document']);
    });

    it('still ends the turn naming the file when the agent has it off', async () => {
      privacyMode('pseudonymise');
      const provider = arrange();
      vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
        makeAgent({
          enableImageInput: true,
          enableDocumentInput: true,
          sendUncheckedAttachments: false,
        }) as never
      );

      const events = await collect(streamChat({ ...baseRequest, attachments: [scan] }));

      expect(errors(events)).toEqual([
        {
          type: 'error',
          code: 'ATTACHMENT_UNREADABLE',
          message:
            '"scan.pdf" could not be checked for personal details, so your message was not sent.',
        },
      ]);
      expect(provider.chatStream).not.toHaveBeenCalled();
    });
  });

  describe('a provider the stage skips', () => {
    it('sends an image as uploaded under pseudonymise and asks the model for vision', async () => {
      privacyMode('pseudonymise');
      const provider = arrange();
      vi.mocked(isLocalProvider).mockImplementation(async () => true);

      const events = await collect(streamChat({ ...baseRequest, attachments: [photo] }));

      expect(errors(events)).toEqual([]);
      expect(assertModelSupportsAttachments).toHaveBeenCalledWith('anthropic', expect.any(String), [
        'vision',
      ]);
      const parts = sentMessages(provider).at(-1)?.content as Array<{ type: string }>;
      expect(parts.map((p) => p.type)).toEqual(['text', 'image']);
    });
  });

  describe.each(['off', 'detect'])('under %s', (mode) => {
    it('sends images and PDFs as files, asking the model for exactly what the files need', async () => {
      privacyMode(mode);
      const provider = arrange();

      const events = await collect(
        streamChat({ ...baseRequest, attachments: [photo, invoice, notes] })
      );

      expect(errors(events)).toEqual([]);
      expect(assertModelSupportsAttachments).toHaveBeenCalledTimes(1);
      expect(vi.mocked(assertModelSupportsAttachments).mock.calls[0][2]).toEqual([
        'vision',
        'documents',
      ]);
      const parts = sentMessages(provider).at(-1)?.content as Array<{
        type: string;
        text?: string;
      }>;
      expect(parts.map((p) => p.type)).toEqual(['text', 'image', 'document', 'text']);
      expect(parts[3].text).toBe('[Document: notes.txt]\nPlain notes.');
    });

    it('does not ask for vision or documents for a turn whose files all go as text', async () => {
      privacyMode(mode);
      arrange();

      await collect(streamChat({ ...baseRequest, attachments: [notes, letter] }));

      expect(assertModelSupportsAttachments).not.toHaveBeenCalled();
    });

    it('counts only what is sent as a file in the vision cost row', async () => {
      privacyMode(mode);
      arrange();
      const secondPhoto = makeAttachment('second.png', 'image/png', TINY_PNG);

      await collect(
        streamChat({
          ...baseRequest,
          attachments: [photo, secondPhoto, invoice, letter, notes],
        })
      );

      const visionRows = vi
        .mocked(logCost)
        .mock.calls.filter(([row]) => row.operation === CostOperation.VISION);
      expect(visionRows).toHaveLength(1);
      // The DOCX and the text file went as text: not counted.
      expect(visionRows[0][0]).toMatchObject({ imageCount: 2, pdfCount: 1 });
    });

    it('logs no vision cost row for a turn whose files all go as text', async () => {
      privacyMode(mode);
      arrange();

      await collect(streamChat({ ...baseRequest, attachments: [letter, notes] }));

      expect(logCost).not.toHaveBeenCalledWith(
        expect.objectContaining({ operation: CostOperation.VISION })
      );
    });
  });

  it('reads attachments with the policy of the provider the agent uses', async () => {
    privacyMode('block');
    arrange();
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(
      makeAgent({ enableImageInput: true, provider: 'ollama-local' }) as never
    );
    vi.mocked(isLocalProvider).mockImplementation(async (slug) => slug === 'ollama-local');

    const events = await collect(streamChat({ ...baseRequest, attachments: [photo] }));

    // A local provider the layer skips: the image is not refused.
    expect(errors(events)).toEqual([]);
  });

  it('does not prepare attachments for a turn with none', async () => {
    privacyMode('block');
    const provider = arrange();

    const events = await collect(streamChat(baseRequest));

    expect(errors(events)).toEqual([]);
    expect(sentMessages(provider).at(-1)).toEqual({ role: 'user', content: 'Hello there' });
  });
});

const { BaseCapability } = await import('@/lib/orchestration/capabilities/base-capability');
const { z } = await import('zod');

describe("a capability's stored result (t-1265)", () => {
  /** What the tool returns: personal data the model needs now. */
  const FULL = { success: true, data: { name: 'Ada Lovelace', email: 'ada@example.com' } };
  /** The form the capability declares for the saved conversation. */
  const STORED = { success: true, data: { name: '<redacted>', email: '<redacted>' } };

  class PlainLookup extends BaseCapability<Record<string, unknown>, unknown> {
    readonly slug = 'lookup_order';
    readonly functionDefinition = { name: 'lookup_order', description: '', parameters: {} };
    protected readonly schema = z.record(z.string(), z.unknown());
    async execute() {
      return this.success({});
    }
  }

  class PersonLookup extends PlainLookup {
    storedResult(_args: Record<string, unknown>, result: { success: boolean }): unknown {
      return result.success ? STORED : result;
    }
  }

  class ThrowingLookup extends PlainLookup {
    storedResult(): unknown {
      throw new Error('boom');
    }
  }

  class UndefinedLookup extends PlainLookup {
    storedResult(): unknown {
      return undefined;
    }
  }

  class BigIntLookup extends PlainLookup {
    storedResult(): unknown {
      return { success: true, data: { total: BigInt(1) } };
    }
  }

  function useHandler(handler: InstanceType<typeof PlainLookup>) {
    vi.mocked(capabilityDispatcher.getHandler).mockImplementation((slug: string) =>
      slug === 'lookup_order' ? handler : undefined
    );
  }

  beforeEach(() => {
    // An earlier suite leaves `buildContext` gated on a promise it never
    // settles; a turn with a context would wait on it forever.
    (buildContext as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.mocked(capabilityDispatcher.getHandler).mockReturnValue(undefined);
  });

  function providerCalling(toolCalls: Array<{ id: string; name: string }>) {
    return mockProvider([
      [
        ...toolCalls.map((tc) => ({
          type: 'tool_call',
          toolCall: { id: tc.id, name: tc.name, arguments: { orderId: 'o-1' } },
        })),
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Found it.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
  }

  async function runTurn(
    toolCalls: Array<{ id: string; name: string }>,
    request: Record<string, unknown> = baseRequest
  ) {
    const provider = providerCalling(toolCalls);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider,
      usedSlug: 'anthropic',
    });
    const events = (await collect(streamChat(request as never))) as Array<Record<string, unknown>>;
    const toolRows = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data)
      .filter((d) => d.role === 'tool');
    const resultLogs = (prisma.aiEvaluationLog.create as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data)
      .filter((d) => d.eventType === 'capability_result');
    return { provider, events, toolRows, resultLogs };
  }

  const evalRequest = { ...baseRequest, contextType: 'evaluation', contextId: 'eval-123' };

  it('stores the result unchanged, byte for byte, when the capability declares no form', async () => {
    useHandler(new PlainLookup());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue(FULL);

    const { toolRows, resultLogs } = await runTurn(
      [{ id: 'tc1', name: 'lookup_order' }],
      evalRequest
    );

    expect(toolRows).toHaveLength(1);
    expect(toolRows[0].content).toBe(JSON.stringify(FULL));
    expect((toolRows[0].metadata as { result: unknown }).result).toEqual(FULL);
    expect(resultLogs).toHaveLength(1);
    expect(resultLogs[0].outputData).toEqual(FULL);
  });

  it('stores only the declared form, while the model, the event and the trace get the full result', async () => {
    useHandler(new PersonLookup());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue(FULL);

    const { provider, events, toolRows, resultLogs } = await runTurn(
      [{ id: 'tc1', name: 'lookup_order' }],
      { ...evalRequest, includeTrace: true }
    );

    // The saved conversation and the evaluation log hold the stored form.
    expect(toolRows[0].content).toBe(JSON.stringify(STORED));
    expect((toolRows[0].metadata as { result: unknown }).result).toEqual(STORED);
    expect(resultLogs[0].outputData).toEqual(STORED);

    // The model's next call in this turn gets the full result.
    const secondCall = (provider.chatStream as ReturnType<typeof vi.fn>).mock
      .calls[1]?.[0] as Array<{
      role: string;
      content: string;
    }>;
    const toolMessage = secondCall.find((m) => m.role === 'tool');
    expect(toolMessage?.content).toBe(JSON.stringify(FULL));

    // The live event carries the full result.
    const resultEvent = events.find((e) => e.type === 'capability_result');
    expect(resultEvent?.result).toEqual(FULL);
  });

  it('applies the declared form on the parallel path', async () => {
    useHandler(new PersonLookup());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue(FULL);

    const { provider, events, toolRows, resultLogs } = await runTurn(
      [
        { id: 'tc1', name: 'lookup_order' },
        { id: 'tc2', name: 'lookup_order' },
      ],
      evalRequest
    );

    expect(toolRows).toHaveLength(2);
    for (const row of toolRows) {
      expect(row.content).toBe(JSON.stringify(STORED));
      expect((row.metadata as { result: unknown }).result).toEqual(STORED);
    }
    expect(resultLogs.map((l) => l.outputData)).toEqual([STORED, STORED]);

    const secondCall = (provider.chatStream as ReturnType<typeof vi.fn>).mock
      .calls[1]?.[0] as Array<{
      role: string;
      content: string;
    }>;
    const toolMessages = secondCall.filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.content)).toEqual([
      JSON.stringify(FULL),
      JSON.stringify(FULL),
    ]);

    const batch = events.find((e) => e.type === 'capability_results') as {
      results: Array<{ result: unknown }>;
    };
    expect(batch.results.map((r) => r.result)).toEqual([FULL, FULL]);
  });

  it('applies the hook to a refused call on the single and parallel paths', async () => {
    // A refusal carries no data, but the hook still sees what is stored, so a
    // capability's stored form holds for every row it appears on.
    const seen: unknown[] = [];
    class Recording extends PlainLookup {
      storedResult(_args: Record<string, unknown>, result: unknown): unknown {
        seen.push(result);
        return { stored: true };
      }
    }
    useHandler(new Recording());
    vi.mocked(getCapabilityDefinitions).mockResolvedValue([
      { name: 'search', description: '', parameters: {} },
    ]);

    const single = await runTurn([{ id: 'tc1', name: 'lookup_order' }], evalRequest);
    expect(single.toolRows[0].content).toBe(JSON.stringify({ stored: true }));
    expect(single.resultLogs[0].outputData).toEqual({ stored: true });

    vi.mocked(prisma.aiMessage.create).mockClear();
    vi.mocked(prisma.aiEvaluationLog.create).mockClear();
    const parallel = await runTurn(
      [
        { id: 'tc1', name: 'lookup_order' },
        { id: 'tc2', name: 'lookup_order' },
      ],
      evalRequest
    );
    expect(parallel.toolRows.map((r) => r.content)).toEqual([
      JSON.stringify({ stored: true }),
      JSON.stringify({ stored: true }),
    ]);

    expect(seen).toHaveLength(3);
    for (const r of seen) {
      expect(r).toMatchObject({ success: false, error: { code: 'tool_not_advertised' } });
    }
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('applies the hook to an execution error', async () => {
    useHandler(new PersonLookup());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('down')
    );

    const { toolRows } = await runTurn([{ id: 'tc1', name: 'lookup_order' }]);

    // PersonLookup passes failures through unchanged.
    expect(JSON.parse(toolRows[0].content as string)).toMatchObject({
      success: false,
      error: { code: 'execution_error' },
    });
  });

  it('stores a placeholder, never the full result, when the hook throws', async () => {
    useHandler(new ThrowingLookup());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue(FULL);

    const { toolRows, resultLogs } = await runTurn(
      [{ id: 'tc1', name: 'lookup_order' }],
      evalRequest
    );

    expect(toolRows[0].content).not.toContain('ada@example.com');
    expect(JSON.parse(toolRows[0].content as string)).toEqual({
      success: true,
      data: '<redacted: stored-result-failed>',
    });
    expect(JSON.stringify(resultLogs[0].outputData)).not.toContain('ada@example.com');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('storedResult failed'),
      expect.objectContaining({ capabilitySlug: 'lookup_order', error: 'boom' })
    );
  });

  it.each([
    ['undefined', () => new UndefinedLookup()],
    ['a value JSON cannot serialise', () => new BigIntLookup()],
  ])('stores a placeholder when the hook returns %s', async (_label, make) => {
    useHandler(make());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue(FULL);

    const { toolRows, resultLogs } = await runTurn(
      [{ id: 'tc1', name: 'lookup_order' }],
      evalRequest
    );

    // The turn still saves the row: the bad return never reaches a persist site.
    expect(JSON.parse(toolRows[0].content as string)).toEqual({
      success: true,
      data: '<redacted: stored-result-failed>',
    });
    expect(resultLogs[0].outputData).toEqual({
      success: true,
      data: '<redacted: stored-result-failed>',
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('storedResult failed'),
      expect.objectContaining({ capabilitySlug: 'lookup_order' })
    );
  });

  it("gives a later turn's history the stored form", async () => {
    useHandler(new PersonLookup());
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue(FULL);
    const first = await runTurn([{ id: 'tc1', name: 'lookup_order' }]);

    // The next turn reads back what the first one saved.
    const assistantRow = (prisma.aiMessage.create as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => (c[0] as { data: Record<string, unknown> }).data)
      .find((d) => d.role === 'assistant');
    (prisma.aiConversation.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      makeConversation({ id: 'conv-1' })
    );
    // Newest first, as the handler reads them.
    const history = [
      { id: 'h1', role: 'user', content: 'Hello there', metadata: null, createdAt: new Date() },
      {
        id: 'h2',
        role: 'assistant',
        content: '',
        metadata: {
          toolCalls: [{ id: 'tc1', name: 'lookup_order', arguments: { orderId: 'o-1' } }],
        },
        createdAt: new Date(),
      },
      {
        id: 'h3',
        role: 'tool',
        content: first.toolRows[0].content,
        toolCallId: 'tc1',
        metadata: first.toolRows[0].metadata,
        createdAt: new Date(),
      },
      {
        id: 'h4',
        role: 'assistant',
        content: assistantRow?.content ?? 'Found it.',
        metadata: null,
        createdAt: new Date(),
      },
    ];
    (prisma.aiMessage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      [...history].reverse()
    );

    const next = mockProvider([
      [
        { type: 'text', content: 'Anything else?' },
        { type: 'done', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'stop' },
      ],
    ]);
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: next,
      usedSlug: 'anthropic',
    });
    await collect(streamChat({ ...baseRequest, conversationId: 'conv-1' }));

    const sent = (next.chatStream as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Array<{
      role: string;
      content: string;
    }>;
    const historyTool = sent.find((m) => m.role === 'tool');
    expect(historyTool?.content).toBe(JSON.stringify(STORED));
    expect(sent.some((m) => String(m.content).includes('ada@example.com'))).toBe(false);
  });
});

describe('the person a turn is for, handed to dispatch (t-1266)', () => {
  beforeEach(() => {
    // See the note in the stored-result suite above.
    (buildContext as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  });

  function providerCallingRunWorkflow() {
    return mockProvider([
      [
        {
          type: 'tool_call',
          toolCall: { id: 'tc1', name: 'run_workflow', arguments: { workflowSlug: 'refund-flow' } },
        },
        { type: 'done', usage: { inputTokens: 10, outputTokens: 2 }, finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: 'Started.' },
        { type: 'done', usage: { inputTokens: 12, outputTokens: 3 }, finishReason: 'stop' },
      ],
    ]);
  }

  it('sets toolNarrowing to the turn’s person and agent, so a workflow it starts is narrowed for them', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerCallingRunWorkflow(),
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    await collect(
      streamChat({
        ...baseRequest,
        contextType: 'order',
        contextId: 'o-9',
        scope: { module: 'billing' },
      })
    );

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'run_workflow',
      { workflowSlug: 'refund-flow' },
      expect.objectContaining({
        toolNarrowing: {
          userId: 'u1',
          conversationId: 'conv-1',
          contextType: 'order',
          contextId: 'o-9',
          scope: { module: 'billing' },
          startedBy: { agentId: 'agent-1', agentSlug: 'helper' },
        },
      })
    );
  });

  it('marks an embed visitor as one', async () => {
    (getProviderWithFallbacks as ReturnType<typeof vi.fn>).mockResolvedValue({
      provider: providerCallingRunWorkflow(),
      usedSlug: 'anthropic',
    });
    (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {},
    });

    await collect(streamChat({ ...baseRequest, userId: 'embed_abc123' }));

    const dispatchCtx = (capabilityDispatcher.dispatch as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[2] as { toolNarrowing?: Record<string, unknown> };
    expect(dispatchCtx.toolNarrowing).toMatchObject({
      userId: 'embed_abc123',
      embedVisitorId: 'embed_abc123',
    });
  });
});
