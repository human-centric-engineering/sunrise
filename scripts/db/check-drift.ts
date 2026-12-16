/**
 * Database drift check.
 *
 * Probes the deployed DB for every raw-SQL object the Prisma schema cannot
 * model and reports whether each is present. The baseline migration creates
 * each one, but `prisma migrate dev` against a schema-folded DB will silently
 * emit DROP statements for them on every schema-diff run — this script is
 * the canonical post-migration sanity check.
 *
 * Reads `DATABASE_URL` from the environment (loaded from `.env.local` via the
 * project's `lib/db/client` singleton). Exits 0 if every probe succeeds,
 * non-zero on the first failure.
 *
 * Three probe sets run together: Sunrise's own A-series (`DRIFT_OBJECTS`
 * below), the T-series derived from the tenant-owned roster (one
 * `org_isolation` policy probe per table, plus an enabled-and-forced probe at
 * `TENANCY_MODE=multi` — never a hand-written row; see
 * `tenancyDriftProbes`), and any fork-registered probes
 * (`lib/app/db-drift.ts`). Forks register their own unmodelled objects there
 * — they never edit this platform script. The probe primitives and registry
 * live in `@/lib/db/drift-probes`.
 *
 * Runs under `runAsSystem`: the probes are raw catalog reads (`pg_indexes`,
 * `pg_class`, `pg_policies`, `information_schema` — none of them
 * RLS-governed), and at `multi` the chokepoint refuses a raw op with no
 * context. It connects through the app client (`DATABASE_URL`), so the
 * bypass GUC changes nothing about what it can see; it is the scope that
 * lets the probes run at all.
 *
 * Usage:
 *   npm run db:drift-check
 *
 * Optional environment variables:
 *   REFERENCE_DATABASE_URL — if set, prints a hint to run
 *     `atlas schema diff` against the named DB as a second verification.
 *     This script doesn't shell out to atlas itself; it only nudges.
 *
 * FORK NOTE — this script runs your seam rather than asserting on it. Probes
 * registered in `lib/app/db-drift.ts` execute alongside Sunrise's A-series and
 * are reported in the same pass, so a failing probe of yours fails this script.
 * `mergeDriftProbes` throws if one of your names shadows an A-series name, so
 * name yours for your own objects. Nothing in this file needs editing.
 *
 * See `.context/database/prisma-unmodelled-objects.md` for the inventory.
 */

import { registerAppDriftProbes } from '@/lib/app/db-drift';
import { prisma } from '@/lib/db/client';
import {
  tableConstraintExists,
  generatedColumnExists,
  getAppDriftProbes,
  indexExists,
  triggerExists,
  mergeDriftProbes,
  tenancyDriftProbes,
  type DriftObject,
  type Probe,
} from '@/lib/db/drift-probes';
import { logger } from '@/lib/logging';
import {
  CORE_EMBEDDING_INDEX_WIDTHS,
  embeddingIndexDefinitionParts,
  embeddingIndexName,
  embeddingStoreTable,
  type EmbeddingVectorStore,
} from '@/lib/orchestration/knowledge/embedding-dimensions';
import { tenantOwnedModels } from '@/lib/tenancy/classification';
import { isMultiTenant, runAsSystem } from '@/lib/tenancy/context';

/**
 * Probe that the 'english' tsearch configuration exists. A custom or
 * locale-stripped Postgres install can lack it, which silently turns the
 * baseline's `to_tsvector('english', …)` expression into a runtime error
 * on every chunk insert.
 */
const englishTsConfigExists: Probe = async () => {
  const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*)::bigint AS count
    FROM pg_ts_config
    WHERE cfgname = 'english'
  `;
  return { ok: Number(rows[0]?.count ?? 0n) === 1 };
};

/**
 * One probe per core width for a vector table's partial HNSW index: present,
 * and defined as search needs it — HNSW, cosine, the cast to the width and the
 * predicate on the recorded width (`embeddingIndexDefinitionParts`). An index
 * of the right name that lost its predicate would serve no search.
 */
function embeddingIndexProbes(store: EmbeddingVectorStore, series: 'A3' | 'A4'): DriftObject[] {
  return CORE_EMBEDDING_INDEX_WIDTHS.map((width) => {
    const indexName = embeddingIndexName(store, width);
    return {
      name: `${series} ${indexName}`,
      kind: 'partial HNSW index',
      table: embeddingStoreTable(store),
      probe: async () => {
        for (const part of embeddingIndexDefinitionParts(width)) {
          const result = await indexExists(indexName, part)();
          if (!result.ok) return result;
        }
        return { ok: true };
      },
    };
  });
}

/**
 * Sunrise's own (platform-owned) unmodelled objects — the A-series. Forks add
 * their own via `lib/app/db-drift.ts`, never by editing this array.
 */
const DRIFT_OBJECTS: DriftObject[] = [
  {
    name: 'A1 searchVector (GENERATED tsvector column)',
    kind: 'column',
    table: 'ai_knowledge_chunk',
    // `generatedColumnExists`, not `columnExists`: the failure this probe
    // exists for is a migration recreating the column as a plain tsvector,
    // which leaves a same-named column that is never populated. Existence
    // alone cannot see that.
    probe: generatedColumnExists('ai_knowledge_chunk', 'searchVector'),
  },
  {
    name: 'A2 idx_ai_knowledge_chunk_search_vector',
    kind: 'GIN index',
    table: 'ai_knowledge_chunk',
    probe: indexExists('idx_ai_knowledge_chunk_search_vector'),
  },
  // A3 / A4: one partial HNSW index per core width on each vector table, and
  // the CHECK that keeps each row's recorded width its vector's (§132
  // t-1251). Derived from CORE_EMBEDDING_INDEX_WIDTHS, never listed by hand.
  ...embeddingIndexProbes('knowledge', 'A3'),
  ...embeddingIndexProbes('message', 'A4'),
  {
    name: 'A3c ai_knowledge_chunk_embedding_dimension_matches',
    kind: 'CHECK constraint',
    table: 'ai_knowledge_chunk',
    probe: tableConstraintExists(
      'ai_knowledge_chunk',
      'ai_knowledge_chunk_embedding_dimension_matches',
      'CHECK (((embedding IS NULL) OR (NOT ("embeddingDimension" IS DISTINCT FROM vector_dims(embedding)))))'
    ),
  },
  {
    // The embedding switch's side table (§132 t-1252): the cut-over copies a
    // side vector and its width onto the chunk together, so they must agree.
    name: 'A3d ai_knowledge_chunk_switch_vector_dimension_matches',
    kind: 'CHECK constraint',
    table: 'ai_knowledge_chunk_switch_vector',
    probe: tableConstraintExists(
      'ai_knowledge_chunk_switch_vector',
      'ai_knowledge_chunk_switch_vector_dimension_matches',
      'CHECK (("embeddingDimension" = vector_dims(embedding)))'
    ),
  },
  {
    name: 'A4c ai_message_embedding_dimension_matches',
    kind: 'CHECK constraint',
    table: 'ai_message_embedding',
    probe: tableConstraintExists(
      'ai_message_embedding',
      'ai_message_embedding_dimension_matches',
      'CHECK ((NOT ("embeddingDimension" IS DISTINCT FROM vector_dims(embedding))))'
    ),
  },
  {
    name: 'A5 idx_knowledge_doc_file_hash_ready (per org)',
    kind: 'partial unique index',
    table: 'ai_knowledge_document',
    probe: indexExists('idx_knowledge_doc_file_hash_ready', '"orgId"'),
  },
  {
    name: 'A6 ai_workflow_execution_lease_pair_coherent (tightened)',
    kind: 'CHECK constraint',
    table: 'ai_workflow_execution',
    probe: tableConstraintExists(
      'ai_workflow_execution',
      'ai_workflow_execution_lease_pair_coherent',
      'CHECK (((("leaseToken" IS NULL) = ("leaseExpiresAt" IS NULL)) AND (("leaseToken" IS NULL) OR (length("leaseToken") > 0))))'
    ),
  },
  {
    name: 'A7 idx_ai_knowledge_base_single_default (per org)',
    kind: 'partial unique index',
    table: 'ai_knowledge_base',
    probe: indexExists('idx_ai_knowledge_base_single_default', '"orgId"'),
  },
  {
    name: 'A8 ai_knowledge_document_status_lowercase',
    kind: 'CHECK constraint',
    table: 'ai_knowledge_document',
    probe: tableConstraintExists(
      'ai_knowledge_document',
      'ai_knowledge_document_status_lowercase',
      "CHECK ((status = ANY (ARRAY['processing'::text, 'ready'::text, 'failed'::text, 'pending_review'::text, 'cleaning'::text])))"
    ),
  },
  {
    name: 'A9 ai_conversation_owner_exclusive',
    kind: 'CHECK constraint',
    table: 'ai_conversation',
    probe: tableConstraintExists(
      'ai_conversation',
      'ai_conversation_owner_exclusive',
      'CHECK ((("userId" IS NULL) OR ("embedVisitorId" IS NULL)))'
    ),
  },
  {
    name: 'A10 ai_provider_model_price_pair',
    kind: 'CHECK constraint',
    table: 'ai_provider_model',
    probe: tableConstraintExists(
      'ai_provider_model',
      'ai_provider_model_price_pair',
      'CHECK ((("inputCostPerMillionTokens" IS NULL) = ("outputCostPerMillionTokens" IS NULL)))'
    ),
  },
  {
    // A storage option, not an object: Prisma models the index but not its
    // `WITH (...)`, so a migration that recreated it would drop the option
    // silently, and a heavy erasure would again depend on autovacuum (t-806).
    name: 'A11 ai_webhook_delivery_payload_idx (fastupdate=off)',
    kind: 'GIN index storage option',
    table: 'ai_webhook_delivery',
    probe: indexExists('ai_webhook_delivery_payload_idx', 'fastupdate=off'),
  },
  {
    name: 'A12 ai_event_hook_delivery_payload_idx (fastupdate=off)',
    kind: 'GIN index storage option',
    table: 'ai_event_hook_delivery',
    probe: indexExists('ai_event_hook_delivery_payload_idx', 'fastupdate=off'),
  },
  {
    // An account receipt names its account and a waitlist receipt (§125
    // t-975) none: the readers that look one up by subjectUserId do not read
    // the kind.
    name: 'A13 data_erasure_receipt_subject_kind',
    kind: 'CHECK constraint',
    table: 'data_erasure_receipt',
    probe: tableConstraintExists(
      'data_erasure_receipt',
      'data_erasure_receipt_subject_kind',
      `CHECK (((("subjectKind" = 'account'::text) AND ("subjectUserId" IS NOT NULL)) OR (("subjectKind" = 'waitlist'::text) AND ("subjectUserId" IS NULL))))`
    ),
  },
  {
    // An org's primary marker sits on its own live name (§140 t-1136): the
    // routes and the promotion on revoke never write it anywhere else.
    name: 'A14 org_subdomain_primary_is_own_live_name',
    kind: 'CHECK constraint',
    table: 'org_subdomain',
    probe: tableConstraintExists(
      'org_subdomain',
      'org_subdomain_primary_is_own_live_name',
      `CHECK ((("primaryOrgId" IS NULL) OR (("primaryOrgId" = "orgId") AND (status = 'LIVE'::"OrgSubdomainStatus"))))`
    ),
  },
  {
    // One price book draft at a time (§144 t-1215): two would each copy the
    // same version, and the second publish would undo the first.
    name: 'A15 price_book_version_one_draft',
    kind: 'partial unique index',
    table: 'price_book_version',
    // Unique, and partial on DRAFT: a plain index of the same name and
    // predicate would vouch for a guarantee it does not give.
    probe: async () => {
      const unique = await indexExists('price_book_version_one_draft', 'CREATE UNIQUE INDEX')();
      if (!unique.ok) return unique;
      return indexExists('price_book_version_one_draft', `WHERE (status = 'DRAFT'`)();
    },
  },
  {
    // A published price book version is never changed or deleted (§144
    // t-1215): the trigger refuses it, through Prisma or raw SQL alike.
    name: 'A16 price_book_version_immutable',
    kind: 'row trigger',
    table: 'price_book_version',
    probe: triggerExists(
      'price_book_version',
      'price_book_version_immutable',
      'price_book_version_immutable'
    ),
  },
  {
    // A billing ledger entry is never changed, and never deleted while it has
    // an org (§144 t-1216): the trigger refuses it, through Prisma or raw SQL.
    name: 'A17 billing_ledger_entry_append_only',
    kind: 'row trigger',
    table: 'billing_ledger_entry',
    probe: triggerExists(
      'billing_ledger_entry',
      'billing_ledger_entry_append_only',
      'billing_ledger_entry_append_only'
    ),
  },
  {
    // A payment's amounts are never negative (§144 t-1217; redefined by
    // t-1239's migration without the share columns it dropped).
    name: 'A18 billing_payment_amounts_nonnegative',
    kind: 'CHECK constraint',
    table: 'billing_payment',
    probe: tableConstraintExists(
      'billing_payment',
      'billing_payment_amounts_nonnegative',
      'CHECK ((("expectedMinor" > 0) AND (("amountMinor" IS NULL) OR ("amountMinor" >= 0)) AND (("taxMinor" IS NULL) OR ("taxMinor" >= 0)) AND ("refundedMinor" >= 0)))'
    ),
  },
  {
    // Never two top-ups in flight for one org (§144 t-1218): two ticks racing
    // would otherwise both charge the card. Unique, and partial on the
    // in-flight statuses: a plain index would refuse every second top-up.
    name: 'A19 billing_payment_one_top_up_in_flight',
    kind: 'partial unique index',
    table: 'billing_payment',
    probe: async () => {
      const unique = await indexExists(
        'billing_payment_one_top_up_in_flight',
        'CREATE UNIQUE INDEX'
      )();
      if (!unique.ok) return unique;
      return indexExists(
        'billing_payment_one_top_up_in_flight',
        `WHERE ("topUp" AND (status = ANY (ARRAY['PENDING'::"BillingPaymentStatus", 'NEEDS_CUSTOMER'::"BillingPaymentStatus"])))`
      )();
    },
  },
  {
    // At most one open top-up consent per org (§144 t-1218): the record of
    // what the org agreed to is never ambiguous.
    name: 'A20 top_up_consent_one_open',
    kind: 'partial unique index',
    table: 'top_up_consent',
    probe: async () => {
      const unique = await indexExists('top_up_consent_one_open', 'CREATE UNIQUE INDEX')();
      if (!unique.ok) return unique;
      return indexExists('top_up_consent_one_open', 'WHERE ("endedAt" IS NULL)')();
    },
  },
  {
    // A consent's amounts are sane (§144 t-1218).
    name: 'A21 top_up_consent_amounts',
    kind: 'CHECK constraint',
    table: 'top_up_consent',
    probe: tableConstraintExists(
      'top_up_consent',
      'top_up_consent_amounts',
      'CHECK ((("thresholdMicros" >= 0) AND ("priceMinor" > 0) AND ("monthlyMaximumMinor" > 0)))'
    ),
  },
  {
    // The settle job's read of not-known cost rows (§144 t-1240): partial on
    // `chargeable IS NULL`, so it is empty while no billing init has failed
    // and the job's read with none is a probe of an empty index. Dropped,
    // the job still works, but each tick scans the cost log for null rows.
    name: 'A22 ai_cost_log_chargeable_unknown',
    kind: 'partial index',
    table: 'ai_cost_log',
    probe: indexExists(
      'ai_cost_log_chargeable_unknown',
      'WHERE ((chargeable IS NULL) AND ("orgId" IS NOT NULL))'
    ),
  },
  {
    name: "Postgres 'english' tsearch configuration",
    kind: 'pg_ts_config row',
    table: '—',
    probe: englishTsConfigExists,
  },
];

async function main(): Promise<void> {
  // Pull in any fork-registered probes (lib/app/db-drift.ts), then run the
  // A-series, the derived T-series and app probes together. mergeDriftProbes
  // throws if a fork reused a platform name.
  registerAppDriftProbes();
  const appProbes = getAppDriftProbes();
  const multi = isMultiTenant();
  const tenancyProbes = tenancyDriftProbes(tenantOwnedModels(prisma), { multi });
  const probes = mergeDriftProbes([...DRIFT_OBJECTS, ...tenancyProbes], appProbes);

  const appSuffix = appProbes.length > 0 ? ` + ${appProbes.length} app` : '';
  logger.info(
    `Running ${probes.length} drift probes against the deployed DB (${DRIFT_OBJECTS.length} platform + ` +
      `${tenancyProbes.length} tenancy at ${multi ? 'multi' : 'single'}${appSuffix})...`
  );

  let failed = 0;

  for (const obj of probes) {
    const result = await obj.probe();
    if (result.ok) {
      logger.info(`  OK    ${obj.name}`);
    } else {
      failed += 1;
      logger.error(`  FAIL  ${obj.name} (${obj.kind} on ${obj.table})`);
      if (result.note) logger.error(`        ${result.note}`);
    }
  }

  if (failed === 0) {
    logger.info(`All ${probes.length} drift probes passed.`);
    if (process.env.REFERENCE_DATABASE_URL) {
      logger.info(
        'Hint: run atlas schema diff against REFERENCE_DATABASE_URL for a full structural check.'
      );
    }
    process.exit(0);
  }

  logger.error(`${failed} of ${probes.length} drift probes failed.`);
  logger.error(
    'Re-run `prisma migrate deploy` against a freshly-baselined scratch DB and atlas-diff against this one to see what shifted.'
  );
  process.exit(1);
}

runAsSystem('db:drift-check', main)
  .catch((err) => {
    logger.error('Drift check crashed', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(2);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
