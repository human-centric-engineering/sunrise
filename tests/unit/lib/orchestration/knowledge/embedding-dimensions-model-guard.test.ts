/**
 * The model guard core's searches use (§132 t-1251): which widths have an
 * index, the refusal, the admitted target and the SQL fragment both searches
 * filter and order by.
 *
 * The width-only guard apps call, `assertStoredVectorDimensions`, keeps its own
 * file (`embedding-dimensions.test.ts`), unchanged. That a real planner picks
 * the indexes, and that a row of another model is never returned, is proven on
 * a real database by `scripts/smoke/embedding-widths.ts`.
 *
 * @see lib/orchestration/knowledge/embedding-dimensions.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db/client', () => ({ prisma: { $queryRaw: vi.fn() } }));
vi.mock('@/lib/orchestration/knowledge/embedder', () => ({
  getActiveEmbeddingModelSummary: vi.fn(),
}));

import { prisma } from '@/lib/db/client';
import {
  CORE_EMBEDDING_INDEX_WIDTHS,
  EmbeddingSearchTarget,
  EmbeddingWidthNotIndexedError,
  MAX_INDEXED_EMBEDDING_WIDTH,
  assertQueryEmbeddingMatches,
  assertSearchableEmbeddingModel,
  embeddingIndexDefinitionParts,
  embeddingIndexName,
  embeddingSearchSql,
  embeddingStoreTable,
  isEmbeddingWidthSupported,
} from '@/lib/orchestration/knowledge/embedding-dimensions';
import { pgIndexRow, pgIndexesWith } from '@/tests/helpers/embedding-index-catalog';

const catalog = vi.mocked(prisma.$queryRaw);

beforeEach(() => {
  catalog.mockReset();
  catalog.mockImplementation(pgIndexesWith() as never);
});

describe('the core widths', () => {
  it('are 768, 1024 and 1536', () => {
    expect(CORE_EMBEDDING_INDEX_WIDTHS).toEqual([768, 1024, 1536]);
  });

  it('name one index per table per width', () => {
    expect(embeddingIndexName('knowledge', 768)).toBe('idx_knowledge_embedding_768');
    expect(embeddingIndexName('message', 1536)).toBe('idx_message_embedding_1536');
    expect(embeddingStoreTable('knowledge')).toBe('ai_knowledge_chunk');
    expect(embeddingStoreTable('message')).toBe('ai_message_embedding');
  });

  it('require the cast and the predicate in the definition, as Postgres prints it', () => {
    expect(embeddingIndexDefinitionParts(1024)).toEqual([
      'USING hnsw',
      '((embedding)::vector(1024)) vector_cosine_ops',
      'WHERE ("embeddingDimension" = 1024)',
    ]);
  });
});

describe('isEmbeddingWidthSupported', () => {
  it.each(CORE_EMBEDDING_INDEX_WIDTHS)('is true for core width %i with both indexes', async (w) => {
    await expect(isEmbeddingWidthSupported(w)).resolves.toBe(true);
    // It asked the catalog for exactly the two names of this width.
    expect(catalog.mock.calls[0][1]).toEqual([
      embeddingIndexName('knowledge', w),
      embeddingIndexName('message', w),
    ]);
  });

  it("is true for an app's width once its migration made both indexes", async () => {
    catalog.mockImplementation(pgIndexesWith([...CORE_EMBEDDING_INDEX_WIDTHS, 384]) as never);
    await expect(isEmbeddingWidthSupported(384)).resolves.toBe(true);
  });

  it('is false for a width with no index', async () => {
    await expect(isEmbeddingWidthSupported(384)).resolves.toBe(false);
  });

  it('is false when only one of the two tables has the index', async () => {
    catalog.mockResolvedValue([pgIndexRow('knowledge', 1536)] as never);
    await expect(isEmbeddingWidthSupported(1536)).resolves.toBe(false);
  });

  it('is false when an index of the right name lost its predicate', async () => {
    const knowledge = pgIndexRow('knowledge', 768);
    catalog.mockResolvedValue([
      { ...knowledge, def: knowledge.def.replace(/ WHERE .*$/, '') },
      pgIndexRow('message', 768),
    ] as never);
    await expect(isEmbeddingWidthSupported(768)).resolves.toBe(false);
  });

  it('is false when the name is on another table', async () => {
    catalog.mockResolvedValue([
      { ...pgIndexRow('knowledge', 768), tablename: 'ai_knowledge_chunk_old' },
      pgIndexRow('message', 768),
    ] as never);
    await expect(isEmbeddingWidthSupported(768)).resolves.toBe(false);
  });

  it.each([0, -768, 767.5, Number.NaN, MAX_INDEXED_EMBEDDING_WIDTH + 1, 3072])(
    'is false for %s without asking the catalog',
    async (w) => {
      await expect(isEmbeddingWidthSupported(w)).resolves.toBe(false);
      expect(catalog).not.toHaveBeenCalled();
    }
  );
});

describe('assertSearchableEmbeddingModel', () => {
  it('admits a model of an indexed width', async () => {
    const target = await assertSearchableEmbeddingModel({
      modelId: 'nomic-embed-text',
      dimensions: 768,
    });
    expect(target).toBeInstanceOf(EmbeddingSearchTarget);
    expect(target).toMatchObject({ modelId: 'nomic-embed-text', dimensions: 768 });
  });

  it('refuses a width with no index, naming the model, the width and the recipe', async () => {
    const refusal = assertSearchableEmbeddingModel({ modelId: 'all-minilm', dimensions: 384 });
    await expect(refusal).rejects.toBeInstanceOf(EmbeddingWidthNotIndexedError);
    await expect(refusal).rejects.toMatchObject({ modelId: 'all-minilm', width: 384 });
    await expect(refusal).rejects.toThrow(
      'Search refused: the embedding model "all-minilm" makes 384-dimension vectors, and no ' +
        'search index serves that width. Core indexes 768, 1024, 1536. Add an index for 384 on ' +
        "both vector tables in your app's own migration (recipe: .context/orchestration/knowledge.md, " +
        '"Adding an index for another width"), or pick a model of a width that has one.'
    );
  });

  it('refuses a width above 2000, saying halfvec is not used', async () => {
    await expect(
      assertSearchableEmbeddingModel({ modelId: 'text-embedding-3-large', dimensions: 3072 })
    ).rejects.toThrow(/cannot index a `vector` wider than 2000.*does not use `halfvec`/);
  });

  it('refuses a model with no id, which no row could be filtered by', async () => {
    await expect(assertSearchableEmbeddingModel({ modelId: '', dimensions: 1536 })).rejects.toThrow(
      /no id to search rows by/
    );
    expect(catalog).not.toHaveBeenCalled();
  });

  it('is the only maker of a target', () => {
    // The token is the module's own; any other value is refused.
    const forged = () =>
      new EmbeddingSearchTarget(Symbol('forged') as never, { modelId: 'm', dimensions: 768 });
    expect(forged).toThrow(/made by the guard/);
  });
});

describe('assertQueryEmbeddingMatches', () => {
  async function target() {
    return assertSearchableEmbeddingModel({ modelId: 'voyage-3', dimensions: 1024 });
  }

  it('passes a vector of the admitted model at its width', async () => {
    const t = await target();
    expect(() =>
      assertQueryEmbeddingMatches(t, {
        model: 'voyage-3',
        dimensions: 1024,
        embedding: new Array(1024).fill(0),
      })
    ).not.toThrow();
  });

  it.each([
    ['another model', { model: 'mxbai-embed-large', dimensions: 1024, length: 1024 }],
    ['another reported width', { model: 'voyage-3', dimensions: 1536, length: 1024 }],
    ['a vector of another length', { model: 'voyage-3', dimensions: 1024, length: 768 }],
  ])('refuses %s', async (_label, p) => {
    const t = await target();
    expect(() =>
      assertQueryEmbeddingMatches(t, {
        model: p.model,
        dimensions: p.dimensions,
        embedding: new Array(p.length).fill(0),
      })
    ).toThrow(/The embedding model changed during the search/);
  });
});

describe('embeddingSearchSql', () => {
  it('filters by model and width and orders by the indexed cast', async () => {
    const t = await assertSearchableEmbeddingModel({ modelId: 'm', dimensions: 1536 });
    const sql = embeddingSearchSql(t, { alias: 'e', queryParam: '$1', modelParam: '$5' });

    expect(sql.where).toBe(
      '(e."embeddingModel" = $5 OR e."embeddingModel" IS NULL) AND e."embeddingDimension" = 1536'
    );
    expect(sql.distance).toBe('(e.embedding::vector(1536) <=> $1::vector(1536))');
    expect(sql.withinDistance('$2')).toBe(
      '(CASE WHEN e."embeddingDimension" = 1536 THEN (e.embedding::vector(1536) <=> $1::vector(1536)) END) < $2'
    );
  });

  it('never writes a width the guard would not admit into the SQL', async () => {
    const t = await assertSearchableEmbeddingModel({ modelId: 'm', dimensions: 768 });
    // A target mutated after the guard (it is a plain object at run time).
    Object.assign(t, { dimensions: '768) OR 1=1 --' });
    expect(() => embeddingSearchSql(t, { alias: 'c', queryParam: '$1', modelParam: '$4' })).toThrow(
      EmbeddingWidthNotIndexedError
    );
  });
});
