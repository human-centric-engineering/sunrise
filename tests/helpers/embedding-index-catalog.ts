/**
 * A stand-in for the `pg_indexes` read `isEmbeddingWidthSupported()` makes
 * (§132 t-1251), for tests that mock `prisma.$queryRaw`.
 *
 * Answers the tagged-template call the guard sends — its one bound value is the
 * list of index names asked for — with a row, in the definition Postgres
 * prints, for each name whose width is in `widths` on both vector tables.
 */
import {
  CORE_EMBEDDING_INDEX_WIDTHS,
  embeddingIndexName,
  embeddingStoreTable,
  type EmbeddingVectorStore,
} from '@/lib/orchestration/knowledge/embedding-dimensions';

export interface PgIndexRow {
  tablename: string;
  indexname: string;
  def: string;
}

/** The row `pg_indexes` holds for a width's index as the migration makes it. */
export function pgIndexRow(store: EmbeddingVectorStore, width: number): PgIndexRow {
  const indexname = embeddingIndexName(store, width);
  const tablename = embeddingStoreTable(store);
  return {
    tablename,
    indexname,
    def:
      `CREATE INDEX ${indexname} ON public.${tablename} USING hnsw ` +
      `(((embedding)::vector(${width})) vector_cosine_ops) WITH (m='16', ef_construction='64') ` +
      `WHERE ("embeddingDimension" = ${width})`,
  };
}

/** A `$queryRaw` implementation answering for indexes at `widths`. */
export function pgIndexesWith(
  widths: readonly number[] = CORE_EMBEDDING_INDEX_WIDTHS
): (strings: TemplateStringsArray, ...values: unknown[]) => Promise<PgIndexRow[]> {
  const rows = widths.flatMap((w) => [pgIndexRow('knowledge', w), pgIndexRow('message', w)]);
  return (_strings, ...values) => {
    const names = Array.isArray(values[0]) ? values[0] : [];
    return Promise.resolve(rows.filter((r) => names.includes(r.indexname)));
  };
}
