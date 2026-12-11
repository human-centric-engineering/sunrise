-- t-1232: a pack's refund that failed or was cancelled at the provider after
-- the platform took credits for it. The mark (the share taken, the amount the
-- provider reports failed, when) is cleared by staff: credits given back, or
-- settled another way (counted in otherRefundMicros). No ledger entry.
ALTER TABLE "billing_payment" ADD COLUMN "refundFailedMicros" BIGINT,
ADD COLUMN "refundFailedMinor" BIGINT,
ADD COLUMN "refundFailedAt" TIMESTAMP(3),
ADD COLUMN "otherRefundMicros" BIGINT NOT NULL DEFAULT 0;
