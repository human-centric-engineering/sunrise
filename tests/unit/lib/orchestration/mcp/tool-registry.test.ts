import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: {
    mcpExposedTool: {
      findMany: vi.fn(),
    },
    aiAgent: {
      findFirst: vi.fn(),
    },
    aiAgentCapability: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/orchestration/capabilities/dispatcher', () => ({
  capabilityDispatcher: {
    dispatch: vi.fn(),
    getHandler: vi.fn(),
  },
}));

vi.mock('@/lib/validations/orchestration', () => ({
  capabilityFunctionDefinitionSchema: {
    safeParse: vi.fn(),
  },
}));

// `callMcpTool` warms the capability registry before dispatching (without it,
// a process that has only ever served MCP has an empty in-memory registry and
// every tool call fails with `Unknown capability`). Mock it as the collaborator
// it is — importing the real one would drag every built-in capability, and
// through `run_workflow` the whole engine-executor graph, into this unit test.
vi.mock('@/lib/orchestration/capabilities/registry', () => ({
  registerBuiltInCapabilities: vi.fn(),
}));

import { prisma } from '@/lib/db/client';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { logger } from '@/lib/logging';
import { capabilityDispatcher } from '@/lib/orchestration/capabilities/dispatcher';
import { registerBuiltInCapabilities } from '@/lib/orchestration/capabilities/registry';
import { capabilityFunctionDefinitionSchema } from '@/lib/validations/orchestration';
import {
  listMcpTools,
  callMcpTool,
  clearMcpToolCache,
  toolArgumentsAuditable,
} from '@/lib/orchestration/mcp/tool-registry';
import type { McpContentBlock } from '@/types/mcp';

/**
 * Narrow a content block to text so assertions like `.text` are sound under
 * the new discriminated-union shape. Throws clearly when the wrong block
 * type was returned.
 */
function asText(block: McpContentBlock): string {
  if (block.type !== 'text') {
    throw new Error(`Expected text block, got ${block.type}`);
  }
  return block.text;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCapability(
  overrides: Partial<{
    slug: string;
    isActive: boolean;
    isIdempotent: boolean;
    functionDefinition: unknown;
  }> = {}
) {
  return {
    id: 'cap-1',
    slug: 'search_knowledge',
    isActive: true,
    isIdempotent: false,
    functionDefinition: {
      name: 'search_knowledge',
      description: 'Search the knowledge base',
      parameters: { type: 'object', properties: {} },
    },
    ...overrides,
  };
}

function makeExposedTool(
  overrides: Partial<{
    id: string;
    customName: string | null;
    customDescription: string | null;
    isEnabled: boolean;
    customTitle: string | null;
    readOnlyHint: boolean | null;
    destructiveHint: boolean | null;
    idempotentHint: boolean | null;
    openWorldHint: boolean | null;
    rateLimitPerKey: number | null;
    requiresScope: string | null;
    capability: ReturnType<typeof makeCapability>;
  }> = {}
) {
  return {
    id: 'tool-1',
    capabilityId: 'cap-1',
    isEnabled: true,
    customName: null,
    customDescription: null,
    rateLimitPerKey: null,
    requiresScope: null,
    // MCP 2025-06-18 tool annotation overrides — all null = "inherit / no opinion"
    customTitle: null as string | null,
    readOnlyHint: null as boolean | null,
    destructiveHint: null as boolean | null,
    idempotentHint: null as boolean | null,
    openWorldHint: null as boolean | null,
    capability: makeCapability(),
    ...overrides,
  };
}

function makeSuccessfulParse(name = 'search_knowledge', description = 'Search the knowledge base') {
  return {
    success: true,
    data: {
      name,
      description,
      parameters: { type: 'object', properties: {} },
    },
  };
}

// ---------------------------------------------------------------------------
// listMcpTools
// ---------------------------------------------------------------------------

describe('listMcpTools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
  });

  it('queries mcpExposedTool with isEnabled filter and capability include', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([]);

    await listMcpTools();

    expect(prisma.mcpExposedTool.findMany).toHaveBeenCalledWith({
      where: { isEnabled: true },
      include: { capability: true },
    });
  });

  it('returns an empty array when no tools are found', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([]);

    const result = await listMcpTools();
    expect(result).toEqual([]);
  });

  it('maps enabled active tools to McpToolDefinition shape', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const result = await listMcpTools();

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      slug: 'search_knowledge',
      name: 'search_knowledge',
      description: 'Search the knowledge base',
      inputSchema: { type: 'object', properties: {} },
    });
  });

  it('returns tools in slug code-unit order whatever order the rows arrive in', async () => {
    // An MCP client heads its model requests with this list, so a reorder
    // changes its prompt-cache prefix. `Zeta_tool` sorts before `alpha_tool`
    // by code unit but after it under `localeCompare`, which pins the
    // comparison as collation-independent.
    const tool = (id: string, slug: string) =>
      makeExposedTool({
        id,
        capability: makeCapability({
          slug,
          functionDefinition: { name: slug, description: slug, parameters: {} },
        }),
      });
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      tool('t-1', 'search_knowledge'),
      tool('t-2', 'alpha_tool'),
      tool('t-3', 'Zeta_tool'),
      tool('t-4', 'call_api'),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const result = await listMcpTools();

    expect(result.map((t) => t.slug)).toEqual([
      'Zeta_tool',
      'alpha_tool',
      'call_api',
      'search_knowledge',
    ]);
  });

  it('uses customName when provided', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ customName: 'kb_search' }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const result = await listMcpTools();
    expect(result[0].name).toBe('kb_search');
  });

  it('uses customDescription when provided', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ customDescription: 'Custom description override' }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const result = await listMcpTools();
    expect(result[0].description).toBe('Custom description override');
  });

  it('skips tools whose capability is not active', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ capability: makeCapability({ isActive: false }) }),
    ] as never);

    const result = await listMcpTools();
    expect(result).toHaveLength(0);
    // safeParse should never be called for inactive capabilities
    // test-review:accept clear_then_notcalled — clearAllMocks is in beforeEach (not mid-test); not.toHaveBeenCalled verifies inactive capability skipped safeParse
    expect(capabilityFunctionDefinitionSchema.safeParse).not.toHaveBeenCalled();
  });

  it('skips tools with malformed functionDefinition and warns', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue({
      success: false,
      error: { issues: [] },
    } as never);

    const result = await listMcpTools();
    expect(result).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('malformed functionDefinition'),
      expect.objectContaining({ capabilitySlug: 'search_knowledge' })
    );
  });

  it('caches results on second call within TTL', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([]);

    await listMcpTools();
    await listMcpTools();

    expect(prisma.mcpExposedTool.findMany).toHaveBeenCalledOnce();
  });

  it('re-fetches after clearMcpToolCache', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([]);

    await listMcpTools();
    clearMcpToolCache();
    await listMcpTools();

    expect(prisma.mcpExposedTool.findMany).toHaveBeenCalledTimes(2);
  });

  it('handles multiple tools, filtering out inactive ones', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({
        id: 'tool-1',
        capability: makeCapability({ slug: 'tool_a', isActive: true }),
      }),
      makeExposedTool({
        id: 'tool-2',
        capability: makeCapability({ slug: 'tool_b', isActive: false }),
      }),
      makeExposedTool({
        id: 'tool-3',
        capability: makeCapability({ slug: 'tool_c', isActive: true }),
      }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse)
      .mockReturnValueOnce(makeSuccessfulParse('tool_a', 'Tool A') as never)
      .mockReturnValueOnce(makeSuccessfulParse('tool_c', 'Tool C') as never);

    const result = await listMcpTools();
    expect(result).toHaveLength(2);
    expect(result.map((t) => t.slug)).toEqual(['tool_a', 'tool_c']);
  });

  it('propagates DB errors when findMany rejects', async () => {
    // Arrange: simulate a database failure
    vi.mocked(prisma.mcpExposedTool.findMany).mockRejectedValue(
      new Error('Connection terminated unexpectedly')
    );

    // Act + Assert: the source does not catch DB errors, so it propagates
    await expect(listMcpTools()).rejects.toThrow('Connection terminated unexpectedly');
  });
});

// ---------------------------------------------------------------------------
// listMcpTools — agent-scoped filtering (#381)
// ---------------------------------------------------------------------------

describe('listMcpTools: agent scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
  });

  /** Two active exposed tools with distinct slugs (search_knowledge, send_email). */
  function twoTools(): void {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ capability: makeCapability({ slug: 'search_knowledge' }) }),
      makeExposedTool({
        id: 'tool-2',
        capability: makeCapability({ slug: 'send_email' }),
      }),
    ] as never);
    // safeParse is called per row; return a valid parse each time.
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
  }

  it('does not consult agent bindings for an unscoped call', async () => {
    twoTools();

    const result = await listMcpTools();

    expect(result.map((t) => t.slug)).toEqual(['search_knowledge', 'send_email']);
    expect(prisma.aiAgentCapability.findMany).not.toHaveBeenCalled();
  });

  it('does not consult agent bindings when scopedAgentId is null', async () => {
    twoTools();

    await listMcpTools(null);

    expect(prisma.aiAgentCapability.findMany).not.toHaveBeenCalled();
  });

  it('drops tools explicitly disabled for the scoped agent (list/call parity)', async () => {
    twoTools();
    // `send_email` has an isEnabled=false binding for this agent.
    vi.mocked(prisma.aiAgentCapability.findMany).mockResolvedValue([
      { capability: { slug: 'send_email' } },
    ] as never);

    const result = await listMcpTools('agent-42');

    expect(result.map((t) => t.slug)).toEqual(['search_knowledge']);
    // Queries only the explicit-disable rows for that agent (default-allow).
    expect(prisma.aiAgentCapability.findMany).toHaveBeenCalledWith({
      where: { agentId: 'agent-42', isEnabled: false },
      select: { capability: { select: { slug: true } } },
    });
  });

  it('returns the full list when the scoped agent has no disable bindings (default-allow)', async () => {
    twoTools();
    vi.mocked(prisma.aiAgentCapability.findMany).mockResolvedValue([] as never);

    const result = await listMcpTools('agent-42');

    expect(result.map((t) => t.slug)).toEqual(['search_knowledge', 'send_email']);
  });
});

// ---------------------------------------------------------------------------
// callMcpTool
// ---------------------------------------------------------------------------

describe('callMcpTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
  });

  it('returns isError=true for an unknown tool name', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([]);

    const result = await callMcpTool('nonexistent_tool', {}, { userId: 'user-1' });

    // test-review:accept tobe_true — boolean field isError on McpToolCallResult; structural assertion on MCP error contract
    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('Unknown tool');
  });

  it('returns isError=true when mcp-system agent is not found', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ customName: 'search_knowledge' }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(null);

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    // test-review:accept tobe_true — boolean field isError on McpToolCallResult; structural assertion on MCP error contract
    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('MCP system agent');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('mcp-system agent not found')
    );
  });

  it('dispatches to capabilityDispatcher with correct context on success', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-42' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { answer: 'result' },
    });

    const result = await callMcpTool('search_knowledge', { query: 'test' }, { userId: 'user-1' });

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge',
      { query: 'test' },
      { userId: 'user-1', agentId: 'agent-42' }
    );
    expect(result.isError).toBeUndefined();
    expect(asText(result.content[0])).toContain('answer');
  });

  it('warms the capability registry BEFORE dispatching', async () => {
    // On a process that has only ever served MCP — no chat or workflow request
    // yet — the in-memory registry is empty, so every tool call fails with
    // `Unknown capability`, built-ins included. `tools/list` still works
    // (it reads McpExposedTool rows from the DB), so discovery and dispatch
    // disagree. The chat and workflow dispatch paths already warm the registry;
    // this one did not.
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-42' } as never);

    const callOrder: string[] = [];
    vi.mocked(registerBuiltInCapabilities).mockImplementation(() => {
      callOrder.push('register');
    });
    vi.mocked(capabilityDispatcher.dispatch).mockImplementation(async () => {
      callOrder.push('dispatch');
      return { success: true, data: {} };
    });

    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    // Order is the whole point — warming after dispatch would fix nothing.
    expect(callOrder).toEqual(['register', 'dispatch']);
  });

  it('serializes result data as JSON in content block', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data: { key: 'value', count: 42 },
    });

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    const parsed = JSON.parse(asText(result.content[0]));
    expect(parsed).toEqual({ key: 'value', count: 42 });
  });

  it('returns isError=true when dispatcher fails', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: false,
      error: { code: 'EXECUTION_FAILED', message: 'Something broke' },
    });

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    // test-review:accept tobe_true — boolean field isError on McpToolCallResult; structural assertion on MCP error contract
    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toBe('Something broke');
  });

  it('uses fallback message when dispatcher error has no message', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: false,
    });

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    // test-review:accept tobe_true — boolean field isError on McpToolCallResult; structural assertion on MCP error contract
    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toBe('Tool execution failed');
  });

  it('catches dispatcher exceptions and returns MCP error content', async () => {
    // Arrange: dispatcher throws instead of returning a failure result
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockRejectedValue(
      new Error('Dispatcher internal error')
    );

    // Act: callMcpTool catches the throw and returns an error content block
    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });
    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toBe('Tool execution failed unexpectedly');
  });

  it('passes empty object when args is undefined', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await callMcpTool('search_knowledge', undefined, { userId: 'user-1' });

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge',
      {},
      expect.any(Object)
    );
  });

  it('caches the agent ID after first successful lookup (without clearing cache)', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-cached' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    // Two calls without clearing cache — agent lookup should fire only once
    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });
    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(prisma.aiAgent.findFirst).toHaveBeenCalledOnce();
  });

  it('caches the agent ID per org — org B never inherits org A’s mcp-system (§107 t-708)', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst)
      .mockResolvedValueOnce({ id: 'agent-org-a' } as never)
      .mockResolvedValueOnce({ id: 'agent-org-b' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await runAsOrg('org_a', () => callMcpTool('search_knowledge', {}, { userId: 'user-1' }));
    await runAsOrg('org_b', () => callMcpTool('search_knowledge', {}, { userId: 'user-1' }));
    await runAsOrg('org_a', () => callMcpTool('search_knowledge', {}, { userId: 'user-1' }));

    // One lookup per org, and each org dispatches under its own agent.
    expect(prisma.aiAgent.findFirst).toHaveBeenCalledTimes(2);
    const agentIds = vi
      .mocked(capabilityDispatcher.dispatch)
      .mock.calls.map((c) => (c[2] as { agentId: string }).agentId);
    expect(agentIds).toEqual(['agent-org-a', 'agent-org-b', 'agent-org-a']);
  });

  it('refuses the system scope, whose slug lookup matches every org (§108 t-712)', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    // Under `runAsSystem` the bypass makes this `findFirst` return whichever
    // org's mcp-system agent the planner reaches first. Caching that under a
    // shared key would hand every later system-scoped call an arbitrary org's
    // agent — so the lookup refuses before it runs.
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-some-org' } as never);

    await expect(
      runAsSystem('test: a caller that forgot to enter an org', () =>
        callMcpTool('search_knowledge', {}, { userId: 'user-1' })
      )
    ).rejects.toThrow(/system scope/);

    expect(prisma.aiAgent.findFirst).not.toHaveBeenCalled();
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('clearMcpToolCache resets the cached agent ID', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });
    clearMcpToolCache();

    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(prisma.aiAgent.findFirst).toHaveBeenCalledTimes(2);
  });

  it('resolves agent by slug mcp-system', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-sys' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });

    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(prisma.aiAgent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slug: 'mcp-system', isSystem: true } })
    );
  });
});

// ---------------------------------------------------------------------------
// callMcpTool: scoped agent + scope carrier (issue #375)
// ---------------------------------------------------------------------------

describe('callMcpTool: scoped agent resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: {} });
  });

  it("dispatches under the key's scopedAgentId when bound, without a mcp-system lookup", async () => {
    // A scoped key must run its tool calls under its own agent so cost/budget
    // and knowledge-base grants resolve to that agent — matching the resources
    // path. The mcp-system fallback must NOT be consulted.
    await callMcpTool(
      'search_knowledge',
      { query: 'x' },
      {
        userId: 'user-1',
        scopedAgentId: 'agent-scoped',
      }
    );

    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge',
      { query: 'x' },
      { userId: 'user-1', agentId: 'agent-scoped' }
    );
    expect(prisma.aiAgent.findFirst).not.toHaveBeenCalled();
  });

  it('falls back to the mcp-system agent when scopedAgentId is null', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-sys' } as never);

    await callMcpTool('search_knowledge', {}, { userId: 'user-1', scopedAgentId: null });

    expect(prisma.aiAgent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slug: 'mcp-system', isSystem: true } })
    );
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge',
      {},
      { userId: 'user-1', agentId: 'agent-sys' }
    );
  });

  it('threads the scope carrier into the dispatch context, marked authoritative', async () => {
    await callMcpTool(
      'search_knowledge',
      {},
      {
        userId: 'user-1',
        scopedAgentId: 'agent-scoped',
        scope: { projectId: 'proj-42' },
      }
    );

    // `McpApiKey.scope` is admin-written and re-validated at auth, so it may
    // bind the arguments of a capability that declared `scopedBy` (#586). The
    // consumer-chat carrier deliberately does NOT carry this flag — see
    // `tests/unit/lib/orchestration/scope-authority.test.ts`.
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledWith(
      'search_knowledge',
      {},
      {
        userId: 'user-1',
        agentId: 'agent-scoped',
        scope: { projectId: 'proj-42' },
        scopeIsAuthoritative: true,
      }
    );
  });

  it('omits the scope key entirely when no scope is supplied (vanilla context unchanged)', async () => {
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-sys' } as never);

    await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    const [, , context] = vi.mocked(capabilityDispatcher.dispatch).mock.calls[0];
    expect(context).not.toHaveProperty('scope');
    expect(context).toEqual({ userId: 'user-1', agentId: 'agent-sys' });
  });
});

// ---------------------------------------------------------------------------
// clearMcpToolCache
// ---------------------------------------------------------------------------

describe('clearMcpToolCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
  });

  it('forces a fresh DB read on the next listMcpTools call', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([]);

    await listMcpTools();
    clearMcpToolCache();
    await listMcpTools();

    expect(prisma.mcpExposedTool.findMany).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Tool annotations (MCP 2025-06-18)
// ---------------------------------------------------------------------------

describe('listMcpTools annotations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
  });

  it('omits the annotations object when no overrides are set and capability is not idempotent', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const tools = await listMcpTools();
    expect(tools[0].annotations).toBeUndefined();
  });

  it('emits annotations when any override is set', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ readOnlyHint: true, customTitle: 'Search KB' }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const tools = await listMcpTools();
    expect(tools[0].annotations).toEqual({
      title: 'Search KB',
      readOnlyHint: true,
    });
  });

  it('inherits idempotentHint from capability.isIdempotent when override is null', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({
        capability: makeCapability({ isIdempotent: true }),
      }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const tools = await listMcpTools();
    expect(tools[0].annotations?.idempotentHint).toBe(true);
  });

  it('row override of idempotentHint:false beats capability default of true', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({
        idempotentHint: false,
        capability: makeCapability({ isIdempotent: true }),
      }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const tools = await listMcpTools();
    expect(tools[0].annotations?.idempotentHint).toBe(false);
  });

  it('emits destructiveHint and openWorldHint when set', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      }),
    ] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );

    const tools = await listMcpTools();
    expect(tools[0].annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Rich tool content blocks (MCP 2025-06-18 image/audio/resource)
// ---------------------------------------------------------------------------

describe('callMcpTool: rich content blocks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-42' } as never);
  });

  function mkPayload(blocks: unknown[]): { contentBlocks: unknown[] } {
    return { contentBlocks: blocks };
  }

  function mockDispatch(data: unknown): void {
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({
      success: true,
      data,
    });
  }

  it('passes through a multi-text payload', async () => {
    mockDispatch(
      mkPayload([
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ])
    );

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(asText(result.content[0])).toBe('first');
    expect(asText(result.content[1])).toBe('second');
  });

  it('passes through an image block with valid base64', async () => {
    const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    mockDispatch(mkPayload([{ type: 'image', data: tinyPng, mimeType: 'image/png' }]));

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].type).toBe('image');
  });

  it('rejects invalid base64 in image block', async () => {
    mockDispatch(mkPayload([{ type: 'image', data: 'not!base64!', mimeType: 'image/png' }]));

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('invalid base64');
  });

  it('rejects an image block larger than 5 MB', async () => {
    // 6 MB of base64 → ~4.5 MB decoded… use a larger source to clearly exceed.
    const big = 'A'.repeat(7 * 1024 * 1024); // ~5.25 MB decoded
    mockDispatch(mkPayload([{ type: 'image', data: big, mimeType: 'image/png' }]));

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('size limit');
  });

  it('rejects when total payload exceeds 10 MB', async () => {
    // 3 binary blocks of 4 MB each (3 * 4 MB = 12 MB)
    const fourMB = 'A'.repeat(Math.ceil((4 * 1024 * 1024 * 4) / 3)); // ~4 MB decoded
    mockDispatch(
      mkPayload([
        { type: 'image', data: fourMB, mimeType: 'image/png' },
        { type: 'image', data: fourMB, mimeType: 'image/png' },
        { type: 'image', data: fourMB, mimeType: 'image/png' },
      ])
    );

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
  });

  it('rejects more than 50 content blocks', async () => {
    const blocks = Array.from({ length: 51 }, (_, i) => ({
      type: 'text',
      text: `block ${String(i)}`,
    }));
    mockDispatch(mkPayload(blocks));

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('too many');
  });

  it('rejects an embedded resource missing both text and blob', async () => {
    mockDispatch(
      mkPayload([{ type: 'resource', resource: { uri: 'sunrise://x', mimeType: 'text/plain' } }])
    );

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('exactly one');
  });

  it('rejects an embedded resource with both text and blob', async () => {
    mockDispatch(
      mkPayload([
        {
          type: 'resource',
          resource: {
            uri: 'sunrise://x',
            mimeType: 'text/plain',
            text: 'hello',
            blob: Buffer.from('hi').toString('base64'),
          },
        },
      ])
    );

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
  });

  it('passes through an embedded text resource', async () => {
    mockDispatch(
      mkPayload([
        {
          type: 'resource',
          resource: { uri: 'sunrise://docs/x', mimeType: 'text/markdown', text: '# Title' },
        },
      ])
    );

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].type).toBe('resource');
  });

  it('rejects an unknown content block type', async () => {
    mockDispatch(mkPayload([{ type: 'video', data: 'x', mimeType: 'video/mp4' }]));

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBe(true);
    expect(asText(result.content[0])).toContain('unknown content block type');
  });

  it('does not interpret legacy {} return as a content-block payload', async () => {
    // Legacy capabilities return arbitrary JSON. {contentBlocks} is the new
    // opt-in shape — anything else must round-trip through JSON.stringify.
    mockDispatch({ result: 42 });

    const result = await callMcpTool('search_knowledge', {}, { userId: 'user-1' });

    expect(result.isError).toBeUndefined();
    expect(asText(result.content[0])).toBe('{"result":42}');
  });
});

describe('toolArgumentsAuditable (#1349)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.mocked(registerBuiltInCapabilities).mockReset();
  });

  it('clears a capability that declares no personal data', () => {
    vi.mocked(capabilityDispatcher.getHandler).mockReturnValue({ processesPii: false } as never);

    expect(toolArgumentsAuditable('search_knowledge')).toBe(true);
    expect(capabilityDispatcher.getHandler).toHaveBeenCalledWith('search_knowledge');
  });

  it('does not warm the registry, so a failed app init cannot throw out of an audit write', () => {
    vi.mocked(registerBuiltInCapabilities).mockImplementation(() => {
      throw new Error('app capability init failed');
    });
    vi.mocked(capabilityDispatcher.getHandler).mockReturnValue(undefined);

    expect(toolArgumentsAuditable('search_knowledge')).toBe(false);
    expect(registerBuiltInCapabilities).not.toHaveBeenCalled();
  });

  it('withholds a capability that processes personal data', () => {
    vi.mocked(capabilityDispatcher.getHandler).mockReturnValue({ processesPii: true } as never);

    expect(toolArgumentsAuditable('search_knowledge')).toBe(false);
  });

  it('withholds a slug with no registered handler', () => {
    vi.mocked(capabilityDispatcher.getHandler).mockReturnValue(undefined);

    expect(toolArgumentsAuditable('search_knowledge')).toBe(false);
  });
});

describe('callMcpTool: onResolved (#1349)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
  });

  it('reports the slug a custom name resolved to, before anything runs', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ customName: 'kb' }),
    ] as never);
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue(null);
    const onResolved = vi.fn();

    await callMcpTool('kb', {}, { userId: 'user-1' }, onResolved);

    expect(onResolved).toHaveBeenCalledWith('search_knowledge', null);
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('reports nothing for a name no tool answers to', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([makeExposedTool()] as never);
    const onResolved = vi.fn();

    await callMcpTool('no_such_tool', {}, { userId: 'user-1' }, onResolved);

    expect(onResolved).not.toHaveBeenCalled();
  });
});

describe('a tool that requires a scope (t-1278)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMcpToolCache();
    vi.mocked(capabilityFunctionDefinitionSchema.safeParse).mockReturnValue(
      makeSuccessfulParse() as never
    );
    vi.mocked(prisma.aiAgent.findFirst).mockResolvedValue({ id: 'agent-1' } as never);
    vi.mocked(capabilityDispatcher.dispatch).mockResolvedValue({ success: true, data: 'ran' });
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ requiresScope: 'billing:write', rateLimitPerKey: 5 }),
    ] as never);
  });

  const HOLDS = ['tools:list', 'tools:execute', 'billing:write'];
  const LACKS = ['tools:list', 'tools:execute'];

  it('is listed only for a key that holds it, without saying what it requires', async () => {
    await expect(listMcpTools(null, LACKS)).resolves.toEqual([]);
    await expect(listMcpTools(null)).resolves.toEqual([]);

    const [tool, ...rest] = await listMcpTools(null, HOLDS);
    expect(rest).toEqual([]);
    expect(tool.name).toBe('search_knowledge');
    expect(JSON.stringify(tool)).not.toContain('billing:write');
    expect(tool).not.toHaveProperty('rateLimitPerKey');
  });

  it('answers a key without it exactly as it answers for a tool that does not exist', async () => {
    const onResolved = vi.fn();
    const refused = await callMcpTool(
      'search_knowledge',
      {},
      { userId: 'user-1', scopes: LACKS },
      onResolved
    );
    const missing = await callMcpTool('no_such_tool', {}, { userId: 'user-1', scopes: HOLDS });

    expect(refused.isError).toBe(true);
    expect(asText(refused.content[0]).replace('search_knowledge', 'X')).toBe(
      asText(missing.content[0]).replace('no_such_tool', 'X')
    );
    expect(onResolved).not.toHaveBeenCalled();
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('runs for a key that holds it, reporting its limit', async () => {
    const onResolved = vi.fn();
    const result = await callMcpTool(
      'search_knowledge',
      {},
      { userId: 'user-1', scopes: HOLDS },
      onResolved
    );

    expect(result.isError).toBeFalsy();
    expect(onResolved).toHaveBeenCalledWith('search_knowledge', 5);
    expect(capabilityDispatcher.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not run when the caller refuses it as it resolves', async () => {
    const limited = new Error('limited');
    await expect(
      callMcpTool('search_knowledge', {}, { userId: 'user-1', scopes: HOLDS }, () => {
        throw limited;
      })
    ).rejects.toBe(limited);
    expect(capabilityDispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('does not keep a read that began before the cache was cleared', async () => {
    let answer: (rows: unknown) => void = () => {};
    vi.mocked(prisma.mcpExposedTool.findMany).mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)) as never
    );
    const early = listMcpTools(null, LACKS);
    // The scope is set, and the save clears the cache, while that read is out.
    clearMcpToolCache();
    answer([makeExposedTool()]);
    await early;

    await expect(listMcpTools(null, LACKS)).resolves.toEqual([]);
  });

  it('reads a scope saved with only spaces as none', async () => {
    vi.mocked(prisma.mcpExposedTool.findMany).mockResolvedValue([
      makeExposedTool({ requiresScope: '  ' }),
    ] as never);
    await expect(listMcpTools(null, LACKS)).resolves.toHaveLength(1);
  });
});
