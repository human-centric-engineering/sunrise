-- §144 t-1235: AI use made while its org was exempt, or before the app chose a
-- way to charge, is never charged (.context/billing/prepaid-balances.md,
-- "Where a debit happens").
--
-- `ai_cost_log.chargeable` says whether the call could be charged when it was
-- made. `logCost` sets it in the same insert as the row, so it holds for a
-- call whose inline charge never ran; the sweep and the inline charge charge
-- only a chargeable row.
--
-- Every existing row takes false: none was made under this rule, so use from
-- before it (charging off, or an exempt org) is never charged. A constant
-- default, so Postgres adds the column without rewriting the table.
--
-- Except a charge already waiting (t-1233): its charge was tried, which the
-- old code did only for an org it charged, so it stays owed and is retried
-- as before rather than settled as never chargeable.

-- AlterTable
ALTER TABLE "ai_cost_log" ADD COLUMN     "chargeable" BOOLEAN NOT NULL DEFAULT false;

UPDATE "ai_cost_log" SET "chargeable" = true
WHERE "id" IN (SELECT "costLogId" FROM "failed_ai_charge");
