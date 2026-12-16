-- §144 t-1239: a refund has no fixed effect on credits
-- (.context/billing/prepaid-balances.md, "Refunds and disputes").
--
-- `billing_payment_reversal` keeps each refund Sunrise learns of, and each
-- lost dispute, as its own row tied to the payment: its kind, the money, when
-- Sunrise learned of it, the provider's reason and note, and its credits
-- decision (undecided, or decided with what was removed, when and by whom or
-- by the app's rule). A refund the provider later reports failed is marked on
-- its row. Unique on (payment, key), so a replayed or reordered event makes
-- no second row. SetNull on the org (a financial record, as billing_payment
-- is); Cascade on the payment, which the retention job deletes only once no
-- row names it.
--
-- The share arithmetic and the failed-refund mark this replaces are gone, so
-- six columns of `billing_payment` go with them: `refundedMicros` and
-- `disputeMicros` (the lot's share the refunds and a dispute accounted for),
-- `refundFailedMicros`, `refundFailedMinor` and `refundFailedAt` (the mark,
-- t-1232), and `otherRefundMicros` (settled another way). A18 named two of
-- them, so it is dropped and added back over the amounts that stay; the
-- drift check's expected definition changes with it. Nothing of §144 is on
-- main, so no install holds a row these columns mattered to; a payment
-- already refunded on a development database gets its record (undecided, by
-- Sunrise's default) the next time the provider reports a change.
--
-- The table takes the `org_isolation` policy (lib/tenancy/isolation.ts
-- orgIsolationPolicySql(), verbatim), enabled and forced at the end when the
-- install's tenant-owned tables already are (read off `ai_agent`), as
-- 20261211140000_failed_ai_charge does. A detached row (an erased org's) is
-- seen by no org, which is what detached means.

-- CreateEnum
CREATE TYPE "BillingReversalKind" AS ENUM ('REFUND', 'DISPUTE');

-- CreateEnum
CREATE TYPE "BillingReversalDecider" AS ENUM ('RULE', 'STAFF', 'APP');

-- CreateEnum
CREATE TYPE "BillingRemovalReach" AS ENUM ('PACK', 'BALANCE', 'BELOW_ZERO');

-- A18 named two of the columns dropped below: drop it first and add it back
-- over the amounts that stay.
ALTER TABLE "billing_payment" DROP CONSTRAINT "billing_payment_amounts_nonnegative";

-- AlterTable
ALTER TABLE "billing_payment" DROP COLUMN "disputeMicros",
DROP COLUMN "otherRefundMicros",
DROP COLUMN "refundFailedAt",
DROP COLUMN "refundFailedMicros",
DROP COLUMN "refundFailedMinor",
DROP COLUMN "refundedMicros";

-- Amounts are never negative (A18, redefined without the dropped columns).
ALTER TABLE "billing_payment" ADD CONSTRAINT "billing_payment_amounts_nonnegative" CHECK (
  "expectedMinor" > 0
  AND ("amountMinor" IS NULL OR "amountMinor" >= 0)
  AND ("taxMinor" IS NULL OR "taxMinor" >= 0)
  AND "refundedMinor" >= 0
);

-- CreateTable
CREATE TABLE "billing_payment_reversal" (
    "id" TEXT NOT NULL,
    "kind" "BillingReversalKind" NOT NULL,
    "key" TEXT NOT NULL,
    "providerRef" TEXT,
    "amountMinor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "reason" TEXT,
    "note" TEXT,
    "learnedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" "BillingReversalDecider",
    "decisionReason" TEXT,
    "requestedMicros" BIGINT,
    "removedMicros" BIGINT,
    "reach" "BillingRemovalReach",
    "movementId" TEXT,
    "failedAt" TIMESTAMP(3),
    "failureSettledAt" TIMESTAMP(3),
    "givenBackMicros" BIGINT,
    "paymentId" TEXT NOT NULL,
    "orgId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_payment_reversal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_payment_reversal_orgId_decidedAt_idx" ON "billing_payment_reversal"("orgId", "decidedAt");

-- CreateIndex
CREATE INDEX "billing_payment_reversal_decidedAt_learnedAt_idx" ON "billing_payment_reversal"("decidedAt", "learnedAt");

-- CreateIndex
CREATE INDEX "billing_payment_reversal_createdAt_idx" ON "billing_payment_reversal"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "billing_payment_reversal_paymentId_key_key" ON "billing_payment_reversal"("paymentId", "key");

-- AddForeignKey
ALTER TABLE "billing_payment_reversal" ADD CONSTRAINT "billing_payment_reversal_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "billing_payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_payment_reversal" ADD CONSTRAINT "billing_payment_reversal_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- billing_payment_reversal
CREATE POLICY "org_isolation" ON "billing_payment_reversal"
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
    ALTER TABLE "billing_payment_reversal" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "billing_payment_reversal" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
