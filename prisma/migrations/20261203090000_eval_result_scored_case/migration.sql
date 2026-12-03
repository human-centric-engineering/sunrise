-- t-1180 (#1249): each evaluation result keeps a copy of the case it was
-- scored against, so editing a case no longer rewrites what past runs show.
--
-- Additive and nullable. The backfill fills a copy only where it is exact:
-- the run pinned its dataset's content hash when it was queued, and while the
-- dataset's hash still equals it, no case in the dataset has changed since, so
-- the live case is the one that was graded. Rows whose dataset has changed
-- keep NULL — the case they were scored against is no longer known — and the
-- read path says so rather than showing the current case as if it were.

-- AlterTable
ALTER TABLE "ai_evaluation_case_result" ADD COLUMN "scoredCase" JSONB;

-- Backfill
UPDATE "ai_evaluation_case_result" AS r
SET "scoredCase" = jsonb_build_object(
    'input', c."input",
    'expectedOutput', c."expectedOutput",
    'metadata', c."metadata",
    'referenceCitations', c."referenceCitations"
)
FROM "ai_evaluation_run" AS run, "ai_dataset_case" AS c, "ai_dataset" AS d
WHERE r."runId" = run."id"
  AND c."id" = r."datasetCaseId"
  AND d."id" = run."datasetId"
  AND c."datasetId" = d."id"
  AND d."contentHash" = run."datasetContentHash";
