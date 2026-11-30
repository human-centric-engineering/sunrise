/**
 * Integration Test: Admin Orchestration Agents (list + create)
 *
 * GET  /api/v1/admin/orchestration/agents
 * POST /api/v1/admin/orchestration/agents
 *
 * @see app/api/v1/admin/orchestration/agents/route.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// The org's provider policy (§120 t-743): approves everything unless a test
// refuses a slug. Hoisted, so it applies however the route is imported.
const mockUnapprovedProviders = vi.hoisted(() =>
  vi.fn(async (_slugs: readonly string[]): Promise<string[]> => [])
);
vi.mock('@/lib/orchestration/llm/org-provider-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/llm/org-provider-policy')>()),
  unapprovedProviders: mockUnapprovedProviders,
}));

/** Refuse exactly these slugs, as an org with no grant for them would. */
function refuse(...barred: string[]) {
  mockUnapprovedProviders.mockImplementation(async (slugs) =>
    slugs.filter((slug) => barred.includes(slug))
  );
}
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/v1/admin/orchestration/agents/route';
import {
  mockAdminUser,
  mockAuthenticatedUser,
  mockUnauthenticatedUser,
} from '@/tests/helpers/auth';

// ─── Mock dependencies ───────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

vi.mock('@/lib/db/client', () => {
  const mock = {
    aiAgent: {
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
    },
    // Create now writes a v1 "Initial configuration" version in the same
    // transaction as the agent row.
    aiAgentVersion: {
      create: vi.fn(),
    },
    aiCostLog: {
      groupBy: vi.fn(),
    },
    aiOrchestrationSettings: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  };
  // $transaction runs the callback with the mock itself as the tx client.
  mock.$transaction.mockImplementation((fn: (tx: typeof mock) => Promise<unknown>) => fn(mock));
  return { prisma: mock };
});

// The route reads the caps through the skip-on-failure readers; what they do
// with a failed read is pinned in spend-caps.test.ts, so here they stand in
// for a readable cap (a state) or an unreadable one (`null`).
vi.mock('@/lib/orchestration/llm/spend-caps', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/llm/spend-caps')>()),
  globalCapStateOrSkip: vi.fn(),
  orgCapStateOrSkip: vi.fn(),
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(),
}));

// ─── Imports after mocks ─────────────────────────────────────────────────────

import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';
import { uniqueViolationError } from '@/tests/helpers/prisma-errors';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const AGENT_ID = 'cmjbv4i3x00003wsloputgwul';
const ADMIN_ID = 'cmjbv4i3x00003wsloputgwul';

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    id: AGENT_ID,
    name: 'Test Agent',
    slug: 'test-agent',
    description: 'A test agent',
    systemInstructions: 'You are a helpful assistant.',
    systemInstructionsHistory: [],
    model: 'claude-3-5-sonnet-20241022',
    provider: 'anthropic',
    providerConfig: null,
    temperature: 0.7,
    maxTokens: 4096,
    monthlyBudgetUsd: null,
    metadata: null,
    isActive: true,
    createdBy: ADMIN_ID,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    _count: { capabilities: 0, conversations: 0 },
    _budget: null,
    ...overrides,
  };
}

const VALID_AGENT = {
  name: 'Test Agent',
  slug: 'test-agent',
  description: 'A test agent for integration tests',
  systemInstructions: 'You are a helpful assistant for testing.',
  model: 'claude-3-5-sonnet-20241022',
  provider: 'anthropic',
  temperature: 0.7,
  maxTokens: 4096,
  isActive: true,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeGetRequest(params: Record<string, string> = {}): NextRequest {
  const url = new URL('http://localhost:3000/api/v1/admin/orchestration/agents');
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return new NextRequest(url);
}

function makePostRequest(body: Record<string, unknown>): NextRequest {
  return {
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: () => Promise.resolve(body),
    url: 'http://localhost:3000/api/v1/admin/orchestration/agents',
  } as unknown as NextRequest;
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GET /api/v1/admin/orchestration/agents', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { globalCapStateOrSkip, orgCapStateOrSkip } =
      await import('@/lib/orchestration/llm/spend-caps');
    vi.mocked(globalCapStateOrSkip).mockResolvedValue({ cap: null, spent: 0, exceeded: false });
    vi.mocked(orgCapStateOrSkip).mockResolvedValue(null);
  });

  describe('Authentication & Authorization', () => {
    it('returns 401 when unauthenticated', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(401);
      const data = await parseJson(response);
      expect(data).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });
    });

    it('returns 403 when authenticated as non-admin', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(403);
      const data = await parseJson(response);
      expect(data).toMatchObject({ success: false, error: { code: 'FORBIDDEN' } });
    });
  });

  describe('Successful retrieval', () => {
    it('returns paginated agents list for admin', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const agents = [makeAgent(), makeAgent({ id: 'cmjbv4i3x00003wsloputgwu2', slug: 'agent-2' })];
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue(agents as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(2);
      vi.mocked(prisma.aiCostLog.groupBy).mockResolvedValue([] as never);
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(200);
      const data = await parseJson<{
        success: boolean;
        data: Array<{ _count: unknown; _budget: unknown }>;
        meta: unknown;
      }>(response);
      // test-review:accept tobe_true — structural boolean assertion on API response field
      expect(data.success).toBe(true);
      expect(data.data).toHaveLength(2);
      expect(data.meta).toBeDefined();
      expect(data.data[0]).toHaveProperty('_count');
      expect(data.data[0]).toHaveProperty('_budget');
    });

    it('marks each agent with the providers its org is no longer approved for (§120 t-745)', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const agents = [
        makeAgent({ provider: 'openai', fallbackProviders: ['anthropic', 'voyage'] }),
        makeAgent({ id: 'cmjbv4i3x00003wsloputgwu2', slug: 'agent-2', fallbackProviders: [] }),
      ];
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue(agents as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(2);
      vi.mocked(prisma.aiCostLog.groupBy).mockResolvedValue([] as never);
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);
      mockUnapprovedProviders.mockImplementationOnce(async (slugs) =>
        slugs.filter((slug) => slug === 'openai' || slug === 'voyage')
      );

      const response = await GET(makeGetRequest());

      const data = await parseJson<{ data: Array<{ _unapprovedProviders: unknown }> }>(response);
      expect(data.data.map((agent) => agent._unapprovedProviders)).toEqual([
        ['openai', 'voyage'],
        [],
      ]);
      // One policy question for the page, not one per agent.
      expect(mockUnapprovedProviders).toHaveBeenCalledTimes(1);
    });

    it('reports _unapprovedProviders as null, and still lists, when the policy cannot be read', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeAgent()] as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(1);
      vi.mocked(prisma.aiCostLog.groupBy).mockResolvedValue([] as never);
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);
      mockUnapprovedProviders.mockRejectedValueOnce(new Error('connection reset'));

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(200);
      const data = await parseJson<{ data: Array<{ _unapprovedProviders: unknown }> }>(response);
      expect(data.data[0]._unapprovedProviders).toBeNull();
    });

    it('returns empty array when no agents exist', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(0);

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(200);
      const data = await parseJson<{ success: boolean; data: unknown[] }>(response);
      // test-review:accept tobe_true — structural boolean assertion on API response field
      expect(data.success).toBe(true);
      expect(data.data).toHaveLength(0);
    });

    it('annotates _budget with globalCapExceeded when month-to-date global spend exceeds the cap', async () => {
      // Drives the globalCap branch around L86-103: settings has a
      // global cap, spend groupBy returns enough total spend to
      // exceed it, and each agent's _budget summary should carry
      // globalCapExceeded: true. Previously uncovered because the
      // happy-path test left global spend at 0.
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const agent = makeAgent();
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([agent] as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(1);
      vi.mocked(prisma.aiCostLog.groupBy).mockResolvedValue([
        { agentId: agent.id, _sum: { totalCostUsd: 5 } },
      ] as never);
      // Spend in every org ($110) is over the $100 cap.
      const { globalCapStateOrSkip } = await import('@/lib/orchestration/llm/spend-caps');
      vi.mocked(globalCapStateOrSkip).mockResolvedValue({ cap: 100, spent: 110, exceeded: true });

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(200);
      const data = await parseJson<{
        success: boolean;
        data: Array<{ _budget: { globalCapExceeded?: boolean; withinBudget: boolean } | null }>;
      }>(response);
      expect(data.data[0]._budget).toMatchObject({
        globalCapExceeded: true,
        withinBudget: false,
      });
    });

    it("applies each agent's org cap, so the list agrees with checkBudget (§110 t-788)", async () => {
      // An org over its own cap stops every chat turn for its agents even when
      // the agent's cap and the global cap are fine; the list must say so.
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const capped = makeAgent({ id: 'agent-capped', orgId: 'org-over' });
      const fine = makeAgent({ id: 'agent-fine', orgId: 'org-under' });
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([capped, fine] as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(2);
      vi.mocked(prisma.aiCostLog.groupBy).mockResolvedValue([] as never);
      const { orgCapStateOrSkip } = await import('@/lib/orchestration/llm/spend-caps');
      const window = {
        from: new Date('2026-11-01T00:00:00Z'),
        to: new Date('2026-12-01T00:00:00Z'),
      };
      vi.mocked(orgCapStateOrSkip).mockImplementation(async (orgId) =>
        orgId === 'org-over'
          ? { limit: 40, spent: 41, exceeded: true, window }
          : { limit: 40, spent: 1, exceeded: false, window }
      );

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(200);
      const data = await parseJson<{
        data: Array<{ id: string; _budget: Record<string, unknown> | null }>;
      }>(response);
      const byId = new Map(data.data.map((row) => [row.id, row._budget]));
      expect(byId.get('agent-capped')).toMatchObject({ withinBudget: false, orgCapExceeded: true });
      expect(byId.get('agent-fine')).toMatchObject({ withinBudget: true });
      expect(byId.get('agent-fine')).not.toHaveProperty('orgCapExceeded');
      // One lookup per org, not per agent.
      expect(orgCapStateOrSkip).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['an org cap', 'orgCapStateOrSkip'],
      ['the global cap', 'globalCapStateOrSkip'],
    ] as const)('skips %s it cannot read rather than dropping every budget', async (_l, reader) => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const agent = makeAgent({ orgId: 'org-x', monthlyBudgetUsd: 10 });
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([agent] as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(1);
      vi.mocked(prisma.aiCostLog.groupBy).mockResolvedValue([
        { agentId: agent.id, _sum: { totalCostUsd: 4 } },
      ] as never);
      const caps = await import('@/lib/orchestration/llm/spend-caps');
      vi.mocked(caps[reader]).mockResolvedValue(null);

      const response = await GET(makeGetRequest());

      const data = await parseJson<{ data: Array<{ _budget: Record<string, unknown> | null }> }>(
        response
      );
      // The agent's own budget is still reported; only the unreadable cap is left out.
      expect(data.data[0]._budget).toEqual({
        withinBudget: true,
        spent: 4,
        limit: 10,
        remaining: 6,
      });
    });

    it('returns null budgets when the cost-log aggregation fails (catch arm)', async () => {
      // Drives the catch arm around L108-112 — if the budget batch
      // throws, the route logs warn and returns null _budget rather
      // than 500. Previously uncovered.
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeAgent()] as never);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(1);
      vi.mocked(prisma.aiCostLog.groupBy).mockRejectedValue(new Error('DB connection lost'));

      const response = await GET(makeGetRequest());

      expect(response.status).toBe(200);
      const data = await parseJson<{
        success: boolean;
        data: Array<{ _budget: unknown }>;
      }>(response);
      expect(data.data[0]._budget).toBeNull();
    });
  });

  describe('Filtering', () => {
    it('passes isActive filter to Prisma', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(0);

      await GET(makeGetRequest({ isActive: 'true' }));

      expect(vi.mocked(prisma.aiAgent.findMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ isActive: true }),
          include: expect.objectContaining({
            _count: { select: { capabilities: true, conversations: true } },
          }),
        })
      );
    });

    it('passes provider filter to Prisma', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(0);

      await GET(makeGetRequest({ provider: 'openai' }));

      expect(vi.mocked(prisma.aiAgent.findMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ provider: 'openai' }),
          include: expect.objectContaining({
            _count: { select: { capabilities: true, conversations: true } },
          }),
        })
      );
    });

    it('passes search query as OR filter to Prisma', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(0);

      await GET(makeGetRequest({ q: 'support' }));

      expect(vi.mocked(prisma.aiAgent.findMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: expect.any(Array) }),
          include: expect.objectContaining({
            _count: { select: { capabilities: true, conversations: true } },
          }),
        })
      );
    });

    it('hides soft-deleted agents (deletedAt set) but keeps inactive ones visible', async () => {
      // Regression: a clone is created with isActive=false (so the operator
      // can review before enabling), but the previous list filter forced
      // isActive=true and hid those clones. The list distinguishes
      // "soft-deleted" (deletedAt set by DELETE) from "inactive but still
      // meant to appear" (a clone, or an agent toggled off via the table
      // switch). A prior fix hung this off a slug-tombstone substring,
      // which leaked legacy soft-deletes whose slug was never renamed —
      // deletedAt is now the authoritative signal.
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(0);

      await GET(makeGetRequest({}));

      const call = vi.mocked(prisma.aiAgent.findMany).mock.calls[0]?.[0] as
        { where: Record<string, unknown> } | undefined;
      expect(call).toBeDefined();
      expect(call!.where).toMatchObject({ deletedAt: null });
      expect(call!.where).not.toHaveProperty('isActive');
      expect(call!.where).not.toHaveProperty('slug');
    });
  });

  describe('Ordering', () => {
    it('orders by [isSystem asc, lastActiveAt desc nulls last, createdAt desc]', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiAgent.count).mockResolvedValue(0);

      await GET(makeGetRequest({}));

      // Bespoke agents first (`isSystem asc`), then most recently active
      // within each bucket (`lastActiveAt desc nulls last`), then
      // createdAt desc as the final tiebreaker. See the agents list
      // route comment for the rationale.
      expect(vi.mocked(prisma.aiAgent.findMany)).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [
            { isSystem: 'asc' },
            { lastActiveAt: { sort: 'desc', nulls: 'last' } },
            { createdAt: 'desc' },
          ],
        })
      );
    });
  });
});

describe('POST /api/v1/admin/orchestration/agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Authentication & Authorization', () => {
    it('returns 401 when unauthenticated', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

      const response = await POST(makePostRequest(VALID_AGENT));

      expect(response.status).toBe(401);
    });

    it('returns 403 when authenticated as non-admin', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));

      const response = await POST(makePostRequest(VALID_AGENT));

      expect(response.status).toBe(403);
    });
  });

  describe('Successful creation', () => {
    it('creates agent and returns 201', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const created = makeAgent();
      vi.mocked(prisma.aiAgent.create).mockResolvedValue(created as never);

      const response = await POST(makePostRequest(VALID_AGENT));

      expect(response.status).toBe(201);
      const data = await parseJson<{ success: boolean; data: unknown }>(response);
      // test-review:accept tobe_true — structural boolean assertion on API response field
      expect(data.success).toBe(true);
      expect(data.data).toMatchObject({ slug: 'test-agent' });
    });

    it("stores the agent's confidential-content policies, and null (inherit) when left out (§130 t-1037)", async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.create).mockResolvedValue(makeAgent() as never);

      await POST(makePostRequest({ ...VALID_AGENT, privacyConfidentialPersonal: 'local_only' }));
      const refused = await POST(
        makePostRequest({ ...VALID_AGENT, privacyConfidentialCommercial: 'allow' })
      );

      const data = vi.mocked(prisma.aiAgent.create).mock.calls[0][0].data;
      expect(data).toMatchObject({
        privacyConfidentialPersonal: 'local_only',
        privacyConfidentialCommercial: null,
      });
      // `allow` would say nothing: an agent only tightens the install's policy.
      expect(refused.status).toBe(400);
    });

    it('writes an "Initial configuration" v1 snapshot of the new agent', async () => {
      // Point-in-time versioning makes the original config a first-class,
      // restorable entry from creation, so a single later edit can be rolled
      // back. A green-bar version would pass without any version write.
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const created = makeAgent({ id: AGENT_ID, model: 'claude-opus-4-8' });
      vi.mocked(prisma.aiAgent.create).mockResolvedValue(created as never);

      await POST(makePostRequest(VALID_AGENT));

      expect(vi.mocked(prisma.aiAgentVersion.create)).toHaveBeenCalledTimes(1);
      const versionCall = vi.mocked(prisma.aiAgentVersion.create).mock.calls[0][0];
      expect(versionCall.data).toMatchObject({
        agentId: AGENT_ID,
        version: 1,
        changeSummary: 'Initial configuration',
      });
      // The snapshot captures the created agent's config (point-in-time), with
      // empty grants for a fresh agent.
      const snapshot = versionCall.data.snapshot as Record<string, unknown>;
      expect(snapshot).toMatchObject({ model: 'claude-opus-4-8' });
      expect(snapshot).toHaveProperty('grantedTagIds', []);
      expect(snapshot).toHaveProperty('grantedDocumentIds', []);
    });

    it('stores createdBy from session user id', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.create).mockResolvedValue(makeAgent() as never);

      await POST(makePostRequest(VALID_AGENT));

      expect(vi.mocked(prisma.aiAgent.create)).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ createdBy: ADMIN_ID }),
        })
      );
    });

    it('persists persona, guardrails, mode columns, and profileId from the request body', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.create).mockResolvedValue(makeAgent() as never);

      await POST(
        makePostRequest({
          ...VALID_AGENT,
          profileId: 'cmjbv4i3x00003wsloputgwu7',
          persona: 'Be wise.',
          guardrails: 'No PII.',
          personaMode: 'append',
          voiceMode: 'append',
          guardrailsMode: 'append',
        })
      );

      expect(vi.mocked(prisma.aiAgent.create)).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            profileId: 'cmjbv4i3x00003wsloputgwu7',
            persona: 'Be wise.',
            guardrails: 'No PII.',
            personaMode: 'append',
            voiceMode: 'append',
            guardrailsMode: 'append',
          }),
        })
      );
    });
  });

  describe('Validation errors', () => {
    it('returns 400 for missing required fields', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

      const response = await POST(makePostRequest({}));

      expect(response.status).toBe(400);
      const data = await parseJson(response);
      expect(data).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
    });

    it('returns 400 for invalid slug format', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

      const response = await POST(makePostRequest({ ...VALID_AGENT, slug: 'INVALID SLUG!' }));

      expect(response.status).toBe(400);
    });
  });

  describe('Reserved slugs (§116 t-725)', () => {
    it.each(['quiz-master', 'mcp-system', 'provider-model-auditor'])(
      'refuses to create an agent with the platform slug %s',
      async (slug) => {
        vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

        const response = await POST(makePostRequest({ ...VALID_AGENT, slug }));

        expect(response.status).toBe(400);
        const data = await parseJson<{ error: { code: string; details: { slug: string[] } } }>(
          response
        );
        expect(data.error.code).toBe('VALIDATION_ERROR');
        expect(data.error.details.slug[0]).toContain('reserved for a platform agent');
        expect(prisma.aiAgent.create).not.toHaveBeenCalled();
      }
    );
  });

  describe('Conflict errors', () => {
    it('returns 409 when slug already exists (P2002)', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const p2002 = uniqueViolationError({
        index: 'ai_agent_orgId_slug_key',
        modelName: 'AiAgent',
      });
      vi.mocked(prisma.aiAgent.create).mockRejectedValue(p2002);

      const response = await POST(makePostRequest(VALID_AGENT));

      expect(response.status).toBe(409);
      const data = await parseJson(response);
      expect(data).toMatchObject({ success: false, error: { code: 'CONFLICT' } });
    });

    it('does not answer the slug message for a P2002 on another constraint (t-814)', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const p2002 = uniqueViolationError({
        index: 'ai_agent_version_agentId_version_key',
        modelName: 'AiAgentVersion',
      });
      vi.mocked(prisma.aiAgent.create).mockRejectedValue(p2002);

      const response = await POST(makePostRequest(VALID_AGENT));

      expect(response.status).toBe(400);
      const otherData = await parseJson<{
        error: { code: string; message: string; details?: unknown };
      }>(response);
      expect(otherData.error.code).toBe('VALIDATION_ERROR');
      expect(otherData.error.message).toBe('A record with that value already exists');
      expect(otherData.error.details).toBeUndefined();
    });
  });
});

describe('POST /api/v1/admin/orchestration/agents — approved providers (§120 t-743)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUnapprovedProviders.mockImplementation(async () => []);
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
  });

  it('refuses a provider the org is not approved for, naming it, and creates nothing', async () => {
    refuse('openai');

    const response = await POST(makePostRequest({ ...VALID_AGENT, provider: 'openai' }));

    expect(response.status).toBe(400);
    const body = await parseJson<{
      error: { code: string; message: string; details: Record<string, unknown> };
    }>(response);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('"openai"');
    expect(body.error.details).toMatchObject({
      unapprovedProviders: ['openai'],
      errors: [{ path: 'provider' }],
    });
    expect(prisma.aiAgent.create).not.toHaveBeenCalled();
  });

  it('refuses a fallback the org is not approved for, on the fallback field', async () => {
    refuse('voyage');

    const response = await POST(
      makePostRequest({ ...VALID_AGENT, fallbackProviders: ['openai', 'voyage'] })
    );

    expect(response.status).toBe(400);
    const body = await parseJson<{ error: { details: Record<string, unknown> } }>(response);
    expect(body.error.details).toMatchObject({
      unapprovedProviders: ['voyage'],
      errors: [{ path: 'fallbackProviders' }],
    });
    expect(prisma.aiAgent.create).not.toHaveBeenCalled();
  });

  it('creates the agent when every provider is approved', async () => {
    vi.mocked(prisma.aiAgent.create).mockResolvedValue(makeAgent() as never);

    const response = await POST(makePostRequest({ ...VALID_AGENT, fallbackProviders: ['openai'] }));

    expect(response.status).toBe(201);
    expect(mockUnapprovedProviders).toHaveBeenCalledWith([VALID_AGENT.provider, 'openai']);
  });
});
