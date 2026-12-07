-- §144 t-1221: billing AI use after the period (postpaid).
--
-- The subscription's currency, as the provider last reported it. Under
-- postpaid AI charging the webhook writes it to the org's billing account, and
-- config health compares the two once a charge exists.
ALTER TABLE "org_billing_subscription" ADD COLUMN "currency" TEXT;

-- §144 t-1222: the ledger export pages every org's entries by
-- ("occurredAt", "id"); the (orgId, occurredAt) index serves one org only.
CREATE INDEX "billing_ledger_entry_occurredAt_id_idx" ON "billing_ledger_entry"("occurredAt", "id");
