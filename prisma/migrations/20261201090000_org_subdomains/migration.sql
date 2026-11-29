-- §140 t-1136: an org's subdomains on the install's parent domain, the
-- 90-day holds on names that stopped being live, and the names platform
-- staff have blocked. Nothing routes on these yet (t-1138), and nothing
-- writes a row until an org claims a name, so applying this changes nothing.
--
-- `org_subdomain` is tenant-owned and takes the `org_isolation` policy
-- (lib/tenancy/isolation.ts orgIsolationPolicySql(), verbatim). As with
-- 20261127090000_org_billing_subscription, the block at the end enables and
-- forces it when the install's tenant-owned tables already are. Its unique
-- `name` index spans every org whatever the policy lets a read see, which is
-- what decides two concurrent claims of one name.
--
-- `org_subdomain_hold` and `org_subdomain_blocked_name` are system models
-- (lib/tenancy/classification.ts): every claim reads them before any org's
-- name is free, so they take no policy.
--
-- The CHECK keeps the primary marker honest: `primaryOrgId` is the row's own
-- org, and only on a live name. Prisma does not model CHECK constraints and
-- does not drop them on a later diff.

-- CreateEnum
CREATE TYPE "OrgSubdomainStatus" AS ENUM ('LIVE', 'HELD_FOR_REVIEW');

-- CreateTable
CREATE TABLE "org_subdomain" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "OrgSubdomainStatus" NOT NULL DEFAULT 'LIVE',
    "primaryOrgId" TEXT,
    "liveAt" TIMESTAMP(3),
    "claimedById" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_subdomain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_subdomain_hold" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "orgId" TEXT,
    "revoked" BOOLEAN NOT NULL DEFAULT false,
    "heldUntil" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_subdomain_hold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_subdomain_blocked_name" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "blockedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_subdomain_blocked_name_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "org_subdomain_name_key" ON "org_subdomain"("name");

-- CreateIndex
CREATE UNIQUE INDEX "org_subdomain_primaryOrgId_key" ON "org_subdomain"("primaryOrgId");

-- CreateIndex
CREATE INDEX "org_subdomain_orgId_idx" ON "org_subdomain"("orgId");

-- CreateIndex
CREATE INDEX "org_subdomain_status_createdAt_idx" ON "org_subdomain"("status", "createdAt");

-- CreateIndex
CREATE INDEX "org_subdomain_claimedById_idx" ON "org_subdomain"("claimedById");

-- CreateIndex
CREATE INDEX "org_subdomain_reviewedById_idx" ON "org_subdomain"("reviewedById");

-- CreateIndex
CREATE UNIQUE INDEX "org_subdomain_hold_name_key" ON "org_subdomain_hold"("name");

-- CreateIndex
CREATE INDEX "org_subdomain_hold_orgId_heldUntil_idx" ON "org_subdomain_hold"("orgId", "heldUntil");

-- CreateIndex
CREATE UNIQUE INDEX "org_subdomain_blocked_name_name_key" ON "org_subdomain_blocked_name"("name");

-- CreateIndex
CREATE INDEX "org_subdomain_blocked_name_blockedById_idx" ON "org_subdomain_blocked_name"("blockedById");

-- AddForeignKey
ALTER TABLE "org_subdomain" ADD CONSTRAINT "org_subdomain_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_subdomain" ADD CONSTRAINT "org_subdomain_claimedById_fkey" FOREIGN KEY ("claimedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_subdomain" ADD CONSTRAINT "org_subdomain_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_subdomain_hold" ADD CONSTRAINT "org_subdomain_hold_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_subdomain_blocked_name" ADD CONSTRAINT "org_subdomain_blocked_name_blockedById_fkey" FOREIGN KEY ("blockedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A primary is the org's own live name.
ALTER TABLE "org_subdomain" ADD CONSTRAINT "org_subdomain_primary_is_own_live_name"
  CHECK ("primaryOrgId" IS NULL OR ("primaryOrgId" = "orgId" AND "status" = 'LIVE'));

-- org_subdomain
CREATE POLICY "org_isolation" ON "org_subdomain"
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
    ALTER TABLE "org_subdomain" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "org_subdomain" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
