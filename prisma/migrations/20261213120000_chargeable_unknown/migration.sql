-- §144 t-1240: AI use made while a process's billing setup was broken is
-- charged once a healthy process can ask the app's exempt rule
-- (.context/billing/prepaid-balances.md, "Where a debit happens").
--
-- `ai_cost_log.chargeable` gains a third state, null: not known. `logCost`
-- writes it only in a process whose billing init failed (the exempt rule was
-- rolled back with the rest of the setup, so it cannot be asked), or when
-- reading the app's AI charging threw. A healthy process's `aiChargeSettle`
-- job decides each such row once, by the app's rule then: an exempt org's
-- rows become false, every other org's true, charged as any other row.
--
-- Nullable rather than a new enum column: the three states are still one
-- fact (could this call be charged), the two known values keep their meaning
-- and every reader of `= true` is unchanged, and dropping NOT NULL is a
-- catalogue change only, with no table rewrite. Existing rows keep their
-- value; none is null.

-- AlterTable
ALTER TABLE "ai_cost_log" ALTER COLUMN "chargeable" DROP NOT NULL;

-- The settle job's one read: the oldest not-known rows that have an org,
-- whatever their age (the fault may outlast the sweep's day). Partial, so it
-- holds only those rows: empty in the normal case, which makes the job's
-- read with none a probe of an empty index, and never a scan of the table.
-- Prisma cannot model a partial index; probed by `npm run db:drift-check`
-- as A22.
CREATE INDEX "ai_cost_log_chargeable_unknown" ON "ai_cost_log"("createdAt", "id")
  WHERE "chargeable" IS NULL AND "orgId" IS NOT NULL;
