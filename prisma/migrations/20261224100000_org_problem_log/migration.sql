-- t-1269 (sunrise#1560): the problem log. One row per failure that happened
-- in an org, with the reference the person was shown
-- (.context/errors/problem-log.md).
--
-- The row holds no exception text, stack, request body or words from a
-- caller. Cascade on the org; SetNull on the person, so erasing them keeps
-- the org's entry and drops who.
--
-- `org_problem` is tenant-owned and takes the `org_isolation` policy
-- (lib/tenancy/isolation.ts orgIsolationPolicySql(), verbatim), enabled and
-- forced at the end when the install's tenant-owned tables already are (read
-- off `ai_agent`), as 20261211140000_failed_ai_charge does.
--
-- Only adds a table. Nothing writes a row until something fails.

-- CreateTable
CREATE TABLE "org_problem" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "userId" TEXT,
    "relatedKind" TEXT,
    "relatedId" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_problem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "org_problem_orgId_createdAt_idx" ON "org_problem"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "org_problem_reference_createdAt_idx" ON "org_problem"("reference", "createdAt");

-- CreateIndex
CREATE INDEX "org_problem_userId_idx" ON "org_problem"("userId");

-- CreateIndex
CREATE INDEX "org_problem_createdAt_idx" ON "org_problem"("createdAt");

-- AddForeignKey
ALTER TABLE "org_problem" ADD CONSTRAINT "org_problem_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_problem" ADD CONSTRAINT "org_problem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- org_problem
CREATE POLICY "org_isolation" ON "org_problem"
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
    ALTER TABLE "org_problem" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "org_problem" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
