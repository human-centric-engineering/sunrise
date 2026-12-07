-- §144 t-1218: automatic top-up (.context/billing/prepaid-balances.md,
-- "Automatic top-up").
--
-- `top_up_consent` is an org OWNER's agreement to automatic charges: who,
-- when, the exact text shown and its locale, the settings agreed to and the
-- price list version the price was read from. It is a record of what was
-- agreed: SetNull on the org and on the user, so erasing either detaches it,
-- and `BACKFILL_EXEMPTIONS` (lib/tenancy/isolation.ts) keeps
-- `db:tenancy:enable` from handing a detached row to the install org.
--
-- `billing_payment.savesPaymentMethod` says a pack checkout asked the
-- provider to save the card for top-ups; `org_billing_account.
-- topUpMaximumNotifiedAt` is the month the OWNERs were last told the monthly
-- maximum stopped a top-up, so they are told once a month.
--
-- Three objects Prisma cannot model are added by hand below and probed by
-- `npm run db:drift-check`:
--
--   * `billing_payment_one_top_up_in_flight` (A19), a partial unique index:
--     at most one top-up per org `PENDING` or `NEEDS_CUSTOMER`, so two ticks
--     racing can never both charge.
--   * `top_up_consent_one_open` (A20), a partial unique index: at most one
--     consent per org that has not ended.
--   * `top_up_consent_amounts` (A21), a CHECK: the threshold is zero or
--     more, and the price and the monthly maximum above zero.
--
-- The table takes the `org_isolation` policy (lib/tenancy/isolation.ts
-- orgIsolationPolicySql(), verbatim), enabled and forced at the end when the
-- install's tenant-owned tables already are (read off `ai_agent`), as
-- 20261207120000_billing_payment does.
--
-- Nothing writes a row until an org's OWNER turns top-up on, so applying
-- this changes nothing for any org.

-- AlterTable
ALTER TABLE "billing_payment" ADD COLUMN     "savesPaymentMethod" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "org_billing_account" ADD COLUMN     "topUpMaximumNotifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "top_up_consent" (
    "id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "thresholdMicros" BIGINT NOT NULL,
    "packKey" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "priceMinor" BIGINT NOT NULL,
    "monthlyMaximumMinor" BIGINT NOT NULL,
    "maximumIncludesTax" BOOLEAN NOT NULL,
    "priceBookVersionId" TEXT NOT NULL,
    "agreedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "userId" TEXT,
    "orgId" TEXT,

    CONSTRAINT "top_up_consent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "top_up_consent_orgId_agreedAt_idx" ON "top_up_consent"("orgId", "agreedAt");

-- CreateIndex
CREATE INDEX "top_up_consent_userId_idx" ON "top_up_consent"("userId");

-- AddForeignKey
ALTER TABLE "top_up_consent" ADD CONSTRAINT "top_up_consent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "top_up_consent" ADD CONSTRAINT "top_up_consent_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Never two top-ups in flight for one org (A19).
CREATE UNIQUE INDEX "billing_payment_one_top_up_in_flight" ON "billing_payment"("orgId")
  WHERE "topUp" AND "status" IN ('PENDING', 'NEEDS_CUSTOMER');

-- At most one open consent per org (A20).
CREATE UNIQUE INDEX "top_up_consent_one_open" ON "top_up_consent"("orgId")
  WHERE "endedAt" IS NULL;

-- A consent's amounts are sane (A21).
ALTER TABLE "top_up_consent" ADD CONSTRAINT "top_up_consent_amounts" CHECK (
  "thresholdMicros" >= 0
  AND "priceMinor" > 0
  AND "monthlyMaximumMinor" > 0
);

-- top_up_consent
CREATE POLICY "org_isolation" ON "top_up_consent"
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
    ALTER TABLE "top_up_consent" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "top_up_consent" FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;
