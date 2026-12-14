-- §144 t-1244: a ledger entry is detached only once its org is gone
-- (.context/billing/prepaid-balances.md, "The ledger, lots and the balance").
--
-- `billing_ledger_entry_append_only` (A17, from 20261207100000_billing_ledger)
-- allowed one change: `orgId` set to null and nothing else, which is what the
-- foreign key's ON DELETE SET NULL does when an org is erased. It did not ask
-- whether the org was gone, and a detached entry may be deleted (the
-- retention prune deletes them). So a session holding the app's role could
-- set a live org's entry's `orgId` to null and then delete it: two
-- statements, and the org's ledger no longer added up to its balance.
--
-- The function is replaced so the null-out is allowed only when no `org` row
-- with the entry's old `orgId` exists. Inside the org's own delete the
-- foreign key's SET NULL runs after the org row is deleted, in the same
-- transaction, and the trigger's lookup sees that delete, so erasure still
-- detaches the org's entries (proved against a real database by
-- `npm run smoke:credits`). `org` has no row isolation policy, so the lookup
-- sees every org whichever org the session is acting as.
--
-- The trigger itself is unchanged: it already calls this function by name.
-- Nothing else is replaced or dropped.

CREATE OR REPLACE FUNCTION "billing_ledger_entry_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."orgId" IS NULL
       AND (to_jsonb(NEW) - 'orgId') = (to_jsonb(OLD) - 'orgId') THEN
      IF NOT EXISTS (SELECT 1 FROM "org" WHERE "id" = OLD."orgId") THEN
        -- The org was erased: its records are detached, the only change allowed.
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'billing ledger entry % belongs to an organisation that still exists and cannot be detached', OLD."id"
        USING ERRCODE = 'check_violation', HINT = 'An entry is detached only by erasing its organisation.';
    END IF;
    RAISE EXCEPTION 'billing ledger entry % cannot be changed', OLD."id"
      USING ERRCODE = 'check_violation', HINT = 'Write an ADJUSTMENT entry instead.';
  END IF;
  IF OLD."orgId" IS NOT NULL THEN
    RAISE EXCEPTION 'billing ledger entry % belongs to an organisation and cannot be deleted', OLD."id"
      USING ERRCODE = 'check_violation', HINT = 'Write an ADJUSTMENT entry instead.';
  END IF;
  RETURN OLD;
END
$$;
