# Prisma-unmodelled DB objects

A complete inventory of the Postgres objects Sunrise's baseline migration creates that the Prisma schema **cannot model**. Each one is managed via raw SQL in `prisma/migrations/00000000000000_baseline/migration.sql`; each is at risk of being silently dropped by future `prisma migrate dev` runs unless the generated SQL is inspected.

This doc is the canonical reference. `npm run db:drift-check` probes every row in the table below.

## Why these objects need special handling

The Prisma schema describes tables, columns (with a subset of types), simple indexes, and a small set of constraint kinds (`@unique`, `@@unique`, `@id`). It does **not** model:

- **GENERATED ALWAYS columns** — computed at write-time by Postgres from a SQL expression
- **GIN / GiST / HNSW / BRIN indexes** — only B-tree is expressed via `@@index`
- **Partial indexes** (`CREATE INDEX … WHERE …`)
- **CHECK constraints**

When `prisma migrate dev` diffs the schema against a deployed DB that contains any of these, it sees an "unknown" object and emits `DROP` statements in the generated SQL. Running that DDL silently breaks search, embedding, dedupe, or referential integrity — the schema-only test suite never notices because Prisma queries don't depend on these objects.

The mitigation is **inspect-before-apply**: every schema-folded migration's generated SQL must be hand-edited to strip the DROP lines before being applied. The drift-warning blocks above each affected model in `prisma/schema/` are the visible reminder; this doc is the canonical inventory.

## Inventory

All objects below are defined in `prisma/migrations/00000000000000_baseline/migration.sql` unless noted. The `Drop-check SQL` column is exactly what `scripts/db/check-drift.ts` runs.

| ID    | Name                                                 | Kind                      | Table                              | Drop-check SQL                                                                                                                                                                                                                                                                                     |
| ----- | ---------------------------------------------------- | ------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1    | `searchVector`                                       | GENERATED tsvector column | `ai_knowledge_chunk`               | `SELECT 1 FROM information_schema.columns WHERE table_name = 'ai_knowledge_chunk' AND column_name = 'searchVector'`                                                                                                                                                                                |
| A2    | `idx_ai_knowledge_chunk_search_vector`               | GIN index                 | `ai_knowledge_chunk`               | `SELECT 1 FROM pg_indexes WHERE indexname = 'idx_ai_knowledge_chunk_search_vector'`                                                                                                                                                                                                                |
| A3    | `idx_knowledge_embedding_{768,1024,1536}`            | partial HNSW index × 3    | `ai_knowledge_chunk`               | `SELECT indexdef FROM pg_indexes WHERE indexname = …` — one probe per width in `CORE_EMBEDDING_INDEX_WIDTHS`; the definition names `USING hnsw`, the cast `((embedding)::vector(N)) vector_cosine_ops` and `WHERE ("embeddingDimension" = N)` (from `20261216100000_embedding_width_free_columns`) |
| A3c   | `ai_knowledge_chunk_embedding_dimension_matches`     | CHECK constraint          | `ai_knowledge_chunk`               | `pg_get_constraintdef` matched exactly (same migration)                                                                                                                                                                                                                                            |
| A3d   | `ai_knowledge_chunk_switch_vector_dimension_matches` | CHECK constraint          | `ai_knowledge_chunk_switch_vector` | `pg_get_constraintdef` matched exactly (from `20261216110000_embedding_switch`, the embedding switch's side table)                                                                                                                                                                                 |
| A4    | `idx_message_embedding_{768,1024,1536}`              | partial HNSW index × 3    | `ai_message_embedding`             | as A3, on the message table (same migration)                                                                                                                                                                                                                                                       |
| A4c   | `ai_message_embedding_dimension_matches`             | CHECK constraint          | `ai_message_embedding`             | `pg_get_constraintdef` matched exactly (same migration)                                                                                                                                                                                                                                            |
| A5    | `idx_knowledge_doc_file_hash_ready`                  | partial unique index      | `ai_knowledge_document`            | `SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_knowledge_doc_file_hash_ready'` — and the definition names `"orgId"`                                                                                                                                                                       |
| A6    | `ai_workflow_execution_lease_pair_coherent`          | CHECK constraint          | `ai_workflow_execution`            | `SELECT 1 FROM pg_constraint WHERE conname = 'ai_workflow_execution_lease_pair_coherent' AND pg_get_constraintdef(oid) LIKE '%length%'`                                                                                                                                                            |
| A7    | `idx_ai_knowledge_base_single_default`               | partial unique index      | `ai_knowledge_base`                | `SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_ai_knowledge_base_single_default'` — and the definition names `"orgId"`                                                                                                                                                                    |
| A8    | `ai_knowledge_document_status_lowercase`             | CHECK constraint          | `ai_knowledge_document`            | `SELECT 1 FROM pg_constraint WHERE conname = 'ai_knowledge_document_status_lowercase'`                                                                                                                                                                                                             |
| A9    | `ai_conversation_owner_exclusive`                    | CHECK constraint          | `ai_conversation`                  | `SELECT 1 FROM pg_constraint WHERE conname = 'ai_conversation_owner_exclusive'` (from `20261006130000_conversation_owner_exclusive`)                                                                                                                                                               |
| A10   | `ai_provider_model_price_pair`                       | CHECK constraint          | `ai_provider_model`                | `SELECT 1 FROM pg_constraint WHERE conname = 'ai_provider_model_price_pair'` (from `20261014130000_provider_model_price_pair`)                                                                                                                                                                     |
| A11   | `ai_webhook_delivery_payload_idx`                    | GIN `fastupdate=off`      | `ai_webhook_delivery`              | `SELECT indexdef FROM pg_indexes WHERE indexname = 'ai_webhook_delivery_payload_idx'` — and the definition names `fastupdate=off` (from `20261015160000_delivery_payload_gin_no_fastupdate`)                                                                                                       |
| A12   | `ai_event_hook_delivery_payload_idx`                 | GIN `fastupdate=off`      | `ai_event_hook_delivery`           | `SELECT indexdef FROM pg_indexes WHERE indexname = 'ai_event_hook_delivery_payload_idx'` — and the definition names `fastupdate=off` (same migration)                                                                                                                                              |
| A13   | `data_erasure_receipt_subject_kind`                  | CHECK constraint          | `data_erasure_receipt`             | `SELECT 1 FROM pg_constraint WHERE conname = 'data_erasure_receipt_subject_kind'` (from `20261104120000_waitlist_erasure_receipt`)                                                                                                                                                                 |
| A14   | `org_subdomain_primary_is_own_live_name`             | CHECK constraint          | `org_subdomain`                    | `SELECT 1 FROM pg_constraint WHERE conname = 'org_subdomain_primary_is_own_live_name'` (from `20261201090000_org_subdomains`)                                                                                                                                                                      |
| A15   | `price_book_version_one_draft`                       | partial unique index      | `price_book_version`               | `SELECT indexdef FROM pg_indexes WHERE indexname = 'price_book_version_one_draft'` — and the definition names `WHERE (status = 'DRAFT'` (from `20261207090000_price_book`)                                                                                                                         |
| A16   | `price_book_version_immutable`                       | row trigger               | `price_book_version`               | `SELECT … FROM pg_trigger` on the table, enabled, calling the function of the same name (same migration)                                                                                                                                                                                           |
| A17   | `billing_ledger_entry_append_only`                   | row trigger               | `billing_ledger_entry`             | `SELECT … FROM pg_trigger` on the table, enabled, calling the function of the same name (from `20261207100000_billing_ledger`)                                                                                                                                                                     |
| A18   | `billing_payment_amounts_nonnegative`                | CHECK constraint          | `billing_payment`                  | `pg_get_constraintdef` matched exactly (from `20261207120000_billing_payment`, redefined by `20261213110000_refund_decisions`)                                                                                                                                                                     |
| A19   | `billing_payment_one_top_up_in_flight`               | partial unique index      | `billing_payment`                  | `SELECT indexdef FROM pg_indexes WHERE indexname = …` — unique, and the definition names the `topUp` and in-flight statuses predicate (from `20261207130000_top_up_consent`)                                                                                                                       |
| A20   | `top_up_consent_one_open`                            | partial unique index      | `top_up_consent`                   | `SELECT indexdef FROM pg_indexes WHERE indexname = …` — unique, and the definition names `WHERE ("endedAt" IS NULL)` (same migration)                                                                                                                                                              |
| A21   | `top_up_consent_amounts`                             | CHECK constraint          | `top_up_consent`                   | `pg_get_constraintdef` matched exactly (same migration)                                                                                                                                                                                                                                            |
| A22   | `ai_cost_log_chargeable_unknown`                     | partial index             | `ai_cost_log`                      | `SELECT indexdef FROM pg_indexes WHERE indexname = …` — and the definition names `WHERE ((chargeable IS NULL) AND ("orgId" IS NOT NULL))` (from `20261213120000_chargeable_unknown`)                                                                                                               |
| —     | `english` tsearch configuration                      | `pg_ts_config` row        | (system)                           | `SELECT 1 FROM pg_ts_config WHERE cfgname = 'english'`                                                                                                                                                                                                                                             |
| T_n_  | `org_isolation`                                      | RLS policy                | every tenant-owned table           | `SELECT 1 FROM pg_policies WHERE schemaname = current_schema() AND tablename = '<table>' AND policyname = 'org_isolation'`                                                                                                                                                                         |
| T_n_f | RLS enabled + forced                                 | `pg_class` flags          | every tenant-owned table           | `SELECT relrowsecurity, relforcerowsecurity FROM pg_class …` — at `TENANCY_MODE=multi` only                                                                                                                                                                                                        |

The T-series is **derived, not listed**: `tenancyDriftProbes()` in
`lib/db/drift-probes.ts` generates one policy probe per tenant-owned table
from the roster `lib/tenancy/classification.ts` reads off the generated client
(42 at the time of writing), plus an enabled-and-forced probe per table when
`TENANCY_MODE=multi`. The policies live in
`prisma/migrations/20260920120000_org_isolation_policies/migration.sql`, not
the baseline. See
[`.context/tenancy/isolation.md`](../tenancy/isolation.md#the-drift-probes--the-t-series).

### Per-object purpose

- **A1 `searchVector`** — `tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, '') || ' ' || coalesce(keywords, ''))) STORED`. Powers hybrid search (lexical + vector). Drop → lexical search returns empty everywhere; UI shows zero results for any non-embedded query.
- **A2 GIN index** on `searchVector`. Drop → lexical lookups full-table-scan; latency explodes on any non-trivial corpus.
- **A3 partial HNSW indexes** on `ai_knowledge_chunk.embedding`, one per core width (§132 t-1251): `USING hnsw ((embedding::vector(N)) vector_cosine_ops) WHERE "embeddingDimension" = N`, for N in `CORE_EMBEDDING_INDEX_WIDTHS` (`lib/orchestration/knowledge/embedding-dimensions.ts`; the probes derive from it). The column is a plain `vector`; these replace the baseline's single `idx_knowledge_embedding`. Drop one → search refuses every model of that width (`EmbeddingWidthNotIndexedError`), since it reads the catalog before it queries; an index that lost its predicate or cast fails the probe too, because the planner would never pick it. An app's index for another width is its own probe in `lib/app/db-drift.ts`.
- **A4 partial HNSW indexes** on `ai_message_embedding.embedding`. Same shape as A3; they serve conversation search, which orders by the distance alone.
- **A3c / A4c width CHECKs.** `embeddingDimension` equals `vector_dims(embedding)` (on chunks, wherever there is a vector). Search filters by the recorded width and then casts to it, so a row recorded at the wrong width would fail every search of that width with a cast error; the CHECK refuses it at the write instead. Drop → nothing fails until a writer records a wrong width.
- **A5 partial unique** `(orgId, fileHash) WHERE status = 'ready'` (per org since `20260921120000_org_scoped_slugs`, §107 t-708; `(fileHash)` before). Allows retrying a failed upload of the same content without manual cleanup, but blocks two concurrent successful uploads of the same content in one org from creating duplicate ready rows. Two orgs may each hold the same file — a global index here failed the second org's upload at the end of ingestion with a violation from a table it cannot see into. Drop → duplicate ready rows accumulate; admin UI shows fake "two copies" of the same document. The probe also checks the definition names `orgId`, since the migration re-created the index under its old name.
- **A6 lease-pair CHECK**. `(leaseToken IS NULL) = (leaseExpiresAt IS NULL)` plus `leaseToken IS NULL OR length(leaseToken) > 0`. Enforces the worker-lease invariant: a row either has both lease columns set (and the token is non-empty) or neither. Drop → orphan-sweep can leave rows with `leaseToken` set but no `leaseExpiresAt`; the sweep filters on `leaseExpiresAt < now()` so those rows are permanently stuck. The tightened predicate also blocks empty-string tokens that leak through `if (!leaseToken)` early returns.
- **A7 single-default partial unique** `(orgId) WHERE isDefault = true` (per org since `20260921120000_org_scoped_slugs`, §107 t-708; `(isDefault)` before). At most one row PER ORG may carry the default flag — the runtime invariant `getOrCreateDefaultKnowledgeBase()` and every upload path depend on; each org's first upload creates its own default. Drop → uploading code keeps going if a second `isDefault=true` row is created (e.g. by an admin SQL fix gone wrong), but new documents may route to whichever default the upsert happens to find by slug-natural-key.
- **A8 status casing CHECK**. Pins `ai_knowledge_document.status` to `('processing', 'ready', 'failed', 'pending_review')`. Catches typos / casing drift (`'Ready'` vs `'ready'`) from raw-SQL or direct-DB writes before they corrupt the upload state machine. Drop → divergent values silently break the admin UI filter and the upload status machine.
- **A9 conversation owner CHECK** (#705, t-765). `"userId" IS NULL OR "embedVisitorId" IS NULL` on `ai_conversation`: a conversation belongs to a user or to an anonymous embed visitor, never both. Visitors are kept apart from users, and a row carrying both would reach the user's Art. 15 export and Art. 17 erasure (which select on `userId`) while staying continuable by the visitor. Drop → nothing in the code writes both today, so the loss is silent until a writer or a restore does.
- **A10 price-pair CHECK** (t-774). `("inputCostPerMillionTokens" IS NULL) = ("outputCostPerMillionTokens" IS NULL)` on `ai_provider_model`: a Model Matrix row's chat prices are set as a pair or not at all. Every writer in the code checks the pair too (routes, form, audit capabilities), but two concurrent PATCHes can each pass that check and together leave half a price, and a fork script or raw-SQL write checks nothing. Half a price records the other half of every chat turn at $0. Drop → the application checks still hold for single requests, so the loss is silent until a race, a direct write or a restore produces one.
- **A11 / A12 payload GIN indexes without a pending list** (t-806). The two
  delivery tables' `payload` GIN indexes (`jsonb_path_ops`, which Prisma does
  model) carry `WITH (fastupdate = off)`, which it does not. Erasure redacts a
  person's deliveries in committed chunks, then matches them all again inside
  its 60 s transaction; with a pending list every probe of that match scanned
  the entries the rewrite had just added, and the match took 29.6 s over
  200,000 rows instead of 4.7 s. Drop (a migration that recreates either index
  and loses the option) → nothing fails at once; a heavy erasure fits or times
  out depending on when autovacuum last ran.
- **A13 receipt subject-kind CHECK** (§125 t-975). `("subjectKind" = 'account' AND "subjectUserId" IS NOT NULL) OR ("subjectKind" = 'waitlist' AND "subjectUserId" IS NULL)` on `data_erasure_receipt`. An account receipt names its account; a waitlist-only erasure names none, though the person may have a live account (an entry linked by an invitation). The readers that look a receipt up by `subjectUserId` — `finishedErasure()` and the subject export's account arm — do not read the kind. Drop → a waitlist receipt carrying a user id would be shown to that live account as an erasure of it, and an account receipt with no id could never be found by the request it finished (`finishedErasure()` would log a missing receipt for an erasure that had one).
- **A14 subdomain primary CHECK** (§140 t-1136). `"primaryOrgId" IS NULL OR ("primaryOrgId" = "orgId" AND "status" = 'LIVE')` on `org_subdomain`. The unique `primaryOrgId` is what allows one primary per org; this keeps the marker on the org's own live name. Drop → nothing fails at once: `lib/tenancy/subdomains.ts` writes the marker only there, so a row breaking it would come from a hand edit or a fork's own writer, and would make a held name, or another org's name, the host an org's links use (t-1140).
- **A15 one price book draft** (§144 t-1215). `UNIQUE (status) WHERE status = 'DRAFT'` on `price_book_version`. Two drafts would each be copied from the same version, and the second publish would undo the first. Drop → `createPriceBookDraft()` still checks first, but two admins racing would both get a draft.
- **A16 published price book version is immutable** (§144 t-1215). A `BEFORE UPDATE OR DELETE` row trigger on `price_book_version` raising on any change to a `PUBLISHED` row except `publishedById` set to null and nothing else (the foreign key's `ON DELETE SET NULL` when the publisher is erased). Drop or disable → a published price, which charges were made by, could be edited after the fact through raw SQL or a careless write; `npm run smoke:price-book` proves it holds.
- **A17 billing ledger is append-only** (§144 t-1216). A `BEFORE UPDATE OR DELETE` row trigger on `billing_ledger_entry` raising on any update except `orgId` set to null and nothing else while no `org` row has the old id (the foreign key's `ON DELETE SET NULL` when the org is erased; the org-gone condition since `20261215100000_ledger_detach_only_when_org_gone`, t-1244, so a live org's entry cannot be detached and then deleted), and on any delete of a row whose `orgId` is not null. Drop or disable → a live org's balance could stop being the sum of its ledger after a raw-SQL edit, and a charge could be rewritten after the fact; `npm run smoke:credits` proves it holds.
- **A18 a payment's amounts are never negative** (§144 t-1217). A CHECK on `billing_payment`: the expected price above zero, and every amount paid, taxed and refunded zero or more (t-1239 dropped the two share columns it also named, and redefined it over what stays). Drop it → a negative refunded amount from a bad write would read as a refund that took money back, and make a refund record of a negative amount.
- **A19 never two top-ups in flight** (§144 t-1218). `UNIQUE ("orgId") WHERE "topUp" AND status IN ('PENDING', 'NEEDS_CUSTOMER')` on `billing_payment`. Drop → `balanceTopUps` still checks first under the billing lock, but a write that skipped the lock could charge the card twice.
- **A20 one open top-up consent per org** (§144 t-1218). `UNIQUE ("orgId") WHERE "endedAt" IS NULL` on `top_up_consent`. Drop → two consents could be open at once, and the record of what the org agreed to would be ambiguous.
- **A21 a consent's amounts are sane** (§144 t-1218). A CHECK on `top_up_consent`: the threshold zero or more, the price and the monthly maximum above zero. Drop it → a bad write could record a consent to a maximum of nothing.
- **A22 not-known cost rows** (§144 t-1240). `INDEX ("createdAt", "id") WHERE "chargeable" IS NULL AND "orgId" IS NOT NULL` on `ai_cost_log`: the rows written while a process's billing init had failed, which `aiChargeSettle` decides and charges whatever their age. Empty in the normal case. Drop → nothing fails, but the job's read every tick becomes a scan of the cost log.
- **`english` tsearch config** — the GENERATED expression on A1 references `to_tsvector('english', …)`. A custom or locale-stripped Postgres install can lack it, which turns the generated expression into a runtime error on every chunk insert (write-time failure, not load-time). Worth checking before first deploy.
- **T-series `org_isolation` policies** — `prisma migrate diff` does not see policies at all: it neither lists nor drops them, so unlike the A-series a `migrate dev` cannot drop one by accident — but a hand-run `DROP POLICY`, a restore from a backup taken before the migration, or a fork's own migration can. Drop → at `single` nothing changes (the policies are dormant); at `multi` with RLS enabled the table has RLS on and **no policy**, which Postgres treats as deny-all — every query on that table returns nothing and every insert is refused. Loud, at least. The `T_n_f` flags probe is the other direction: RLS **disabled** on a table at `multi` fails open, every role reading every row, which is why it is asserted only there and asserts `FORCE` too.

## How to run the drift check

```bash
npm run db:drift-check
```

Output:

- `OK    A1 …` — green for each present object
- `FAIL  AN …` — red for each missing object, identifying the kind and table
- Exit 0 if every probe passes (9 platform + the derived T-series + any fork probes), exit 1 if any failed, exit 2 on script crash

Where this runs automatically:

- **`/pre-pr`** — runs `db:drift-check` against your local dev DB when the branch
  touches `prisma/`. This is the earliest catch: `migrate dev` already applied any
  spurious `DROP` to your local DB, so the probe fails immediately — before you push.
- **CI `smoke` job** — runs the probe after `migrate:deploy` + `seed` on a
  freshly-baselined scratch DB, as the backstop for anyone who skipped `/pre-pr`.
- **Post-deploy / pre-fork** — run after a production migrate-deploy and on fork
  install before serving traffic.

## Preventing the drop in the first place

Detection (above) is the safety net; the habit that stops the problem at the
source is **authoring**. When a migration touches a table carrying one of these
objects, generate it with:

```bash
prisma migrate dev --create-only
```

`--create-only` writes the migration **without applying it**, so you review the
SQL and delete any spurious `DROP INDEX` / `DROP CONSTRAINT` Prisma emitted for an
unmodelled object before it's ever applied or committed. Without this, `migrate
dev` applies the DROP to your local DB and bakes it into the migration in one
step — the exact path that lost the knowledge-embedding HNSW index once already
(`20260529120000_restore_knowledge_embedding_hnsw_index` was the cleanup).

There is **no Prisma config, preview feature, or plugin** that suppresses these
DROPs — `postgresqlExtensions` only manages the extension, not its indexes, and
`prisma-extension-pgvector` is a client query helper, not a migration tool. The
`--create-only` habit plus the drift probes above is the supported answer.

## Adding a new unmodelled object

When a future change requires a Postgres feature Prisma can't model:

1. **Pick the next ID** — A9, A10, etc.
2. **Add the raw SQL** to the baseline migration (or a new migration if the baseline is closed). Comment it with a heading block matching the existing A6/A7/A8 format: ID, what it enforces, why it can't be Prisma-modelled, source.
3. **Add a drift-warning comment block** above the affected `model` in `prisma/schema/`. The block must spell out the invariant in prose and warn that `prisma migrate dev` will emit DROP statements for it. Source-of-truth line must point at the baseline path.
4. **Add a row to the inventory table above** with the drop-check SQL.
5. **Add an entry to `DRIFT_OBJECTS` in `scripts/db/check-drift.ts`** so `npm run db:drift-check` probes it.
6. **Add a per-object purpose paragraph** in the section above.

The drift-warning block on the model + the row in this table + the probe in the script are the three places that must agree. Missing any one is how an object goes silently un-tracked and gets dropped on the next schema-folded `migrate dev`.

The six steps above are the **platform** path (the A-series, which Sunrise owns). A **fork** must never add its objects to `DRIFT_OBJECTS` or otherwise edit `scripts/db/check-drift.ts` — that file is platform-owned and an upstream merge would clobber the edit. Forks use the seam below instead.

## Forks: registering your own unmodelled objects

A fork can add unmodelled objects of its own: custom indexes, CHECK constraints, and the **hand-written FK constraint behind a satellite `User` table built with the plain-FK pattern** (`CUSTOMIZATION.md` §5). That pattern predates the back-relation zones (#859); a new satellite table uses a Prisma `@relation`, whose FK Prisma models, so it needs no probe. A plain FK has no `@relation`, so it is invisible to both the schema and the `onDelete` guard (`tests/unit/prisma/user-relation-on-delete.test.ts`). Without a probe, a future `migrate dev` can silently drop it (orphaning rows or breaking `eraseUser()`), and CI won't notice.

Register it in the fork-owned scaffold **`lib/app/db-drift.ts`** — one of the auto-wired `lib/app/*` seams (see `CUSTOMIZATION.md` §4). `scripts/db/check-drift.ts` calls `registerAppDriftProbes()` and probes your objects alongside the A-series; you never touch the platform script.

```typescript
// lib/app/db-drift.ts — yours to edit; Sunrise ships it empty
import { registerAppDriftProbe, tableConstraintExists } from '@/lib/db/drift-probes';

export function registerAppDriftProbes(): void {
  registerAppDriftProbe({
    name: 'AppUserProfile_userId_fkey (hand-written FK → User)',
    kind: 'FK constraint',
    table: 'AppUserProfile',
    // The 3rd arg holds the constraint definition — pin the ON DELETE action
    // so a fork can't quietly drop the GDPR cascade and pass the probe.
    probe: tableConstraintExists('AppUserProfile', 'AppUserProfile_userId_fkey', {
      contains: 'ON DELETE CASCADE',
    }),
  });
}
```

- **Probe factories** (`@/lib/db/drift-probes`): `indexExists(name)`, `tableConstraintExists(table, name, definition?)`, `constraintExists(name, definitionSubstring?)`, `columnExists(table, column)`, `generatedColumnExists(table, column)`. Each returns a `Probe` that resolves `{ ok, note? }`.
- **Constraints: use `tableConstraintExists`.** It looks the constraint up on its own table in `current_schema()`. A constraint name is unique only per table, and a `CREATE TABLE x_old (LIKE x INCLUDING ALL)` copy keeps the original's CHECK names, so a name alone can be answered by the copy after the live table has lost the constraint (#1288). Its `definition` is either the exact text `pg_get_constraintdef` returns (read it back from a migrated database; a trailing ` NOT VALID` is accepted), which is what tells a tightened CHECK from a weakened one that kept the same words, or `{ contains }` for a substring, still held to that table. A substring is the right shape for a manual FK's `onDelete` action: assert `'ON DELETE CASCADE'` / `'ON DELETE SET NULL'` so the policy that lives only in hand-written SQL is verified by something.
- **`constraintExists` (name only)** keeps working for probes already registered with it. It is scoped to `current_schema()` and fails, naming the tables, when the name is on more than one table there, so move a probe that fails that way to `tableConstraintExists`.
- **Guards:** registering a duplicate `name` within your set throws; an app probe whose `name` collides with an A-series name throws at merge time — a fork can't shadow (and thereby silently disable) a Sunrise probe.
- The seam runs everywhere `db:drift-check` does (`/pre-pr`, CI smoke, post-deploy).

## Related

- `prisma/migrations/00000000000000_baseline/migration.sql` — definitions
- `prisma/schema/` — drift-warning blocks above each affected model
- `scripts/db/check-drift.ts` — runtime probes
- `.context/database/prisma-7-baseline-bugs.md` — generator bugs the baseline also hand-folds (B-series, distinct from this A-series)
- `.context/database/migrations.md` — migration workflow (general)
