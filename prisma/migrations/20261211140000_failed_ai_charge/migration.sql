-- §144 t-1233: a failed AI charge is kept until it is charged or written
-- off (.context/billing/prepaid-balances.md, "Where a debit happens").
--
-- `failed_ai_charge` holds one row per cost row whose charge was tried and
-- failed: when it first and last failed, and the last error's class or code
-- (never its message). The sweep retries it whatever its age and deletes it
-- once the charge goes through; staff writing it off record a zero entry and
-- delete it. Cascade on the org: live state, not a financial record.
--
-- The table takes the `org_isolation` policy (lib/tenancy/isolation.ts
-- orgIsolationPolicySql(), verbatim), enabled and forced at the end when the
-- install's tenant-owned tables already are (read off `ai_agent`), as
-- 20261207130000_top_up_consent does.
--
-- Nothing writes a row until a charge fails, so applying this changes
-- nothing for any org.

-- CreateTable
CREATE TABLE "failed_ai_charge" (
    "id" TEXT NOT NULL,
    "costLogId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "activityKey" TEXT,
    "ownKey" BOOLEAN NOT NULL DEFAULT false,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "firstFailedAt" TIMESTAMP(3) NOT NULL,
    "lastFailedAt" TIMESTAMP(3) NOT NULL,
    "lastError" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "failed_ai_charge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "failed_ai_charge_costLogId_key" ON "failed_ai_charge"("costLogId");

-- CreateIndex
CREATE INDEX "failed_ai_charge_orgId_lastFailedAt_idx" ON "failed_ai_charge"("orgId", "lastFailedAt");

-- CreateIndex
CREATE INDEX "failed_ai_charge_firstFailedAt_idx" ON "failed_ai_charge"("firstFailedAt");

-- AddForeignKey
ALTER TABLE "failed_ai_charge" ADD CONSTRAINT "failed_ai_charge_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- failed_ai_charge
CREATE POLICY "org_isolation" ON "failed_ai_charge"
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
    ALTER TABLE "failed_ai_charge" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "failed_ai_charge" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
