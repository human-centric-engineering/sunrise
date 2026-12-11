-- Automatic top-up pauses when the pack's price rises above the price the
-- open consent agreed (t-1229): when it did, kept apart from `topUpPausedAt`
-- so only agreeing to the terms again lifts it.
ALTER TABLE "org_billing_account" ADD COLUMN "topUpPriceRoseAt" TIMESTAMP(3);
