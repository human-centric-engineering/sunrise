/**
 * The migration that made the vector columns width-free (§132 t-1251) is held
 * to the one list of core widths, `CORE_EMBEDDING_INDEX_WIDTHS`.
 *
 * Search decides a width is served by reading the catalog for the index names
 * and definition parts that module derives; the drift check probes the same
 * names. An index the migration names differently, or builds without the cast
 * or predicate, would be one search refuses and the drift check fails on every
 * install. That the SQL applies, keeps every vector and is used by the planner
 * is proven on a real database (the migration's own run, and
 * `scripts/smoke/embedding-widths.ts`).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CORE_EMBEDDING_INDEX_WIDTHS,
  embeddingIndexName,
  embeddingStoreTable,
  type EmbeddingVectorStore,
} from '@/lib/orchestration/knowledge/embedding-dimensions';

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8');
const sql = read('prisma/migrations/20261216100000_embedding_width_free_columns/migration.sql');
/** The statements, without the header and the comments. */
const statements = sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');
const STORES: EmbeddingVectorStore[] = ['knowledge', 'message'];

describe('20261216100000_embedding_width_free_columns', () => {
  it('opens with the bypass setter, since it updates tenant-owned rows', () => {
    expect(statements.trim().startsWith("SELECT set_config('app.bypass_rls', 'on', true);")).toBe(
      true
    );
  });

  it('makes both columns a plain vector and drops the single-width indexes', () => {
    for (const store of STORES) {
      expect(statements).toContain(
        `ALTER TABLE "${embeddingStoreTable(store)}" ALTER COLUMN "embedding" TYPE vector;`
      );
    }
    expect(statements).toContain('DROP INDEX IF EXISTS "idx_knowledge_embedding";');
    expect(statements).toContain('DROP INDEX IF EXISTS "idx_message_embedding";');
  });

  it.each(CORE_EMBEDDING_INDEX_WIDTHS)(
    'creates the partial index for width %i on both tables, as search reads it',
    (width) => {
      for (const store of STORES) {
        expect(statements).toContain(
          `CREATE INDEX "${embeddingIndexName(store, width)}"\n` +
            `    ON "${embeddingStoreTable(store)}" USING hnsw (("embedding"::vector(${width})) vector_cosine_ops)\n` +
            `    WITH (m = 16, ef_construction = 64)\n` +
            `    WHERE "embeddingDimension" = ${width};`
        );
      }
    }
  );

  it('creates no embedding index outside the core list', () => {
    const created = [...statements.matchAll(/CREATE INDEX "(idx_\w+_embedding_\d+)"/g)].map(
      (m) => m[1]
    );
    const expected = CORE_EMBEDDING_INDEX_WIDTHS.flatMap((w) =>
      STORES.map((store) => embeddingIndexName(store, w))
    );
    expect(created.sort()).toEqual(expected.sort());
  });

  it("records every vector's width before the CHECK that requires it", () => {
    const fill = statements.indexOf('UPDATE "ai_knowledge_chunk"');
    const check = statements.indexOf('ai_knowledge_chunk_embedding_dimension_matches');
    expect(fill).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(fill);
    expect(statements).toContain('SET "embeddingDimension" = vector_dims("embedding")');
    expect(statements).toContain(
      'CHECK ("embedding" IS NULL OR "embeddingDimension" IS NOT DISTINCT FROM vector_dims("embedding"))'
    );
    expect(statements).toContain(
      'CHECK ("embeddingDimension" IS NOT DISTINCT FROM vector_dims("embedding"))'
    );
  });

  it('matches the schema: both columns are Unsupported("vector")', () => {
    const knowledge = read('prisma/schema/orchestration-knowledge.prisma');
    const conversations = read('prisma/schema/orchestration-conversations.prisma');
    expect(knowledge).toMatch(/^\s+embedding\s+Unsupported\("vector"\)\?$/m);
    expect(conversations).toMatch(/^\s+embedding\s+Unsupported\("vector"\)$/m);
    expect(knowledge + conversations).not.toContain('Unsupported("vector(1536)")');
  });
});
