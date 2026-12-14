-- §144 t-1216: an org's prepaid account, its lots and its ledger
-- (.context/billing/prepaid-balances.md, "The ledger, lots and the balance").
--
-- `org_billing_account` is one row per org, made on first need, and is the
-- lock every balance writer takes FOR UPDATE. It cascades with its org: the
-- counter and the top-up settings are live state.
--
-- `billing_lot` and `billing_ledger_entry` are financial records: SetNull on
-- the org, as `ai_cost_log` is, so erasing an org detaches them rather than
-- deleting them. A detached row has a null org, so the `org_isolation`
-- policy shows it to no org, and `BACKFILL_EXEMPTIONS`
-- (lib/tenancy/isolation.ts) keeps `db:tenancy:enable` from handing it to
-- the install org.
--
-- One object Prisma cannot model is added by hand below and probed by
-- `npm run db:drift-check` (A17):
--
--   * `billing_ledger_entry_append_only`, a trigger: an entry is never
--     updated, except by an org's erasure setting `orgId` to null and
--     nothing else (the foreign key's ON DELETE SET NULL), and never deleted
--     while it has an org. So a live org's ledger cannot be changed or cut
--     short, and the retention job can still delete a detached record.
--
-- Each table takes the `org_isolation` policy (lib/tenancy/isolation.ts
-- orgIsolationPolicySql(), verbatim), enabled and forced at the end when the
-- install's tenant-owned tables already are (read off `ai_agent`), as
-- 20261207090000_price_book does.
--
-- Nothing writes a row until an app chooses a way to charge
-- (`setAiCharging()`), so applying this changes nothing for any org.

-- CreateEnum
CREATE TYPE "BillingLotKind" AS ENUM ('PURCHASE', 'OFFLINE_PURCHASE', 'ALLOWANCE', 'GRANT', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "BillingEntryKind" AS ENUM ('PURCHASE', 'OFFLINE_PURCHASE', 'ALLOWANCE', 'GRANT', 'USAGE', 'ACTIVITY', 'ADJUSTMENT', 'ACTIVITY_REVERSED', 'EXPIRY', 'REFUND', 'DISPUTE', 'SHORTFALL_SETTLED');

-- CreateTable
CREATE TABLE "org_billing_account" (
    "id" TEXT NOT NULL,
    "currency" TEXT,
    "balanceMicros" BIGINT NOT NULL DEFAULT 0,
    "chargedThrough" TIMESTAMP(3) NOT NULL,
    "topUpEnabled" BOOLEAN NOT NULL DEFAULT false,
    "topUpThresholdMicros" BIGINT,
    "topUpPackKey" TEXT,
    "topUpMonthlyMaximumMinor" BIGINT,
    "topUpDueAt" TIMESTAMP(3),
    "topUpPausedAt" TIMESTAMP(3),
    "orgId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_billing_account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_lot" (
    "id" TEXT NOT NULL,
    "kind" "BillingLotKind" NOT NULL,
    "amountMicros" BIGINT NOT NULL,
    "remainingMicros" BIGINT NOT NULL,
    "moneyValueMinor" BIGINT NOT NULL DEFAULT 0,
    "currency" TEXT,
    "expiresAt" TIMESTAMP(3),
    "priceBookVersionId" TEXT,
    "planKey" TEXT,
    "periodStart" TIMESTAMP(3),
    "reference" TEXT,
    "reason" TEXT,
    "orgId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_lot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_ledger_entry" (
    "id" TEXT NOT NULL,
    "kind" "BillingEntryKind" NOT NULL,
    "amountMicros" BIGINT NOT NULL,
    "balanceAfterMicros" BIGINT NOT NULL,
    "movementId" TEXT NOT NULL,
    "part" INTEGER NOT NULL DEFAULT 0,
    "lotId" TEXT,
    "settledMicros" BIGINT,
    "costLogId" TEXT,
    "activityKey" TEXT,
    "operation" TEXT,
    "idempotencyKey" TEXT,
    "reason" TEXT,
    "reversesEntryId" TEXT,
    "priceBookVersionId" TEXT,
    "ruleKey" TEXT,
    "tierKey" TEXT,
    "markupBps" INTEGER,
    "usedFallback" BOOLEAN NOT NULL DEFAULT false,
    "lateVersion" BOOLEAN NOT NULL DEFAULT false,
    "ownKey" BOOLEAN NOT NULL DEFAULT false,
    "notCharged" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "orgId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_ledger_entry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "org_billing_account_orgId_key" ON "org_billing_account"("orgId");

-- CreateIndex
CREATE INDEX "billing_lot_orgId_remainingMicros_idx" ON "billing_lot"("orgId", "remainingMicros");

-- CreateIndex
CREATE INDEX "billing_lot_priceBookVersionId_idx" ON "billing_lot"("priceBookVersionId");

-- CreateIndex
CREATE INDEX "billing_lot_createdAt_idx" ON "billing_lot"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "billing_lot_orgId_planKey_periodStart_key" ON "billing_lot"("orgId", "planKey", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "billing_ledger_entry_reversesEntryId_key" ON "billing_ledger_entry"("reversesEntryId");

-- CreateIndex
CREATE INDEX "billing_ledger_entry_orgId_occurredAt_idx" ON "billing_ledger_entry"("orgId", "occurredAt");

-- CreateIndex
CREATE INDEX "billing_ledger_entry_lotId_idx" ON "billing_ledger_entry"("lotId");

-- CreateIndex
CREATE INDEX "billing_ledger_entry_movementId_idx" ON "billing_ledger_entry"("movementId");

-- CreateIndex
CREATE INDEX "billing_ledger_entry_priceBookVersionId_idx" ON "billing_ledger_entry"("priceBookVersionId");

-- CreateIndex
CREATE INDEX "billing_ledger_entry_createdAt_idx" ON "billing_ledger_entry"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "billing_ledger_entry_costLogId_part_key" ON "billing_ledger_entry"("costLogId", "part");

-- CreateIndex
CREATE UNIQUE INDEX "billing_ledger_entry_orgId_activityKey_idempotencyKey_key" ON "billing_ledger_entry"("orgId", "activityKey", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "org_billing_account" ADD CONSTRAINT "org_billing_account_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_lot" ADD CONSTRAINT "billing_lot_priceBookVersionId_fkey" FOREIGN KEY ("priceBookVersionId") REFERENCES "price_book_version"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_lot" ADD CONSTRAINT "billing_lot_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_ledger_entry" ADD CONSTRAINT "billing_ledger_entry_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "billing_lot"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_ledger_entry" ADD CONSTRAINT "billing_ledger_entry_reversesEntryId_fkey" FOREIGN KEY ("reversesEntryId") REFERENCES "billing_ledger_entry"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_ledger_entry" ADD CONSTRAINT "billing_ledger_entry_priceBookVersionId_fkey" FOREIGN KEY ("priceBookVersionId") REFERENCES "price_book_version"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_ledger_entry" ADD CONSTRAINT "billing_ledger_entry_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- An entry is append-only (A17).
CREATE FUNCTION "billing_ledger_entry_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."orgId" IS NULL
       AND (to_jsonb(NEW) - 'orgId') = (to_jsonb(OLD) - 'orgId') THEN
      -- The org was erased: its records are detached, the only change allowed.
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'billing ledger entry % cannot be changed', OLD."id"
      USING ERRCODE = 'check_violation', HINT = 'Write an ADJUSTMENT entry instead.';
  END IF;
  IF OLD."orgId" IS NOT NULL THEN
    RAISE EXCEPTION 'billing ledger entry % belongs to an organisation and cannot be deleted', OLD."id"
      USING ERRCODE = 'check_violation', HINT = 'Write an ADJUSTMENT entry instead.';
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER "billing_ledger_entry_append_only"
  BEFORE UPDATE OR DELETE ON "billing_ledger_entry"
  FOR EACH ROW EXECUTE FUNCTION "billing_ledger_entry_append_only"();

-- org_billing_account
CREATE POLICY "org_isolation" ON "org_billing_account"
  USING (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  )
  WITH CHECK (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  );

-- billing_lot
CREATE POLICY "org_isolation" ON "billing_lot"
  USING (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  )
  WITH CHECK (
    current_setting('app.bypass_rls', true) = 'on'
    OR "orgId" = NULLIF(current_setting('app.current_org', true), '')
  );

-- billing_ledger_entry
CREATE POLICY "org_isolation" ON "billing_ledger_entry"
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
    ALTER TABLE "org_billing_account" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "org_billing_account" FORCE ROW LEVEL SECURITY;
    ALTER TABLE "billing_lot" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "billing_lot" FORCE ROW LEVEL SECURITY;
    ALTER TABLE "billing_ledger_entry" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "billing_ledger_entry" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
