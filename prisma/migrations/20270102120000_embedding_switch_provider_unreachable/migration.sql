-- t-1285: since when the provider of a running embedding switch has not
-- answered, so the Embedding model card can say so. The job and the page can
-- run in different processes, so it is kept here. Null on every existing row:
-- nothing is known to be unreachable.

-- AlterTable
ALTER TABLE "ai_embedding_switch" ADD COLUMN "unreachableSince" TIMESTAMP(3);
