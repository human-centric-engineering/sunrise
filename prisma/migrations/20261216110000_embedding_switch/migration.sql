-- §132 t-1252: the embedding model switch — the run, its per-org progress,
-- its failed documents, and the side table holding each chunk's new vector.
-- (.context/orchestration/embedding-switch.md.)
--
-- Nothing reads these tables until an admin starts a switch, and nothing in
-- search reads them at all: search keeps answering from `ai_knowledge_chunk`
-- until the cut-over (t-1253) moves the new vectors across. So applying this
-- changes no query.
--
-- `ai_embedding_switch` is shared settings (no `orgId`, like the settings
-- singleton whose active model the switch changes). The other three hold an
-- org's data: each carries `orgId` (null for the documents of no org), the
-- `org_isolation` policy (lib/tenancy/isolation.ts orgIsolationPolicySql(),
-- verbatim), and follows the install's tenancy switch in the block at the
-- end, as 20261118120000_org_provider_keys does: an install that already ran
-- `db:tenancy:enable` gets them enabled and forced, read off `ai_agent`.
--
-- The side table's vector is a plain `vector` of the new model's width, with
-- the same CHECK as the chunk table (probe A3d): the cut-over copies
-- `embedding`, `embeddingModel`, `embeddingProvider` and `embeddingDimension`
-- onto the chunk together, and the chunk's CHECK would refuse a width that
-- disagreed. No vector index: nothing searches the side table.
-- CreateTable
CREATE TABLE "ai_embedding_switch" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'embedding',
    "fromModelId" TEXT NOT NULL,
    "fromProvider" TEXT NOT NULL,
    "fromDimensions" INTEGER NOT NULL,
    "toModelId" TEXT NOT NULL,
    "toProvider" TEXT NOT NULL,
    "toDimensions" INTEGER NOT NULL,
    "toProviderModelId" TEXT NOT NULL,
    "estimatedChunks" INTEGER NOT NULL,
    "estimatedOrgs" INTEGER NOT NULL,
    "estimatedCostUsd" DOUBLE PRECISION,
    "local" BOOLEAN NOT NULL DEFAULT false,
    "startedById" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),
    "switchedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ai_embedding_switch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_embedding_switch_org" (
    "id" TEXT NOT NULL,
    "switchId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'embedding',
    "documentsTotal" INTEGER NOT NULL DEFAULT 0,
    "documentsDone" INTEGER NOT NULL DEFAULT 0,
    "chunksTotal" INTEGER NOT NULL DEFAULT 0,
    "chunksDone" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "orgId" TEXT,

    CONSTRAINT "ai_embedding_switch_org_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_embedding_switch_failure" (
    "id" TEXT NOT NULL,
    "switchId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 1,
    "firstFailedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastFailedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" TEXT,

    CONSTRAINT "ai_embedding_switch_failure_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_knowledge_chunk_switch_vector" (
    "switchId" TEXT NOT NULL,
    "chunkId" TEXT NOT NULL,
    "embedding" vector NOT NULL,
    "embeddingModel" TEXT NOT NULL,
    "embeddingProvider" TEXT NOT NULL,
    "embeddingDimension" INTEGER NOT NULL,
    "embeddedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orgId" TEXT,

    CONSTRAINT "ai_knowledge_chunk_switch_vector_pkey" PRIMARY KEY ("switchId","chunkId")
);

-- CreateIndex
CREATE INDEX "ai_embedding_switch_state_idx" ON "ai_embedding_switch"("state");

-- CreateIndex
CREATE INDEX "ai_embedding_switch_startedById_idx" ON "ai_embedding_switch"("startedById");

-- CreateIndex
CREATE INDEX "ai_embedding_switch_org_orgId_idx" ON "ai_embedding_switch_org"("orgId");

-- CreateIndex
CREATE INDEX "ai_embedding_switch_org_switchId_orgId_idx" ON "ai_embedding_switch_org"("switchId", "orgId");

-- CreateIndex
CREATE INDEX "ai_embedding_switch_failure_orgId_idx" ON "ai_embedding_switch_failure"("orgId");

-- CreateIndex
CREATE INDEX "ai_embedding_switch_failure_documentId_idx" ON "ai_embedding_switch_failure"("documentId");

-- CreateIndex
CREATE UNIQUE INDEX "ai_embedding_switch_failure_switchId_documentId_key" ON "ai_embedding_switch_failure"("switchId", "documentId");

-- CreateIndex
CREATE INDEX "ai_knowledge_chunk_switch_vector_orgId_idx" ON "ai_knowledge_chunk_switch_vector"("orgId");

-- CreateIndex
CREATE INDEX "ai_knowledge_chunk_switch_vector_chunkId_idx" ON "ai_knowledge_chunk_switch_vector"("chunkId");

-- AddForeignKey
ALTER TABLE "ai_embedding_switch" ADD CONSTRAINT "ai_embedding_switch_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_embedding_switch_org" ADD CONSTRAINT "ai_embedding_switch_org_switchId_fkey" FOREIGN KEY ("switchId") REFERENCES "ai_embedding_switch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_embedding_switch_org" ADD CONSTRAINT "ai_embedding_switch_org_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_embedding_switch_failure" ADD CONSTRAINT "ai_embedding_switch_failure_switchId_fkey" FOREIGN KEY ("switchId") REFERENCES "ai_embedding_switch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_embedding_switch_failure" ADD CONSTRAINT "ai_embedding_switch_failure_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "ai_knowledge_document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_embedding_switch_failure" ADD CONSTRAINT "ai_embedding_switch_failure_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_knowledge_chunk_switch_vector" ADD CONSTRAINT "ai_knowledge_chunk_switch_vector_switchId_fkey" FOREIGN KEY ("switchId") REFERENCES "ai_embedding_switch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_knowledge_chunk_switch_vector" ADD CONSTRAINT "ai_knowledge_chunk_switch_vector_chunkId_fkey" FOREIGN KEY ("chunkId") REFERENCES "ai_knowledge_chunk"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_knowledge_chunk_switch_vector" ADD CONSTRAINT "ai_knowledge_chunk_switch_vector_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A side vector's recorded width is its vector's own (probe A3d).
ALTER TABLE "ai_knowledge_chunk_switch_vector"
  ADD CONSTRAINT "ai_knowledge_chunk_switch_vector_dimension_matches"
  CHECK ("embeddingDimension" = vector_dims("embedding"));

-- ai_embedding_switch_org
CREATE POLICY "org_isolation" ON "ai_embedding_switch_org"
  USING (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  )
  WITH CHECK (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  );

-- ai_embedding_switch_failure
CREATE POLICY "org_isolation" ON "ai_embedding_switch_failure"
  USING (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  )
  WITH CHECK (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  );

-- ai_knowledge_chunk_switch_vector
CREATE POLICY "org_isolation" ON "ai_knowledge_chunk_switch_vector"
  USING (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  )
  WITH CHECK (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  );

-- Follow the install's tenancy switch (see the header).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = to_regclass(format('%I.ai_agent', current_schema())) AND relrowsecurity
  ) THEN
    ALTER TABLE "ai_embedding_switch_org" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "ai_embedding_switch_org" FORCE ROW LEVEL SECURITY;
    ALTER TABLE "ai_embedding_switch_failure" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "ai_embedding_switch_failure" FORCE ROW LEVEL SECURITY;
    ALTER TABLE "ai_knowledge_chunk_switch_vector" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "ai_knowledge_chunk_switch_vector" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
