/**
 * Conversation search is guarded (§132 t-1251).
 *
 * `searchConversationEmbeddings` must ask `assertSearchableEmbeddingModel`
 * before it queries: a model of a width with no index is refused with no
 * query, and the statement it sends reads only messages of the model that made
 * the query vector, at its width, ordered by the cast its index is built on.
 * Removing the guard call fails the first two tests here (the refusal never
 * happens, and no catalog read is made).
 *
 * The visibility arms are pinned in `conversation-access.test.ts` and through
 * the route in `policy-narrowing.test.ts`; that a real planner uses the index,
 * and that another model's messages are never returned, in
 * `scripts/smoke/embedding-widths.ts`.
 *
 * @see lib/orchestration/chat/conversation-semantic-search.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: { $queryRaw: vi.fn(), $queryRawUnsafe: vi.fn() },
}));
vi.mock('@/lib/orchestration/knowledge/embedder', () => ({
  getActiveEmbeddingModelSummary: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/model-for-org', () => ({
  embeddingModelForOrg: vi.fn(),
  embedQueryForOrg: vi.fn(),
}));

import { prisma } from '@/lib/db/client';
import {
  embedConversationQuery,
  searchConversationEmbeddings,
} from '@/lib/orchestration/chat/conversation-semantic-search';
import {
  embeddingModelForOrg,
  embedQueryForOrg,
} from '@/lib/orchestration/knowledge/embedding-switch/model-for-org';
import { EmbeddingWidthNotIndexedError } from '@/lib/orchestration/knowledge/embedding-dimensions';
import { pgIndexesWith } from '@/tests/helpers/embedding-index-catalog';

const query = vi.mocked(prisma.$queryRawUnsafe);
const catalog = vi.mocked(prisma.$queryRaw);

function search(modelId: string, dimensions: number, length = dimensions) {
  return searchConversationEmbeddings({
    embedding: new Array<number>(length).fill(0.1),
    model: { modelId, dimensions },
    threshold: 0.8,
    limit: 10,
    callerUserId: 'user-1',
    includeOwnerless: false,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  catalog.mockImplementation(pgIndexesWith() as never);
  query.mockResolvedValue([] as never);
});

describe('searchConversationEmbeddings — the guard', () => {
  it('refuses a model whose width has no index, and runs no query', async () => {
    const refusal = search('all-minilm', 384);

    await expect(refusal).rejects.toBeInstanceOf(EmbeddingWidthNotIndexedError);
    await expect(refusal).rejects.toThrow(/384-dimension.*Adding an index for another width/);
    expect(query).not.toHaveBeenCalled();
  });

  it("asks the catalog for the width's indexes before it queries", async () => {
    await search('nomic-embed-text', 768);

    expect(catalog).toHaveBeenCalledTimes(1);
    expect(catalog.mock.calls[0][1]).toEqual([
      'idx_knowledge_embedding_768',
      'idx_message_embedding_768',
    ]);
    expect(catalog.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[0]);
  });

  it('refuses when a core index is gone, rather than scan', async () => {
    catalog.mockImplementation(pgIndexesWith([768, 1024]) as never);

    await expect(search('text-embedding-3-small', 1536)).rejects.toThrow(/1536-dimension/);
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a query vector that is not the width its model reports', async () => {
    await expect(search('text-embedding-3-small', 1536, 768)).rejects.toThrow(
      /embedded by "text-embedding-3-small" at 768 dimensions/
    );
    expect(query).not.toHaveBeenCalled();
  });
});

describe('searchConversationEmbeddings — the statement', () => {
  it('reads only messages of the model, at its width, by the indexed cast', async () => {
    await search('nomic-embed-text', 768);

    const [sql, ...params] = query.mock.calls[0] as [string, ...unknown[]];
    expect(sql).toContain(
      'WHERE (e."embeddingModel" = $5 OR e."embeddingModel" IS NULL) AND e."embeddingDimension" = 768'
    );
    expect(sql).toContain(
      'AND (CASE WHEN e."embeddingDimension" = 768 THEN (e.embedding::vector(768) <=> $1::vector(768)) END) < $2'
    );
    expect(sql).toContain('ORDER BY (e.embedding::vector(768) <=> $1::vector(768)) ASC');
    expect(sql).toContain('(e.embedding::vector(768) <=> $1::vector(768)) AS distance');
    expect(sql).not.toMatch(/<=> \$1::vector\)/);
    // $1 vector, $2 threshold, $3 limit, $4 caller, $5 model.
    expect(params.slice(1, 5)).toEqual([0.8, 10, 'user-1', 'nomic-embed-text']);
  });

  it('binds each model of one width to its own search', async () => {
    await search('voyage-3', 1024);
    await search('mxbai-embed-large', 1024);

    expect(query.mock.calls[0][5]).toBe('voyage-3');
    expect(query.mock.calls[1][5]).toBe('mxbai-embed-large');
  });

  it('numbers the optional filters after the model', async () => {
    await searchConversationEmbeddings({
      embedding: new Array<number>(1536).fill(0.1),
      model: { modelId: 'text-embedding-3-small', dimensions: 1536 },
      threshold: 0.5,
      limit: 5,
      callerUserId: 'user-1',
      includeOwnerless: true,
      agentId: 'agent-1',
      isActive: true,
      dateFrom: '2026-01-01',
      dateTo: '2026-02-01',
    });

    const [sql, ...params] = query.mock.calls[0] as [string, ...unknown[]];
    expect(sql).toContain('c."agentId" = $6');
    expect(sql).toContain('c."isActive" = $7');
    expect(sql).toContain('m."createdAt" >= $8::timestamptz');
    expect(sql).toContain('m."createdAt" <= $9::timestamptz');
    expect(params.slice(4)).toEqual([
      'text-embedding-3-small',
      'agent-1',
      true,
      '2026-01-01',
      '2026-02-01',
    ]);
  });
});

describe('embedConversationQuery (§132 t-1253)', () => {
  it('asks which model for the message store, and embeds the query with that answer and the caller’s attribution', async () => {
    const answer = { kind: 'in-use' } as const;
    const embedded = {
      embedding: [0.1, 0.2],
      model: 'm',
      provider: 'p',
      dimensions: 2,
      inputTokens: 3,
      costUsd: 0,
    };
    vi.mocked(embeddingModelForOrg).mockResolvedValue(answer);
    vi.mocked(embedQueryForOrg).mockResolvedValue(embedded);
    const attribution = { userId: 'user-1', metadata: { kind: 'conversation_search' } };

    const result = await embedConversationQuery('find me', attribution);

    // Messages are never moved by the cut-over: the store asked about is 'message'.
    expect(embeddingModelForOrg).toHaveBeenCalledWith('message');
    expect(embedQueryForOrg).toHaveBeenCalledWith('find me', answer, attribution);
    expect(result).toBe(embedded);
  });
});
