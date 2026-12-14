-- §144 t-1217: one-off payments at the payment provider, and the lot each
-- one adds (.context/billing/prepaid-balances.md, "Buying a pack" and
-- "Refunds and disputes").
--
-- `billing_payment` is one row per pack checkout (and, with t-1218, per
-- top-up). Pack checkout inserts it `PENDING` before calling the provider;
-- the webhook brings it to the provider's state. It is a financial record:
-- SetNull on the org, as `billing_lot` is, so erasing an org detaches it
-- rather than deleting it, and `BACKFILL_EXEMPTIONS`
-- (lib/tenancy/isolation.ts) keeps `db:tenancy:enable` from handing a
-- detached row to the install org.
--
-- `billing_lot.paymentId` names the payment a PURCHASE lot came from, and is
-- unique: one lot per payment, whatever order or how often the provider's
-- events arrive.
--
-- One object Prisma cannot model is added by hand below and probed by
-- `npm run db:drift-check` (A18):
--
--   * `billing_payment_amounts_nonnegative`, a CHECK: a price is above zero,
--     and every amount paid, taxed, refunded or taken back is zero or more.
--
-- The table takes the `org_isolation` policy (lib/tenancy/isolation.ts
-- orgIsolationPolicySql(), verbatim), enabled and forced at the end when the
-- install's tenant-owned tables already are (read off `ai_agent`), as
-- 20261207100000_billing_ledger does.
--
-- Nothing writes a row until an app sells packs, so applying this changes
-- nothing for any org.

-- CreateEnum
CREATE TYPE "BillingPaymentStatus" AS ENUM ('PENDING', 'NEEDS_CUSTOMER', 'PAID', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "BillingPaymentDispute" AS ENUM ('NONE', 'OPEN', 'WON', 'LOST');

-- AlterTable
ALTER TABLE "billing_lot" ADD COLUMN     "paymentId" TEXT;

-- CreateTable
CREATE TABLE "billing_payment" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "paymentRef" TEXT,
    "invoiceRef" TEXT,
    "packKey" TEXT NOT NULL,
    "priceBookVersionId" TEXT NOT NULL,
    "status" "BillingPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "currency" TEXT NOT NULL,
    "expectedMinor" BIGINT NOT NULL,
    "taxInclusive" BOOLEAN NOT NULL,
    "amountMinor" BIGINT,
    "taxMinor" BIGINT,
    "refundedMinor" BIGINT NOT NULL DEFAULT 0,
    "refundedMicros" BIGINT NOT NULL DEFAULT 0,
    "dispute" "BillingPaymentDispute" NOT NULL DEFAULT 'NONE',
    "disputeMicros" BIGINT,
    "disputeAppliedAt" TIMESTAMP(3),
    "topUp" BOOLEAN NOT NULL DEFAULT false,
    "paidAt" TIMESTAMP(3),
    "orgId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_payment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_payment_orgId_status_createdAt_idx" ON "billing_payment"("orgId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "billing_payment_createdAt_idx" ON "billing_payment"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "billing_payment_provider_paymentRef_key" ON "billing_payment"("provider", "paymentRef");

-- CreateIndex
CREATE UNIQUE INDEX "billing_lot_paymentId_key" ON "billing_lot"("paymentId");

-- AddForeignKey
ALTER TABLE "billing_lot" ADD CONSTRAINT "billing_lot_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "billing_payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_payment" ADD CONSTRAINT "billing_payment_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Amounts are never negative (A18).
ALTER TABLE "billing_payment" ADD CONSTRAINT "billing_payment_amounts_nonnegative" CHECK (
  "expectedMinor" > 0
  AND ("amountMinor" IS NULL OR "amountMinor" >= 0)
  AND ("taxMinor" IS NULL OR "taxMinor" >= 0)
  AND "refundedMinor" >= 0
  AND "refundedMicros" >= 0
  AND ("disputeMicros" IS NULL OR "disputeMicros" >= 0)
);

-- billing_payment
CREATE POLICY "org_isolation" ON "billing_payment"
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
    ALTER TABLE "billing_payment" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "billing_payment" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
