-- §144 t-1215: the price book AI use is charged by, and each org's pricing
-- terms (.context/billing/prepaid-balances.md, "The price book").
--
-- `price_book_version` is install-wide (no `orgId`): one price list for the
-- operator, drafted, dated and published by platform staff. Two objects
-- Prisma cannot model are added by hand below and probed by
-- `npm run db:drift-check` (A15, A16):
--
--   * `price_book_version_one_draft`, a partial unique index: one DRAFT at a
--     time, since two drafts would each be based on the same version and the
--     second publish would undo the first.
--   * `price_book_version_immutable`, a trigger: a PUBLISHED row is never
--     updated or deleted, whoever asks (Prisma, raw SQL, psql). The one
--     change it lets through is `publishedById` set to null and nothing else,
--     which the foreign key's ON DELETE SET NULL does when the person who
--     published it is erased.
--
-- `org_pricing_term` is tenant-owned and takes the `org_isolation` policy
-- (lib/tenancy/isolation.ts orgIsolationPolicySql(), verbatim), enabled and
-- forced at the end when the install's tenant-owned tables already are (read
-- off `ai_agent`), as 20261129090000_billing_usage_report does.
--
-- Nothing writes a row until an app chooses a way to charge
-- (`setAiCharging()`), so applying this changes nothing for any org.

-- CreateEnum
CREATE TYPE "PriceBookVersionStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- CreateEnum
CREATE TYPE "PricingTermKind" AS ENUM ('VERSION_PIN', 'TIER', 'MARKUP_OVERRIDE', 'OWN_KEY_FEE');

-- CreateTable
CREATE TABLE "price_book_version" (
    "id" TEXT NOT NULL,
    "number" INTEGER,
    "status" "PriceBookVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMP(3),
    "content" JSONB NOT NULL,
    "note" TEXT,
    "publishedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "price_book_version_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_pricing_term" (
    "id" TEXT NOT NULL,
    "kind" "PricingTermKind" NOT NULL,
    "versionId" TEXT,
    "tierKey" TEXT,
    "bps" INTEGER,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_pricing_term_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "price_book_version_number_key" ON "price_book_version"("number");

-- CreateIndex
CREATE INDEX "price_book_version_status_effectiveFrom_idx" ON "price_book_version"("status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "price_book_version_publishedById_idx" ON "price_book_version"("publishedById");

-- CreateIndex
CREATE INDEX "org_pricing_term_orgId_kind_effectiveFrom_idx" ON "org_pricing_term"("orgId", "kind", "effectiveFrom");

-- CreateIndex
CREATE INDEX "org_pricing_term_versionId_idx" ON "org_pricing_term"("versionId");

-- AddForeignKey
ALTER TABLE "price_book_version" ADD CONSTRAINT "price_book_version_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_pricing_term" ADD CONSTRAINT "org_pricing_term_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "price_book_version"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_pricing_term" ADD CONSTRAINT "org_pricing_term_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One draft at a time (A15).
CREATE UNIQUE INDEX "price_book_version_one_draft" ON "price_book_version"("status") WHERE "status" = 'DRAFT';

-- A published version is never changed or deleted (A16).
CREATE FUNCTION "price_book_version_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = 'PUBLISHED' THEN
    IF TG_OP = 'UPDATE'
       AND NEW."publishedById" IS NULL
       AND (to_jsonb(NEW) - 'publishedById') = (to_jsonb(OLD) - 'publishedById') THEN
      -- The person who published it was erased: the only change allowed.
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'price book version % is published and cannot be changed or deleted', OLD."id"
      USING ERRCODE = 'check_violation', HINT = 'Draft a new version and publish it instead.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "price_book_version_immutable"
  BEFORE UPDATE OR DELETE ON "price_book_version"
  FOR EACH ROW EXECUTE FUNCTION "price_book_version_immutable"();

-- org_pricing_term
CREATE POLICY "org_isolation" ON "org_pricing_term"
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
    ALTER TABLE "org_pricing_term" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "org_pricing_term" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
