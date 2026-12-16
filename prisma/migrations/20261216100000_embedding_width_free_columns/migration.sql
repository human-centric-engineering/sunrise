-- §132 t-1251: the two vector columns hold any width.
-- (.context/orchestration/knowledge.md, "Embedding widths and their indexes".)
--
-- `ai_knowledge_chunk.embedding` and `ai_message_embedding.embedding` were
-- fixed at vector(1536), and a model of another width needed
-- `npm run embeddings:reset`, which re-created the columns and truncated
-- everything. Each becomes a plain `vector`; every row already records its
-- model, provider and width, and search names the model and the width.
--
-- The one HNSW index per table (A3 `idx_knowledge_embedding`, A4
-- `idx_message_embedding`, baseline) indexed the column as a whole, which a
-- column of mixed widths cannot have. Each is replaced by one partial
-- expression index per width core supports (768, 1024, 1536 —
-- CORE_EMBEDDING_INDEX_WIDTHS in lib/orchestration/knowledge/embedding-dimensions.ts,
-- which a test holds to this file), same m / ef_construction as before. Search
-- filters on `"embeddingDimension" = N` and orders by `embedding::vector(N)`,
-- which is what lets the planner pick the index of its width. An app adds an
-- index for another width in its own migration, by the recipe in the doc.
--
-- `"embeddingDimension"` is set from the vector itself wherever it is null
-- (rows from before it was recorded, 1536 by construction) or disagrees, so
-- every stored vector is indexed and none is lost. Then a CHECK keeps it true:
-- a row whose recorded width is not its vector's would be filtered into a
-- search of the wrong width and fail its cast, so it is refused at the write.
--
-- Dropping the width is a catalog change (no table rewrite); the time is in
-- building the indexes over every stored vector, about 190 s for 20,000
-- vectors of 1536 at the default 64MB maintenance_work_mem on pgvector 0.6.0.
-- The whole migration is one transaction, so the ACCESS EXCLUSIVE lock the
-- ALTER takes holds both tables, reads included, until it commits (see the
-- CHANGELOG).
--
-- Opens with the bypass setter: it updates tenant-owned rows, and Prisma runs
-- a migration in one transaction (.context/tenancy/isolation.md).
SELECT set_config('app.bypass_rls', 'on', true);

DROP INDEX IF EXISTS "idx_knowledge_embedding";
DROP INDEX IF EXISTS "idx_message_embedding";

ALTER TABLE "ai_knowledge_chunk" ALTER COLUMN "embedding" TYPE vector;
ALTER TABLE "ai_message_embedding" ALTER COLUMN "embedding" TYPE vector;

UPDATE "ai_knowledge_chunk"
   SET "embeddingDimension" = vector_dims("embedding")
 WHERE "embedding" IS NOT NULL
   AND "embeddingDimension" IS DISTINCT FROM vector_dims("embedding");

UPDATE "ai_message_embedding"
   SET "embeddingDimension" = vector_dims("embedding")
 WHERE "embeddingDimension" IS DISTINCT FROM vector_dims("embedding");

ALTER TABLE "ai_knowledge_chunk"
  ADD CONSTRAINT "ai_knowledge_chunk_embedding_dimension_matches"
  CHECK ("embedding" IS NULL OR "embeddingDimension" IS NOT DISTINCT FROM vector_dims("embedding"));

ALTER TABLE "ai_message_embedding"
  ADD CONSTRAINT "ai_message_embedding_dimension_matches"
  CHECK ("embeddingDimension" IS NOT DISTINCT FROM vector_dims("embedding"));

CREATE INDEX "idx_knowledge_embedding_768"
    ON "ai_knowledge_chunk" USING hnsw (("embedding"::vector(768)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 768;

CREATE INDEX "idx_knowledge_embedding_1024"
    ON "ai_knowledge_chunk" USING hnsw (("embedding"::vector(1024)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 1024;

CREATE INDEX "idx_knowledge_embedding_1536"
    ON "ai_knowledge_chunk" USING hnsw (("embedding"::vector(1536)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 1536;

CREATE INDEX "idx_message_embedding_768"
    ON "ai_message_embedding" USING hnsw (("embedding"::vector(768)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 768;

CREATE INDEX "idx_message_embedding_1024"
    ON "ai_message_embedding" USING hnsw (("embedding"::vector(1024)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 1024;

CREATE INDEX "idx_message_embedding_1536"
    ON "ai_message_embedding" USING hnsw (("embedding"::vector(1536)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 1536;
