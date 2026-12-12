-- §144: the subscription's currency, as the provider last reported it.
--
-- The webhook keeps it on the org's subscription row, and an org whose
-- billing account has no currency yet buys packs in it, when the app sells
-- in it (`orgCurrency()`, lib/billing/balance/packs.ts).
ALTER TABLE "org_billing_subscription" ADD COLUMN "currency" TEXT;

-- §144 t-1222: the ledger export pages every org's entries by
-- ("occurredAt", "id"); the (orgId, occurredAt) index serves one org only.
CREATE INDEX "billing_ledger_entry_occurredAt_id_idx" ON "billing_ledger_entry"("occurredAt", "id");
