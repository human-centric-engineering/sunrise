/**
 * Knowledge Search Unit Tests
 *
 * Tests for hybrid vector + keyword search and pattern detail aggregation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '@/lib/db/client';
import { pgIndexesWith } from '@/tests/helpers/embedding-index-catalog';

// --- Mocks ---

vi.mock('@/lib/db/client', () => ({
  prisma: {
    $queryRawUnsafe: vi.fn(),
    // The guard's pg_indexes read (§132 t-1251): see pgIndexesWith.
    $queryRaw: vi.fn(),
    aiKnowledgeChunk: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
      findFirst: vi.fn(),
    },
  },
}));

vi.mock('@/lib/orchestration/knowledge/embedder', () => ({
  embedText: vi.fn().mockResolvedValue({
    embedding: new Array(1536).fill(0),
    model: 'text-embedding-3-small',
    provider: 'openai',
    dimensions: 1536,
    inputTokens: 10,
    costUsd: 0,
  }),
  // Default: no active model → search-side validation is a no-op.
  getActiveEmbeddingModelSummary: vi.fn().mockResolvedValue(null),
}));

// The cut-over's per-org model choice is its own suite's subject (§132 t-1253);
// here it is mocked, defaulting to the in-use path (see routeThroughEmbedText).
vi.mock('@/lib/orchestration/knowledge/embedding-switch/model-for-org', () => ({
  embeddingModelForOrg: vi.fn(),
  embedQueryForOrg: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: vi.fn(),
}));

// Import SUT and mock modules after mocks are registered
const { searchKnowledge, searchKnowledgeWithEmbedding, getPatternDetail, listPatterns } =
  await import('@/lib/orchestration/knowledge/search');
const { embedText, getActiveEmbeddingModelSummary } =
  await import('@/lib/orchestration/knowledge/embedder');
const { embeddingModelForOrg, embedQueryForOrg } =
  await import('@/lib/orchestration/knowledge/embedding-switch/model-for-org');
const { EmbeddingWidthNotIndexedError } =
  await import('@/lib/orchestration/knowledge/embedding-dimensions');
const { getOrchestrationSettings } = await import('@/lib/orchestration/settings');

// --- Helpers ---

/**
 * The in-use path, as `model-for-org` answers it outside a cut-over: no
 * switched model, and the query embedded by `embedText` exactly as before.
 * Call after `vi.resetAllMocks()`.
 */
function routeThroughEmbedText() {
  vi.mocked(embeddingModelForOrg).mockResolvedValue({ kind: 'in-use' });
  vi.mocked(embedQueryForOrg).mockImplementation((text, _answer, attribution) =>
    embedText(text, 'query', attribution)
  );
}

function makeChunk(overrides: Record<string, unknown> = {}) {
  return {
    id: 'chunk-1',
    chunkKey: 'pattern-1-overview',
    documentId: 'doc-1',
    content: 'Some content',
    chunkType: 'pattern',
    patternNumber: 1,
    patternName: 'Chain of Thought',
    section: 'overview',
    keywords: 'chain thought reasoning',
    estimatedTokens: 100,
    metadata: null,
    ...overrides,
  };
}

function makeRawRow(overrides: Record<string, unknown> = {}) {
  return {
    ...makeChunk(overrides),
    distance: 0.2,
    keyword_boost: -0.05,
    ...overrides,
  };
}

describe('searchKnowledge', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    routeThroughEmbedText();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(1536).fill(0),
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 1536,
      inputTokens: 10,
      costUsd: 0,
    });
  });

  it('should return mapped results with correct similarity calculation', async () => {
    const row = makeRawRow({ distance: 0.2, keyword_boost: -0.05 });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([row] as never);

    const results = await searchKnowledge('what is chain of thought');

    expect(results).toHaveLength(1);
    expect(results[0].chunk.id).toBe('chunk-1');
    // similarity = 1 - distance + Math.abs(keyword_boost) = 1 - 0.2 + 0.05 = 0.85
    expect(results[0].similarity).toBeCloseTo(0.85);
  });

  it('reports the query embedding’s cost and which key paid it (#1369)', async () => {
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(1536).fill(0),
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 1536,
      inputTokens: 10,
      costUsd: 0.0002,
      ownKey: true,
    });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([makeRawRow()] as never);

    const { embedding } = await searchKnowledgeWithEmbedding('what is chain of thought');

    expect(embedding).toEqual({
      model: 'text-embedding-3-small',
      provider: 'openai',
      inputTokens: 10,
      costUsd: 0.0002,
      ownKey: true,
    });
  });

  it("selects and returns each chunk's position (t-1106)", async () => {
    // Raw SQL bypasses the typed client: a column it does not select comes
    // back undefined on a chunk typed as having it.
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([makeRawRow({ position: 4 })] as never);

    const results = await searchKnowledge('what is chain of thought');

    const sql = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0][0];
    expect(sql).toContain('c.position');
    expect(results[0].chunk.position).toBe(4);
  });

  it('should return empty array when no rows are returned', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    const results = await searchKnowledge('no match query');

    expect(results).toEqual([]);
  });

  it('should use default threshold 0.8 and limit 10 when not provided', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test query');

    const [, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [string, ...unknown[]];

    // params[0] = embeddingStr ($1), params[1] = threshold ($2), params[2] = limit ($3), params[3] = model ($4)
    expect(params[1]).toBe(0.8);
    expect(params[2]).toBe(10);
  });

  it('should respect custom threshold and limit when provided', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test', undefined, 5, 0.5);

    const [, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [string, ...unknown[]];

    expect(params[1]).toBe(0.5);
    expect(params[2]).toBe(5);
  });

  it('should add chunkType filter when provided', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test', { chunkType: 'pattern' });

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];

    expect(sql).toContain('"chunkType" = $5');
    expect(params[4]).toBe('pattern');
    // Guard: column was renamed contentHash → fileHash; raw SQL bypasses Prisma's typed
    // client so column-rename drift is invisible until prod. This assertion locks in both
    // the current column name (fileHash) and the alias (documentContentHash) that the
    // downstream Citation plumbing depends on.
    expect(sql).toContain('d."fileHash" AS "documentContentHash"');
    expect(sql).toContain('c.position'); // t-1106
  });

  it('should add patternNumber filter when provided', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test', { patternNumber: 7 });

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];

    expect(sql).toContain('"patternNumber" = $5');
    expect(params[4]).toBe(7);
  });

  it('should add section filter when provided', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test', { section: 'overview' });

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];

    expect(sql).toContain('section = $5');
    expect(params[4]).toBe('overview');
  });

  it('should add documentId filter when provided', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test', { documentId: 'doc-42' });

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];

    expect(sql).toContain('"documentId" = $5');
    expect(params[4]).toBe('doc-42');
  });

  it('should place keyword param at $9 when all 4 filters are provided', async () => {
    // Param layout:
    //   $1 = embeddingStr
    //   $2 = threshold
    //   $3 = limit
    //   $4 = model (§132 t-1251)
    //   $5 = chunkType
    //   $6 = patternNumber
    //   $7 = section
    //   $8 = documentId
    //   $9 = keyword query
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test query', {
      chunkType: 'pattern',
      patternNumber: 1,
      section: 'overview',
      documentId: 'doc-1',
    });

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];

    // SQL should reference $9 for the keyword placeholder
    expect(sql).toContain('$9');

    // 11 params total: embeddingStr + threshold + limit + model + 4 filters + keyword + 2 boost weights
    expect(params).toHaveLength(11);

    // Keyword query at position 8, followed by boost weights
    expect(params[8]).toBe('test query');
    expect(typeof params[9]).toBe('number'); // kwBoostStrong
    expect(typeof params[10]).toBe('number'); // kwBoost
  });

  it('should call embedText with the search query', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('my search query');

    // Third argument is the cost attribution, forwarded from the caller —
    // `undefined` here because this test calls the search directly.
    expect(embedText).toHaveBeenCalledWith('my search query', 'query', undefined);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Vuln 1 regression: an empty `documentIds` array must NOT degrade into an
  // unfiltered KB search. The presence of the field is the signal — even when
  // empty — that the caller has explicitly chosen restricted mode.
  // ──────────────────────────────────────────────────────────────────────────

  it('collapses to system-scoped docs only when documentIds=[] and includeSystemScope=true', async () => {
    // The empty-grants restricted state: resolver returns documentIds: [] and
    // includeSystemScope: true. The WHERE clause must restrict to system docs.
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('q', { documentIds: [], includeSystemScope: true });

    const [sql] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [string, ...unknown[]];

    // The SQL builder must emit an explicit `d.scope = 'system'` predicate
    // rather than silently dropping the document-scope filter.
    expect(sql).toContain("d.scope = 'system'");
  });

  it('collapses to FALSE (no rows) when documentIds=[] and includeSystemScope is omitted', async () => {
    // Defensive: a caller that passes documentIds=[] without includeSystemScope
    // is saying "this agent has no access to any document" — the search must
    // return zero rows, not the entire KB.
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('q', { documentIds: [] });

    const [sql] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [string, ...unknown[]];

    expect(sql).toContain('FALSE');
    expect(sql).not.toContain("d.scope = 'system'");
  });

  it('emits the `(IN (...) OR scope=system)` union when documentIds is populated and includeSystemScope=true', async () => {
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('q', {
      documentIds: ['doc-a', 'doc-b'],
      includeSystemScope: true,
    });

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];

    expect(sql).toMatch(/c\."documentId" IN \(\$5, \$6\) OR d\.scope = 'system'/);
    expect(params[4]).toBe('doc-a');
    expect(params[5]).toBe('doc-b');
  });

  it('omits the document-scope clause entirely when documentIds is undefined', async () => {
    // Backwards-compat: callers that don't pass documentIds (chat capability
    // for `mode: 'full'` agents, admin search without agentId) get the
    // pre-Phase 2 unfiltered behaviour.
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('q', {});

    const [sql] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [string, ...unknown[]];

    expect(sql).not.toContain("d.scope = 'system'");
    expect(sql).not.toContain('FALSE');
    expect(sql).not.toContain('"documentId" IN');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// The model guard (§132 t-1251): search asks by model and width
// ────────────────────────────────────────────────────────────────────────────

describe('searchKnowledge — the model guard', () => {
  const embedded = (model: string, dimensions: number) => ({
    embedding: new Array(dimensions).fill(0),
    model,
    provider: 'openai-compatible',
    dimensions,
    inputTokens: 10,
    costUsd: 0,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    routeThroughEmbedText();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);
    vi.mocked(embedText).mockResolvedValue(embedded('text-embedding-3-small', 1536));
  });

  function lastQuery(): { sql: string; params: unknown[] } {
    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];
    return { sql, params };
  }

  it('reads only rows of the model that embedded the query, at its width, by the indexed cast', async () => {
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'nomic-embed-text',
      dimensions: 768,
    });
    vi.mocked(embedText).mockResolvedValue(embedded('nomic-embed-text', 768));

    await searchKnowledge('whatever');

    const { sql, params } = lastQuery();
    expect(sql).toContain(
      '(c."embeddingModel" = $4 OR c."embeddingModel" IS NULL) AND c."embeddingDimension" = 768'
    );
    expect(params[3]).toBe('nomic-embed-text');
    expect(sql).toContain('ORDER BY (c.embedding::vector(768) <=> $1::vector(768))');
    // The threshold is tested only once the width is known to match.
    expect(sql).toContain(
      '(CASE WHEN c."embeddingDimension" = 768 THEN (c.embedding::vector(768) <=> $1::vector(768)) END) < $2'
    );
    expect(sql).not.toContain('c.embedding <=> $1::vector)');
  });

  it('refuses a pinned model whose width has no index, before embedding and with no query', async () => {
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'all-minilm',
      dimensions: 384,
    });

    const refusal = searchKnowledge('whatever');
    await expect(refusal).rejects.toBeInstanceOf(EmbeddingWidthNotIndexedError);
    await expect(refusal).rejects.toThrow(/384-dimension/);
    await expect(refusal).rejects.toThrow(/Adding an index for another width/);
    expect(embedText).not.toHaveBeenCalled();
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('refuses a core width whose index is gone, rather than scan', async () => {
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith([768, 1024]) as never);
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue(null);

    await expect(searchKnowledge('whatever')).rejects.toThrow(/1536-dimension/);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('with no pin, admits the model the fallback embedded with', async () => {
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue(null);

    await searchKnowledge('whatever');

    const { sql, params } = lastQuery();
    expect(params[3]).toBe('text-embedding-3-small');
    expect(sql).toContain('c."embeddingDimension" = 1536');
  });

  it('searches by the model that embedded the query when it is not the pin', async () => {
    // The pin fell back (inactive provider row): the query was embedded by
    // the chain's model, and only that model's rows can be compared with it.
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'nomic-embed-text',
      dimensions: 768,
    });

    await searchKnowledge('whatever');

    const { sql, params } = lastQuery();
    expect(params[3]).toBe('text-embedding-3-small');
    expect(sql).toContain('c."embeddingDimension" = 1536');
  });

  it('refuses a query vector whose length is not the width its model reports', async () => {
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue(null);
    vi.mocked(embedText).mockResolvedValue({
      ...embedded('text-embedding-3-small', 1536),
      embedding: new Array(768).fill(0),
    });

    await expect(searchKnowledge('whatever')).rejects.toThrow(/at 768 dimensions/);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('two models of one width: each search binds its own model', async () => {
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue(null);
    vi.mocked(embedText).mockResolvedValueOnce(embedded('voyage-3', 1024));
    await searchKnowledge('whatever');
    vi.mocked(embedText).mockResolvedValueOnce(embedded('mxbai-embed-large', 1024));
    await searchKnowledge('whatever');

    const calls = vi.mocked(prisma.$queryRawUnsafe).mock.calls;
    expect(calls[0][4]).toBe('voyage-3');
    expect(calls[1][4]).toBe('mxbai-embed-large');
  });

  it('builds the hybrid branch on the same fragment', async () => {
    vi.mocked(getOrchestrationSettings).mockResolvedValue({
      searchConfig: { hybridEnabled: true },
    } as never);
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue(null);

    await searchKnowledge('whatever');

    const { sql } = lastQuery();
    expect(sql).toContain('WITH scored AS');
    expect(sql).toContain('c."embeddingDimension" = 1536');
    expect(sql).toContain(
      'GREATEST(0.0, 1.0 - (c.embedding::vector(1536) <=> $1::vector(1536))) AS vector_score'
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Hybrid mode (BM25-flavoured + vector blend)
// ────────────────────────────────────────────────────────────────────────────

describe('searchKnowledge — an org the cut-over already moved (§132 t-1253)', () => {
  const switchedModel = {
    modelId: 'nomic-embed-text',
    provider: 'ollama',
    dimensions: 768,
    providerModelId: 'nomic-embed-text',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    routeThroughEmbedText();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);
    // The pin is still the OLD model: the install's active model changes only
    // once every org has moved, so a search must not read it for a moved org.
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'text-embedding-3-small',
      dimensions: 1536,
    });
  });

  it('binds the switched model id at $4 and embeds the query through the switched path', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue({
      kind: 'switched',
      switchId: 'sw-1',
      model: switchedModel,
    });
    vi.mocked(embedQueryForOrg).mockResolvedValue({
      embedding: new Array(768).fill(0),
      model: 'nomic-embed-text',
      provider: 'ollama',
      dimensions: 768,
      inputTokens: 4,
      costUsd: 0,
    });

    await searchKnowledge('moved org query');

    const [sql, ...params] = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as [
      string,
      ...unknown[],
    ];
    expect(params[3]).toBe('nomic-embed-text');
    expect(sql).toContain('c."embeddingDimension" = 768');
    // The answer is what the helper embeds with; the in-use embedder is not asked.
    expect(embeddingModelForOrg).toHaveBeenCalledWith('knowledge');
    expect(embedQueryForOrg).toHaveBeenCalledWith(
      'moved org query',
      expect.objectContaining({ kind: 'switched' }),
      undefined
    );
    expect(embedText).not.toHaveBeenCalled();
    // The moved org's search does not consult the (old) pin.
    expect(getActiveEmbeddingModelSummary).not.toHaveBeenCalled();
  });

  it('refuses a switched model whose width has no index, before embedding', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue({
      kind: 'switched',
      switchId: 'sw-1',
      model: { ...switchedModel, dimensions: 999 },
    });

    await expect(searchKnowledge('q')).rejects.toBeInstanceOf(EmbeddingWidthNotIndexedError);

    expect(embedQueryForOrg).not.toHaveBeenCalled();
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('keeps the in-use path for an org not yet moved: the pin binds $4 and embedText embeds', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue({ kind: 'in-use' });
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(1536).fill(0),
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 1536,
      inputTokens: 10,
      costUsd: 0,
    });

    await searchKnowledge('unmoved org query');

    const params = (vi.mocked(prisma.$queryRawUnsafe).mock.calls[0] as unknown[]).slice(1);
    expect(params[3]).toBe('text-embedding-3-small');
    expect(embedText).toHaveBeenCalledWith('unmoved org query', 'query', undefined);
  });
});

describe('searchKnowledgeWithEmbedding — a cut-over that moved the org mid-search (§132 t-1253)', () => {
  const switchedAnswer = {
    kind: 'switched' as const,
    switchId: 'sw-1',
    model: {
      modelId: 'nomic-embed-text',
      provider: 'ollama',
      dimensions: 768,
      providerModelId: 'nomic-embed-text',
    },
  };

  /** The model id bound at $4 of the nth search query. */
  const modelBoundAt = (call: number) =>
    (vi.mocked(prisma.$queryRawUnsafe).mock.calls[call] as unknown[])[4];

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'text-embedding-3-small',
      dimensions: 1536,
    });
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(1536).fill(0),
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 1536,
      inputTokens: 10,
      costUsd: 0,
    });
    // The query is embedded with the model the answer names.
    vi.mocked(embedQueryForOrg).mockImplementation(async (text, answer, attribution) =>
      answer.kind === 'switched'
        ? {
            embedding: new Array(768).fill(0),
            model: 'nomic-embed-text',
            provider: 'ollama',
            dimensions: 768,
            inputTokens: 4,
            costUsd: 0,
          }
        : embedText(text, 'query', attribution)
    );
  });

  it('searches again with the switched model when the first search found nothing and the org has moved', async () => {
    vi.mocked(embeddingModelForOrg)
      .mockResolvedValueOnce({ kind: 'in-use' })
      .mockResolvedValueOnce(switchedAnswer);
    vi.mocked(prisma.$queryRawUnsafe)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([makeRawRow({ chunkKey: 'moved-hit' })] as never);

    const response = await searchKnowledgeWithEmbedding('late query');

    expect(embeddingModelForOrg).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    expect(modelBoundAt(0)).toBe('text-embedding-3-small');
    expect(modelBoundAt(1)).toBe('nomic-embed-text');
    // What comes back is the second search: its hit and the switched model's embedding.
    expect(response.results.map((r) => r.chunk.chunkKey)).toEqual(['moved-hit']);
    expect(response.embedding.model).toBe('nomic-embed-text');
    expect(embedQueryForOrg).toHaveBeenLastCalledWith('late query', switchedAnswer, undefined);
  });

  it('returns the empty first answer when the org is still on the model in use', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue({ kind: 'in-use' });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    const response = await searchKnowledgeWithEmbedding('nothing here');

    expect(embeddingModelForOrg).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(response.results).toEqual([]);
    expect(response.embedding.model).toBe('text-embedding-3-small');
  });

  it('searches again with the model now in use when the cut-over finished between the first query and the second ask', async () => {
    // The org was moved and the switch finished: the helper answers "in use",
    // but the model in use is now the new one, not the one the query used.
    vi.mocked(embeddingModelForOrg).mockResolvedValue({ kind: 'in-use' });
    vi.mocked(getActiveEmbeddingModelSummary)
      .mockResolvedValueOnce({ modelId: 'text-embedding-3-small', dimensions: 1536 })
      .mockResolvedValue({ modelId: 'nomic-embed-text', dimensions: 768 });
    vi.mocked(embedText)
      .mockResolvedValueOnce({
        embedding: new Array(1536).fill(0),
        model: 'text-embedding-3-small',
        provider: 'openai',
        dimensions: 1536,
        inputTokens: 10,
        costUsd: 0,
      })
      .mockResolvedValueOnce({
        embedding: new Array(768).fill(0),
        model: 'nomic-embed-text',
        provider: 'ollama',
        dimensions: 768,
        inputTokens: 4,
        costUsd: 0,
      });
    vi.mocked(prisma.$queryRawUnsafe)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([makeRawRow({ chunkKey: 'after-finish' })] as never);

    const response = await searchKnowledgeWithEmbedding('just after the switch');

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    expect(modelBoundAt(0)).toBe('text-embedding-3-small');
    expect(modelBoundAt(1)).toBe('nomic-embed-text');
    expect(response.results.map((r) => r.chunk.chunkKey)).toEqual(['after-finish']);
  });

  it('adds both query embeddings to the spend it reports when it searches twice', async () => {
    vi.mocked(embeddingModelForOrg)
      .mockResolvedValueOnce({ kind: 'in-use' })
      .mockResolvedValueOnce(switchedAnswer);
    vi.mocked(prisma.$queryRawUnsafe)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([makeRawRow()] as never);
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(1536).fill(0),
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 1536,
      inputTokens: 10,
      costUsd: 0.002,
    });

    const response = await searchKnowledgeWithEmbedding('twice');

    // 10 + 4 tokens; 0.002 + 0 USD.
    expect(response.embedding.inputTokens).toBe(14);
    expect(response.embedding.costUsd).toBeCloseTo(0.002);
  });

  it('answers, not throws, when the cut-over finishes between admitting the old pin and embedding the query', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue({ kind: 'in-use' });
    // Admitted for the old pin; the embedder already embeds with the new one.
    vi.mocked(getActiveEmbeddingModelSummary).mockResolvedValue({
      modelId: 'text-embedding-3-small',
      dimensions: 1536,
    });
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(768).fill(0),
      model: 'nomic-embed-text',
      provider: 'ollama',
      dimensions: 768,
      inputTokens: 4,
      costUsd: 0,
    });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([makeRawRow()] as never);

    const response = await searchKnowledgeWithEmbedding('at the finish');

    // The model that embedded the query is admitted in the pin's place.
    expect(response.results).toHaveLength(1);
    expect(modelBoundAt(0)).toBe('nomic-embed-text');
  });

  it('never asks again after a first search that found something', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue({ kind: 'in-use' });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([makeRawRow()] as never);

    const response = await searchKnowledgeWithEmbedding('has a hit');

    expect(response.results).toHaveLength(1);
    expect(embeddingModelForOrg).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('never asks again after a first search already made with the switched model, even with no results', async () => {
    vi.mocked(embeddingModelForOrg).mockResolvedValue(switchedAnswer);
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    const response = await searchKnowledgeWithEmbedding('moved, nothing');

    expect(response.results).toEqual([]);
    expect(embeddingModelForOrg).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(modelBoundAt(0)).toBe('nomic-embed-text');
  });
});

describe('searchKnowledge — hybrid mode', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    routeThroughEmbedText();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
    vi.mocked(embedText).mockResolvedValue({
      embedding: new Array(1536).fill(0),
      model: 'text-embedding-3-small',
      provider: 'openai',
      dimensions: 1536,
      inputTokens: 10,
      costUsd: 0,
    });
  });

  /**
   * Helper to make `getOrchestrationSettings` return a stored searchConfig
   * with the hybrid flags we want for the test.
   */
  function mockHybridSettings(opts: { hybridEnabled: boolean; bm25Weight?: number }) {
    vi.mocked(getOrchestrationSettings).mockResolvedValue({
      searchConfig: {
        keywordBoostWeight: -0.02,
        vectorWeight: 1.0,
        hybridEnabled: opts.hybridEnabled,
        bm25Weight: opts.bm25Weight,
      },
    } as never);
  }

  it('uses the hybrid SQL branch when hybridEnabled is true', async () => {
    mockHybridSettings({ hybridEnabled: true, bm25Weight: 1.0 });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('section 21 notice');

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledOnce();
    const sql = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0][0];
    expect(sql).toContain('ts_rank_cd');
    expect(sql).toContain('"searchVector"');
    expect(sql).toContain('ORDER BY final_score DESC');
    // The legacy keyword_boost CASE expression must NOT appear in hybrid mode
    expect(sql).not.toContain('AS keyword_boost');
    // Guard: column was renamed contentHash → fileHash; raw SQL bypasses Prisma's typed
    // client so column-rename drift is invisible until prod. This assertion locks in both
    // the current column name (fileHash) and the alias (documentContentHash) that the
    // downstream Citation plumbing depends on.
    expect(sql).toContain('d."fileHash" AS "documentContentHash"');
  });

  it('keeps using the legacy SQL when hybridEnabled is false (regression guard)', async () => {
    mockHybridSettings({ hybridEnabled: false });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test query');

    const sql = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0][0];
    expect(sql).toContain('AS keyword_boost');
    expect(sql).not.toContain('ts_rank_cd');
    expect(sql).not.toContain('"searchVector"');
  });

  it('keeps using the legacy SQL when no settings are stored (default behaviour preserved)', async () => {
    vi.mocked(getOrchestrationSettings).mockResolvedValue({ searchConfig: null } as never);
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test query');

    const sql = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0][0];
    expect(sql).toContain('AS keyword_boost');
    expect(sql).not.toContain('ts_rank_cd');
  });

  it('passes vectorWeight and bm25Weight as floats in the param list', async () => {
    mockHybridSettings({ hybridEnabled: true, bm25Weight: 0.7 });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('section 21');

    const params = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0].slice(1);
    // Param order: $1 embedding, $2 threshold, $3 limit, $4 model, $5 query, $6 vectorWeight, $7 bm25Weight
    expect(params[4]).toBe('section 21');
    expect(params[5]).toBe(1.0);
    expect(params[6]).toBe(0.7);
  });

  it('defaults bm25Weight to 1.0 when hybrid is enabled without an explicit weight', async () => {
    mockHybridSettings({ hybridEnabled: true });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('test');

    const params = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0].slice(1);
    expect(params[6]).toBe(1.0);
  });

  it('propagates vectorScore, keywordScore, and finalScore on each result', async () => {
    mockHybridSettings({ hybridEnabled: true, bm25Weight: 1.0 });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      {
        ...makeChunk(),
        documentName: 'Tenancy Handbook',
        distance: 0.2,
        vector_score: 0.8,
        keyword_score: 0.4,
        final_score: 1.2,
      },
    ] as never);

    const results = await searchKnowledge('section 21');

    expect(results).toHaveLength(1);
    expect(results[0].vectorScore).toBe(0.8);
    expect(results[0].keywordScore).toBe(0.4);
    expect(results[0].finalScore).toBe(1.2);
    // similarity is clamped to [0, 1]
    expect(results[0].similarity).toBe(1);
  });

  it('does not populate hybrid-only fields in vector-only mode (back-compat)', async () => {
    mockHybridSettings({ hybridEnabled: false });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      makeRawRow({ distance: 0.2, keyword_boost: -0.05, documentName: 'doc' }),
    ] as never);

    const results = await searchKnowledge('test');

    expect(results[0].similarity).toBeCloseTo(0.85);
    expect(results[0].vectorScore).toBeUndefined();
    expect(results[0].keywordScore).toBeUndefined();
    expect(results[0].finalScore).toBeUndefined();
  });

  it('resolves hybrid mode from a partial searchConfig (only hybridEnabled persisted)', async () => {
    // Regression: admin enables hybrid via the form without filling legacy
    // weights. The settings row persists `{ hybridEnabled: true }` only;
    // resolveSearchWeights must fall back to defaults for the missing fields.
    vi.mocked(getOrchestrationSettings).mockResolvedValue({
      searchConfig: { hybridEnabled: true },
    } as never);
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([] as never);

    await searchKnowledge('section 21');

    const sql = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0][0];
    const params = vi.mocked(prisma.$queryRawUnsafe).mock.calls[0].slice(1);
    expect(sql).toContain('ts_rank_cd');
    expect(sql).toContain('"searchVector"');
    // vectorWeight defaulted to 1.0, bm25Weight defaulted to 1.0
    expect(params[5]).toBe(1.0);
    expect(params[6]).toBe(1.0);
  });

  it('clamps similarity to [0, 1] for low/negative final scores', async () => {
    mockHybridSettings({ hybridEnabled: true, bm25Weight: 1.0 });
    vi.mocked(prisma.$queryRawUnsafe).mockResolvedValue([
      {
        ...makeChunk(),
        documentName: 'doc',
        distance: 0.95,
        vector_score: 0.05,
        keyword_score: 0,
        final_score: 0.05,
      },
    ] as never);

    const results = await searchKnowledge('weak match');

    expect(results[0].similarity).toBeCloseTo(0.05);
    expect(results[0].finalScore).toBeCloseTo(0.05);
  });
});

describe('getPatternDetail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
  });

  it('should return empty result when no chunks found', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    const result = await getPatternDetail(99);

    expect(result).toEqual({ patternName: null, chunks: [], totalTokens: 0 });
  });

  it('should return patternName from the first chunk', async () => {
    const chunks = [
      makeChunk({ section: 'overview', patternName: 'Test Pattern' }),
      makeChunk({ section: 'definition', patternName: 'Test Pattern', id: 'chunk-2' }),
    ];

    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue(chunks as never);

    const result = await getPatternDetail(1);

    expect(result.patternName).toBe('Test Pattern');
  });

  it('should sum estimatedTokens null-safely', async () => {
    const chunks = [
      makeChunk({ estimatedTokens: 100 }),
      makeChunk({ estimatedTokens: null, id: 'chunk-2' }),
      makeChunk({ estimatedTokens: 200, id: 'chunk-3' }),
    ];

    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue(chunks as never);

    const result = await getPatternDetail(1);

    expect(result.totalTokens).toBe(300);
  });

  it('should sort chunks by SECTION_ORDER with known sections first', async () => {
    // 'definition' is at index 3, 'overview' at index 0
    const chunks = [
      makeChunk({ section: 'definition', id: 'chunk-def' }),
      makeChunk({ section: 'overview', id: 'chunk-ov' }),
    ];

    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue(chunks as never);

    const result = await getPatternDetail(1);

    expect(result.chunks[0].id).toBe('chunk-ov');
    expect(result.chunks[1].id).toBe('chunk-def');
  });

  it('should place chunks with unknown sections at position 999 (end)', async () => {
    const chunks = [
      makeChunk({ section: 'unknown-custom-section', id: 'chunk-unknown' }),
      makeChunk({ section: 'overview', id: 'chunk-ov' }),
    ];

    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue(chunks as never);

    const result = await getPatternDetail(1);

    expect(result.chunks[0].id).toBe('chunk-ov');
    expect(result.chunks[1].id).toBe('chunk-unknown');
  });

  it('should handle chunks with null section (treated as unknown)', async () => {
    const chunks = [
      makeChunk({ section: null, id: 'chunk-null-section' }),
      makeChunk({ section: 'tldr', id: 'chunk-tldr' }),
    ];

    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue(chunks as never);

    const result = await getPatternDetail(1);

    expect(result.chunks[0].id).toBe('chunk-tldr');
    expect(result.chunks[1].id).toBe('chunk-null-section');
  });

  it('should return all chunks in result with correct totalTokens', async () => {
    const chunks = [
      makeChunk({ section: 'overview', estimatedTokens: 50 }),
      makeChunk({ section: 'TL;DR Summary', id: 'chunk-2', estimatedTokens: 75 }),
      makeChunk({ section: 'Code Examples', id: 'chunk-3', estimatedTokens: 150 }),
    ];

    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue(chunks as never);

    const result = await getPatternDetail(1);

    expect(result.chunks).toHaveLength(3);
    expect(result.totalTokens).toBe(275);
  });
});

describe('listPatterns', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(prisma.$queryRaw).mockImplementation(pgIndexesWith() as never);
  });

  it('should return empty array when no pattern groups exist', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    const result = await listPatterns();

    expect(result).toEqual([]);
  });

  it('should return summaries for each pattern group', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      {
        patternNumber: 1,
        patternName: 'Chain of Thought',
        _count: { id: 5 },
      },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany)
      .mockResolvedValueOnce([
        {
          patternNumber: 1,
          content: 'A step-by-step reasoning pattern.',
          metadata: {},
        },
      ] as never) // overviews
      .mockResolvedValueOnce([] as never); // no tldrs

    const result = await listPatterns();

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      patternNumber: 1,
      patternName: 'Chain of Thought',
      description: 'A step-by-step reasoning pattern.',
      chunkCount: 5,
    });
  });

  it('should skip groups where patternNumber is null', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      { patternNumber: null, patternName: null, _count: { id: 2 } },
      { patternNumber: 1, patternName: 'CoT', _count: { id: 3 } },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    const result = await listPatterns();

    expect(result).toHaveLength(1);
    expect(result[0].patternNumber).toBe(1);
  });

  it('should fallback patternName to "Pattern N" when group name is null', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      { patternNumber: 7, patternName: null, _count: { id: 1 } },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    const result = await listPatterns();

    expect(result[0].patternName).toBe('Pattern 7');
  });

  it('should return null description when no overview chunk exists', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      { patternNumber: 1, patternName: 'CoT', _count: { id: 2 } },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    const result = await listPatterns();

    expect(result[0].description).toBeNull();
  });

  it('should return full first paragraph from TL;DR content (no truncation)', async () => {
    const longContent = 'A'.repeat(400);
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      { patternNumber: 1, patternName: 'CoT', _count: { id: 1 } },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany)
      .mockResolvedValueOnce([{ patternNumber: 1, content: longContent, metadata: null }] as never) // overviews
      .mockResolvedValueOnce([{ patternNumber: 1, content: longContent }] as never); // tldrs

    const result = await listPatterns();

    // firstParagraph returns full content (single paragraph, no blank lines)
    expect(result[0].description).toHaveLength(400);
  });

  it('should return full first paragraph when falling back to overview', async () => {
    const longContent = 'A'.repeat(300);
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      { patternNumber: 1, patternName: 'CoT', _count: { id: 1 } },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany)
      .mockResolvedValueOnce([{ patternNumber: 1, content: longContent, metadata: null }] as never) // overviews
      .mockResolvedValueOnce([] as never); // no tldrs

    const result = await listPatterns();

    // Overview fallback also returns full first paragraph
    expect(result[0].description).toHaveLength(300);
  });

  it('should batch-fetch overviews and tldrs for multiple groups', async () => {
    vi.mocked(prisma.aiKnowledgeChunk.groupBy).mockResolvedValue([
      { patternNumber: 1, patternName: 'CoT', _count: { id: 3 } },
      { patternNumber: 2, patternName: 'ReAct', _count: { id: 4 } },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany)
      .mockResolvedValueOnce([
        {
          patternNumber: 1,
          content: 'Chain of Thought desc',
          metadata: {},
        },
        {
          patternNumber: 2,
          content: 'ReAct desc',
          metadata: {},
        },
      ] as never) // overviews
      .mockResolvedValueOnce([] as never); // no tldrs

    const result = await listPatterns();

    expect(result).toHaveLength(2);
    expect(result[0].patternNumber).toBe(1);
    expect(result[1].patternNumber).toBe(2);
    // Two batched queries (overviews + tldrs) instead of N+1
    expect(prisma.aiKnowledgeChunk.findMany).toHaveBeenCalledTimes(2);
  });
});
