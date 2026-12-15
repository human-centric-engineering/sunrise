/**
 * Tests: Conversation Semantic Search
 *
 * GET /api/v1/admin/orchestration/conversations/search
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Module mocks ───────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    $queryRawUnsafe: vi.fn(),
    // The search guard's pg_indexes read (§132 t-1251).
    $queryRaw: vi.fn(),
  },
}));

vi.mock('@/lib/orchestration/knowledge/embedder', () => ({
  embedText: vi.fn(),
  // No pin by default: the model is known only from the embedding.
  getActiveEmbeddingModelSummary: vi.fn(),
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logConversationAccess: vi.fn(),
}));

// ─── Imports ────────────────────────────────────────────────────────────

import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';
import { embedText, getActiveEmbeddingModelSummary } from '@/lib/orchestration/knowledge/embedder';
import { logConversationAccess } from '@/lib/orchestration/audit/admin-audit-logger';
import { pgIndexesWith } from '@/tests/helpers/embedding-index-catalog';
import { mockAdminUser, mockUnauthenticatedUser } from '@/tests/helpers/auth';
import { GET } from '@/app/api/v1/admin/orchestration/conversations/search/route';

// ─── Fixtures ───────────────────────────────────────────────────────────

const FAKE_EMBEDDING = Array.from({ length: 1536 }, (_, i) => i * 0.001);
const FAKE_EMBED_RESULT = {
  embedding: FAKE_EMBEDDING,
  model: 'text-embedding-3-small',
  provider: 'openai',
  dimensions: 1536,
  inputTokens: 10,
  costUsd: 0,
};

function makeSearchResult(overrides: Record<string, unknown> = {}) {
  return {
    conversationId: 'conv-1',
    conversationTitle: 'Test Conversation',
    agentId: 'agent-1',
    userId: 'user-1',
    conversationIsActive: true,
    conversationCreatedAt: new Date('2025-01-01'),
    conversationUpdatedAt: new Date('2025-01-02'),
    messageCount: 5,
    messageId: 'msg-1',
    messageRole: 'assistant',
    messageContent: 'This is the matching message content',
    messageCreatedAt: new Date('2025-01-01T10:00:00Z'),
    agentName: 'Support Bot',
    agentSlug: 'support-bot',
    distance: 0.25,
    ...overrides,
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────

function makeRequest(params: Record<string, string> = {}): NextRequest {
  const url = new URL('http://localhost:3000/api/v1/admin/orchestration/conversations/search');
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return new NextRequest(url);
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ─── Tests ──────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
  vi.mocked(embedText).mockResolvedValue(FAKE_EMBED_RESULT);
  vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue(null);
});

describe('GET /conversations/search', () => {
  it('returns 401 when unauthenticated', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());
    const response = await GET(makeRequest({ q: 'test query' }));
    expect(response.status).toBe(401);
  });

  it('returns 422 when q is missing', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    const response = await GET(makeRequest());
    expect(response.status).toBe(400);
  });

  it('returns search results ranked by similarity', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      makeSearchResult({ distance: 0.2 }),
      makeSearchResult({ conversationId: 'conv-2', messageId: 'msg-2', distance: 0.4 }),
    ]);

    const response = await GET(makeRequest({ q: 'customer support issue' }));
    expect(response.status).toBe(200);

    const body = await parseJson<{
      data: Array<{ conversationId: string; bestMatch: { similarity: number } }>;
      meta: { total: number };
    }>(response);

    expect(body.data).toHaveLength(2);
    expect(body.data[0].conversationId).toBe('conv-1');
    expect(body.data[0].bestMatch.similarity).toBeCloseTo(0.8);
    expect(body.data[1].bestMatch.similarity).toBeCloseTo(0.6);
    expect(body.meta.total).toBe(2);
  });

  it('deduplicates by conversation — keeps best match only', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      makeSearchResult({ conversationId: 'conv-1', messageId: 'msg-1', distance: 0.1 }),
      makeSearchResult({ conversationId: 'conv-1', messageId: 'msg-2', distance: 0.3 }),
    ]);

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{ data: Array<{ conversationId: string }> }>(response);

    // Should only have one entry for conv-1 (the first/best match)
    expect(body.data).toHaveLength(1);
    expect(body.data[0].conversationId).toBe('conv-1');
  });

  it('passes filters to the SQL query', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    await GET(
      makeRequest({
        q: 'test',
        agentId: 'agent-42',
        dateFrom: '2025-01-01',
        dateTo: '2025-06-30',
      })
    );

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0];

    // SQL should contain filter conditions — userId is always present (session scoping)
    expect(sql).toContain('"agentId"');
    expect(sql).toContain('"userId"');
    expect(sql).toContain('timestamptz');

    // Params should include session userId (mandatory) and filter values
    expect(params).toContain('cmjbv4i3x00003wsloputgwul'); // session.user.id
    expect(params).toContain('agent-42');
    expect(params).toContain('2025-01-01');
    expect(params).toContain('2025-06-30');
  });

  it('embeds the query text using embedText', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    await GET(makeRequest({ q: 'how do I reset my password' }));

    // Third argument is the cost attribution (#654). An admin conversation
    // search has no agent or conversation of its own to bill, so the kind is
    // what keeps the row separable from an agent's own query embeddings.
    expect(embedText).toHaveBeenCalledWith(
      'how do I reset my password',
      'query',
      expect.objectContaining({
        metadata: expect.objectContaining({ kind: 'conversation_search' }),
      })
    );
  });

  it('truncates long message content in results', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    const longContent = 'x'.repeat(1000);
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      makeSearchResult({ messageContent: longContent }),
    ]);

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{
      data: Array<{ bestMatch: { content: string } }>;
    }>(response);

    expect(body.data[0].bestMatch.content.length).toBe(500);
  });

  it('returns empty array when no matches found', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    const response = await GET(makeRequest({ q: 'nonexistent query' }));
    expect(response.status).toBe(200);

    const body = await parseJson<{ data: unknown[]; meta: { total: number } }>(response);
    expect(body.data).toHaveLength(0);
    expect(body.meta.total).toBe(0);
  });

  it('respects custom limit and threshold', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    await GET(makeRequest({ q: 'test', limit: '5', threshold: '0.5' }));

    const [_sql, _embedding, threshold, limit] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0];

    expect(threshold).toBe(0.5);
    expect(limit).toBe(5);
  });

  it('signals semanticAvailable:false when the embedder throws', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(embedText).mockRejectedValue(new Error('no embedding provider configured'));

    const response = await GET(makeRequest({ q: 'test' }));
    expect(response.status).toBe(200);

    const body = await parseJson<{
      data: unknown[];
      meta: { total: number; semanticAvailable: boolean };
    }>(response);

    expect(body.data).toHaveLength(0);
    expect(body.meta.total).toBe(0);
    expect(body.meta.semanticAvailable).toBe(false);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('signals semanticAvailable:false when embedding contains NaN or Infinity', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    // Simulate a broken embedding provider that returns garbage values
    vi.mocked(embedText).mockResolvedValue({
      embedding: [0.1, NaN, 0.3, Infinity, 0.5],
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 5,
      inputTokens: 10,
      costUsd: 0,
    });

    const response = await GET(makeRequest({ q: 'test' }));
    expect(response.status).toBe(200);

    const body = await parseJson<{
      data: unknown[];
      meta: { semanticAvailable: boolean };
    }>(response);

    expect(body.meta.semanticAvailable).toBe(false);
    // Must not attempt a pgvector query with non-finite values
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('answers semanticAvailable: false, with no query, for a model whose width has no index', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(embedText).mockResolvedValue({
      ...FAKE_EMBED_RESULT,
      embedding: new Array<number>(384).fill(0.1),
      model: 'all-minilm',
      dimensions: 384,
    });

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{ data: unknown[]; meta: { semanticAvailable: boolean } }>(
      response
    );

    expect(response.status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.meta.semanticAvailable).toBe(false);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('refuses a pinned model of an unindexed width before embedding the query', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'all-minilm',
      dimensions: 384,
    });

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{ meta: { semanticAvailable: boolean } }>(response);

    expect(response.status).toBe(200);
    expect(body.meta.semanticAvailable).toBe(false);
    expect(embedText).not.toHaveBeenCalled();
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('embeds and searches with a pinned model of an indexed width', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'text-embedding-3-small',
      dimensions: 1536,
    });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    const response = await GET(makeRequest({ q: 'test' }));

    expect(response.status).toBe(200);
    expect(embedText).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('lets a failure of the pre-check other than a refusal through', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'text-embedding-3-small',
      dimensions: 1536,
    });
    vi.mocked(prisma.$queryRaw).mockRejectedValueOnce(new Error('catalog unreachable'));

    const response = await GET(makeRequest({ q: 'test' }));

    expect(response.status).toBe(500);
    expect(embedText).not.toHaveBeenCalled();
  });

  it('passes the model that embedded the query to the search', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    await GET(makeRequest({ q: 'test' }));

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0];
    expect(sql).toContain('e."embeddingModel" = $5');
    expect(params[4]).toBe('text-embedding-3-small');
  });

  it('lets any other search failure through', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockRejectedValue(new Error('connection reset'));

    const response = await GET(makeRequest({ q: 'test' }));

    expect(response.status).toBe(500);
  });

  it('passes isActive filter to the SQL query', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([]);

    await GET(makeRequest({ q: 'test', isActive: 'false' }));

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0];
    expect(sql).toContain('"isActive"');
    expect(params).toContain(false);
  });

  it('returns null agent for orphaned conversations (agent deleted)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      makeSearchResult({ agentId: null, agentName: null, agentSlug: null }),
    ]);

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{
      data: Array<{ agent: unknown; agentId: string | null }>;
    }>(response);

    expect(body.data[0].agent).toBeNull();
    expect(body.data[0].agentId).toBeNull();
  });

  it('clamps similarity to 0 when pgvector distance exceeds 1', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    // Cosine distance > 1 happens with dissimilar vectors in pgvector
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([makeSearchResult({ distance: 1.5 })]);

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{
      data: Array<{ bestMatch: { similarity: number } }>;
    }>(response);

    // 1 - 1.5 = -0.5, but should be clamped to 0
    expect(body.data[0].bestMatch.similarity).toBe(0);
  });

  describe('audit-of-audits', () => {
    const ADMIN_ID = 'cmjbv4i3x00003wsloputgwul';
    const OTHER_USER = 'cmjbv4i3x00003wsloputgwzz';

    it('fires logConversationAccess with shared basis for cross-user matches', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
        makeSearchResult({
          conversationId: 'conv-shared',
          userId: OTHER_USER,
          conversationTitle: 'Their conversation',
          messageId: 'msg-99',
          distance: 0.2,
        }),
      ]);

      await GET(makeRequest({ q: 'refund inquiry' }));

      expect(vi.mocked(logConversationAccess)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logConversationAccess)).toHaveBeenCalledWith(
        expect.objectContaining({
          adminUserId: ADMIN_ID,
          conversationId: 'conv-shared',
          conversationTitle: 'Their conversation',
          conversationOwnerId: OTHER_USER,
          accessBasis: 'shared',
          action: 'conversation.search_matched',
          extra: expect.objectContaining({
            query: 'refund inquiry',
            messageId: 'msg-99',
            similarity: expect.any(Number),
          }),
        })
      );
    });

    it('does NOT fire logConversationAccess for own-conversation matches', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
        makeSearchResult({
          conversationId: 'conv-own',
          userId: ADMIN_ID,
          distance: 0.2,
        }),
      ]);

      await GET(makeRequest({ q: 'my notes' }));

      expect(vi.mocked(logConversationAccess)).not.toHaveBeenCalled();
    });

    it('fires one audit row per unique shared conversation, not per matched message', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      // Two matches in the same shared conversation — dedup should collapse
      // them and only one audit row should be written.
      vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
        makeSearchResult({
          conversationId: 'conv-shared',
          userId: OTHER_USER,
          messageId: 'msg-a',
          distance: 0.1,
        }),
        makeSearchResult({
          conversationId: 'conv-shared',
          userId: OTHER_USER,
          messageId: 'msg-b',
          distance: 0.3,
        }),
      ]);

      await GET(makeRequest({ q: 'test' }));

      expect(vi.mocked(logConversationAccess)).toHaveBeenCalledTimes(1);
    });

    it('fires only for cross-user rows when results mix owner + shared', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
        makeSearchResult({ conversationId: 'conv-own', userId: ADMIN_ID, distance: 0.1 }),
        makeSearchResult({ conversationId: 'conv-shared', userId: OTHER_USER, distance: 0.2 }),
      ]);

      await GET(makeRequest({ q: 'test' }));

      expect(vi.mocked(logConversationAccess)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logConversationAccess)).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: 'conv-shared',
          accessBasis: 'shared',
        })
      );
    });
  });

  it('includes list-shape fields (isActive, updatedAt, _count) for the UI', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      makeSearchResult({
        conversationIsActive: false,
        conversationUpdatedAt: new Date('2025-02-10'),
        messageCount: 7,
      }),
    ]);

    const response = await GET(makeRequest({ q: 'test' }));
    const body = await parseJson<{
      data: Array<{
        isActive: boolean;
        updatedAt: string;
        _count: { messages: number };
        agentId: string;
      }>;
      meta: { semanticAvailable: boolean };
    }>(response);

    expect(body.data[0].isActive).toBe(false);
    expect(body.data[0]._count.messages).toBe(7);
    expect(body.data[0].agentId).toBe('agent-1');
    expect(body.data[0].updatedAt).toBeTruthy();
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(body.meta.semanticAvailable).toBe(true);
  });
});
