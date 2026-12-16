/**
 * Stored-vector guards, independent of which table stores the vectors.
 *
 * Two of them. {@link assertStoredVectorDimensions} is the width-only guard
 * apps call for a vector table of their own; its name and shape are public
 * surface and stay as they are. {@link assertSearchableEmbeddingModel} is the
 * guard core's two searches use since the vector columns hold any width
 * (§132 t-1251): it refuses a width with no index, and the SQL it hands back
 * names the model and the width, so a row of another model is never compared.
 * The section after the width-only guard says more.
 *
 * What follows describes the width-only guard.
 *
 * `pgvector` fixes dimension at the column level, so changing the active
 * embedding model without re-embedding breaks *every* query against a vector
 * table with a cast error — after paying for the embedding round trip. The
 * cause (a settings change, possibly weeks earlier) is far from the symptom (a
 * cast error inside a vector query), which is what makes it expensive to
 * diagnose rather than merely broken.
 *
 * Sunrise's own knowledge corpus is guarded by `search.ts`. This module exists
 * because a fork that adds its own `vector(...)` table inherits the same failure
 * mode with none of the protection — and adding one is the *documented* path,
 * since the platform knowledge base is a global asset and per-user scoping there
 * is an anti-pattern (see `.context/orchestration/knowledge.md`). Before this,
 * the only way to get the guard was to copy it, and a copy does not learn what
 * the original learns.
 *
 * The subject is expressed as two closures rather than a Prisma delegate. That
 * keeps the guard free of delegate typing gymnastics and works for a fork whose
 * vector table is not a Prisma model at all.
 */

import { prisma } from '@/lib/db/client';
import { getActiveEmbeddingModelSummary } from '@/lib/orchestration/knowledge/embedder';

/** One `(dimension, count)` bucket of stored vectors. */
export interface StoredVectorDimensionGroup {
  /** Recorded dimension, or null on rows that predate dimension tracking. */
  dimension: number | null;
  /** How many rows sit at this dimension. */
  count: number;
}

/** What the guard needs to know about one store of vectors. */
export interface StoredVectorSubject {
  /**
   * Singular noun for a row, used in the error summary — `'chunk'` yields
   * "17 chunk(s) embedded by …". Name the thing the operator recognises.
   */
  label: string;
  /**
   * What the operator should actually run, appended to the error verbatim. A
   * mismatch is not self-explanatory: without a concrete command this reads as
   * a bug report rather than an instruction.
   */
  remediation: string;
  /**
   * Row counts bucketed by recorded dimension. Rows with no recorded dimension
   * should be excluded — they predate dimension tracking and were 1536 by
   * construction, so treating them as a mismatch would be a false alarm.
   */
  groupByDimension: () => Promise<StoredVectorDimensionGroup[]>;
  /**
   * One example model name for a mismatched dimension, so the operator sees
   * what produced those rows without spelunking. Return null when unknown.
   */
  exemplarModel: (dimension: number | null) => Promise<string | null>;
}

/**
 * Throw when stored vectors disagree with the active embedding model's
 * dimension. Call it BEFORE embedding the query — the point is to fail without
 * paying for the round trip.
 *
 * Silent no-op when no active model is set (the legacy fallback path: stored
 * vectors are 1536 by construction and the embedder produces 1536), when the
 * store is empty, and when every bucket already matches.
 *
 * Buckets rather than sampling a single row on purpose: a partially re-embedded
 * store (some rows at the old dimension, some at the new) is the state an
 * aborted reset leaves behind, and a `findFirst` that happened to land on a
 * matching row would report all-clear on a corpus that is half broken.
 */
export async function assertStoredVectorDimensions(subject: StoredVectorSubject): Promise<void> {
  const active = await getActiveEmbeddingModelSummary();
  if (!active) return;

  const groups = await subject.groupByDimension();
  if (groups.length === 0) return;

  const mismatched = groups.filter((g) => g.dimension !== active.dimensions);
  if (mismatched.length === 0) return;

  const exemplars = await Promise.all(
    mismatched.map(async (g) => ({
      dimension: g.dimension,
      count: g.count,
      model: (await subject.exemplarModel(g.dimension)) ?? 'unknown',
    }))
  );

  const summary = exemplars
    .map((e) => `${e.count} ${subject.label}(s) embedded by "${e.model}" at ${e.dimension} dims`)
    .join('; ');

  throw new Error(
    `Embedding model mismatch: the active model "${active.modelId}" produces ` +
      `${active.dimensions}-dim vectors, but the corpus contains: ${summary}. ` +
      subject.remediation
  );
}

// ─── The model guard core's searches use (§132 t-1251) ──────────────────────
//
// Both vector columns are plain `vector`, holding rows of any width side by
// side. An HNSW index serves one width only, so each table carries one partial
// expression index per width:
//
//   USING hnsw ((embedding::vector(N)) vector_cosine_ops)
//   WHERE "embeddingDimension" = N
//
// and a search names the model and the width, and orders by the same cast:
//
//   WHERE "embeddingModel" = $model AND "embeddingDimension" = N
//   ORDER BY embedding::vector(N) <=> $query::vector(N)
//
// N is written into the SQL text, never bound: a cast's width cannot be a
// parameter, and the planner proves the partial index's predicate only
// against a constant. So N comes from {@link assertSearchableEmbeddingModel},
// which admits a positive integer width that has an index on both tables.

/**
 * The widths core ships an index for, on both vector tables. **The one list**:
 * the migration that creates the indexes is held to it by a test, and the
 * drift check derives its A3 / A4 probes from it. An app indexes another width
 * in its own migration (`.context/orchestration/knowledge.md`, "Adding an
 * index for another width"), and {@link isEmbeddingWidthSupported} finds it
 * there; it does not edit this list.
 */
export const CORE_EMBEDDING_INDEX_WIDTHS: readonly number[] = [768, 1024, 1536];

/**
 * The widest `vector` pgvector's HNSW index accepts. Wider models need a
 * `halfvec` index, which core does not ship and search does not use yet
 * (§132 t-1251, a recorded call): a model wider than this is refused.
 */
export const MAX_INDEXED_EMBEDDING_WIDTH = 2000;

/** The two core tables that store vectors, by the name the indexes use. */
export type EmbeddingVectorStore = 'knowledge' | 'message';

const STORES: Record<EmbeddingVectorStore, { table: string; indexPrefix: string }> = {
  knowledge: { table: 'ai_knowledge_chunk', indexPrefix: 'idx_knowledge_embedding' },
  message: { table: 'ai_message_embedding', indexPrefix: 'idx_message_embedding' },
};

/** The table a store's vectors live in. */
export function embeddingStoreTable(store: EmbeddingVectorStore): string {
  return STORES[store].table;
}

/** The name an index for `width` on `store` has: `idx_knowledge_embedding_768`. */
export function embeddingIndexName(store: EmbeddingVectorStore, width: number): string {
  return `${STORES[store].indexPrefix}_${width}`;
}

/**
 * What an index's definition must contain, as `pg_indexes.indexdef` prints it,
 * for search to be served by it at `width`: HNSW, cosine, the cast to the
 * width, and the partial predicate on the recorded width. Shared by
 * {@link isEmbeddingWidthSupported} and the drift check.
 */
export function embeddingIndexDefinitionParts(width: number): string[] {
  return [
    'USING hnsw',
    `((embedding)::vector(${width})) vector_cosine_ops`,
    `WHERE ("embeddingDimension" = ${width})`,
  ];
}

function isIndexableWidth(width: number): boolean {
  return Number.isInteger(width) && width > 0 && width <= MAX_INDEXED_EMBEDDING_WIDTH;
}

/**
 * Whether search can serve a model of this width: an index of the shape
 * {@link embeddingIndexDefinitionParts} names exists for it on both tables.
 *
 * Read from the catalog, not from {@link CORE_EMBEDDING_INDEX_WIDTHS}: an app
 * adds a width by migration alone, and a core index a migration dropped by
 * mistake is unsupported, not a silent sequential scan. One `pg_indexes` read,
 * no row of either table; `pg_indexes` is not governed by row isolation.
 */
export async function isEmbeddingWidthSupported(width: number): Promise<boolean> {
  if (!isIndexableWidth(width)) return false;
  const names = (Object.keys(STORES) as EmbeddingVectorStore[]).map((store) => ({
    store,
    name: embeddingIndexName(store, width),
  }));
  const rows = await prisma.$queryRaw<Array<{ tablename: string; indexname: string; def: string }>>`
    SELECT tablename, indexname, indexdef AS def
    FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = ANY(${names.map((n) => n.name)})
  `;
  const parts = embeddingIndexDefinitionParts(width);
  return names.every(({ store, name }) =>
    rows.some(
      (row) =>
        row.indexname === name &&
        row.tablename === STORES[store].table &&
        parts.every((part) => row.def.includes(part))
    )
  );
}

/**
 * Refused: the model in use makes vectors of a width no index serves. Search
 * never runs a sequential scan in its place; the message names the width and
 * what to do.
 */
export class EmbeddingWidthNotIndexedError extends Error {
  readonly modelId: string;
  readonly width: number;

  constructor(modelId: string, width: number) {
    const reason =
      Number.isInteger(width) && width > MAX_INDEXED_EMBEDDING_WIDTH
        ? `pgvector cannot index a \`vector\` wider than ${MAX_INDEXED_EMBEDDING_WIDTH}, and search ` +
          `does not use \`halfvec\` indexes yet. Pick a model of ${MAX_INDEXED_EMBEDDING_WIDTH} ` +
          `dimensions or fewer.`
        : `Core indexes ${CORE_EMBEDDING_INDEX_WIDTHS.join(', ')}. Add an index for ${width} ` +
          `on both vector tables in your app's own migration (recipe: ` +
          `.context/orchestration/knowledge.md, "Adding an index for another width"), ` +
          `or pick a model of a width that has one.`;
    super(
      `Search refused: the embedding model "${modelId}" makes ${width}-dimension vectors, ` +
        `and no search index serves that width. ${reason}`
    );
    this.name = 'EmbeddingWidthNotIndexedError';
    this.modelId = modelId;
    this.width = width;
  }
}

/** A model to search with: its id as stored on rows, and its width. */
export interface EmbeddingSearchModel {
  modelId: string;
  dimensions: number;
}

/** Held by this module alone: the only way to construct an {@link EmbeddingSearchTarget}. */
const ADMITTED: unique symbol = Symbol('embedding-search-target');

/**
 * A model {@link assertSearchableEmbeddingModel} admitted. Only the guard makes
 * one (the constructor takes a token no other module holds), and
 * {@link embeddingSearchSql} takes nothing else, so a search cannot build its
 * SQL without passing the guard.
 */
export class EmbeddingSearchTarget implements EmbeddingSearchModel {
  readonly modelId: string;
  readonly dimensions: number;

  constructor(token: typeof ADMITTED, model: EmbeddingSearchModel) {
    if (token !== ADMITTED) throw new Error('An embedding search target is made by the guard.');
    this.modelId = model.modelId;
    this.dimensions = model.dimensions;
  }
}

/**
 * The guard both core searches call before they query: admit the model, or
 * refuse it with {@link EmbeddingWidthNotIndexedError} when no index serves
 * its width. Call it before embedding the query where the model is known
 * first, so a refusal costs no embedding.
 *
 * It compares the model, not only the width: the SQL it enables
 * ({@link embeddingSearchSql}) reads only rows of this model, so a store
 * holding two models, of the same width or not, answers from the model in use.
 */
export async function assertSearchableEmbeddingModel(
  model: EmbeddingSearchModel
): Promise<EmbeddingSearchTarget> {
  if (!model.modelId) {
    throw new Error('Search refused: the embedding model has no id to search rows by.');
  }
  if (!(await isEmbeddingWidthSupported(model.dimensions))) {
    throw new EmbeddingWidthNotIndexedError(model.modelId, model.dimensions);
  }
  return new EmbeddingSearchTarget(ADMITTED, model);
}

/**
 * Throw unless the query vector came from the admitted model at its width. A
 * query vector of one model compared with rows of another ranks noise; one of
 * another width fails its cast. The embedder resolves its model again on every
 * call, so a settings change between the guard and the embedding lands here.
 */
export function assertQueryEmbeddingMatches(
  target: EmbeddingSearchTarget,
  produced: { model: string; dimensions: number; embedding: readonly number[] }
): void {
  if (
    produced.model !== target.modelId ||
    produced.dimensions !== target.dimensions ||
    produced.embedding.length !== target.dimensions
  ) {
    throw new Error(
      `Search refused: the query was embedded by "${produced.model}" at ` +
        `${produced.embedding.length} dimensions, but the search was admitted for ` +
        `"${target.modelId}" at ${target.dimensions}. The embedding model changed during ` +
        `the search; search again.`
    );
  }
}

/** The SQL a search names its model and width with. */
export interface EmbeddingSearchSql {
  /** The filter: rows of the model (or of no recorded model) at the width. */
  where: string;
  /** Cosine distance by the indexed expression: for `ORDER BY` and the select list. */
  distance: string;
  /**
   * `distance < threshold`, safe in a `WHERE`: Postgres may evaluate a
   * `WHERE`'s terms in any order, and the cast fails on a row of another
   * width, so the distance is computed only once the width is known to match.
   */
  withinDistance: (thresholdParam: string) => string;
}

/**
 * The fragment both core searches filter and order by.
 *
 * `alias` is the vector table's alias in the query; `queryParam` and
 * `modelParam` are the placeholders the caller binds the query vector (as a
 * pgvector literal) and `target.modelId` to.
 *
 * Rows with no recorded model match the model in use: they predate the
 * column, were made by the install's model of the day, and were compared with
 * every query before (§132 t-1251, a recorded call). Their width was filled in
 * by the migration that made the columns width-free.
 */
export function embeddingSearchSql(
  target: EmbeddingSearchTarget,
  params: { alias: string; queryParam: string; modelParam: string }
): EmbeddingSearchSql {
  const n = target.dimensions;
  // The guard admitted it; this keeps anything else out of the SQL text.
  if (!isIndexableWidth(n)) throw new EmbeddingWidthNotIndexedError(target.modelId, n);
  const a = params.alias;
  const distance = `(${a}.embedding::vector(${n}) <=> ${params.queryParam}::vector(${n}))`;
  return {
    where:
      `(${a}."embeddingModel" = ${params.modelParam} OR ${a}."embeddingModel" IS NULL) ` +
      `AND ${a}."embeddingDimension" = ${n}`,
    distance,
    withinDistance: (thresholdParam) =>
      `(CASE WHEN ${a}."embeddingDimension" = ${n} THEN ${distance} END) < ${thresholdParam}`,
  };
}
