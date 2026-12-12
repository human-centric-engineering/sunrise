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

-- AlterTable
ALTER TABLE "ai_cost_log" ADD COLUMN     "chargeable" BOOLEAN NOT NULL DEFAULT false;
