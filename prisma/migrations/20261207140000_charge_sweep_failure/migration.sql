-- t-1224: when the AI charge sweep began failing for an org. Set on the first
-- failed run, cleared by the next run that succeeds; config health lists an
-- org whose value is 24 hours old or more.
ALTER TABLE "org_billing_account" ADD COLUMN "chargeSweepFailingSince" TIMESTAMP(3);
