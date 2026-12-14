/**
 * Drift-probe primitives + the app-extension registry.
 *
 * A "drift probe" checks the deployed Postgres for one object the Prisma schema
 * cannot model (a GIN/HNSW index, a partial-unique index, a CHECK constraint, a
 * GENERATED column, a hand-written FK constraint, …). `scripts/db/check-drift.ts`
 * runs Sunrise's own A-series probes; forks register their own here so CI checks
 * them alongside, without editing the platform script.
 *
 * Why this exists: `prisma migrate dev` computes desired state from the schema
 * and emits `DROP` for any deployed object it can't represent. The drop is
 * silent in a schema-only test suite but breaks search / dedupe / referential
 * integrity at runtime. These probes are the post-migration sanity check.
 *
 * Fork usage: see `lib/app/db-drift.ts` (the scaffold you edit) and
 * `CUSTOMIZATION.md` §5 / `.context/database/prisma-unmodelled-objects.md`.
 */

import { prisma } from '@/lib/db/client';
import { ORG_ISOLATION_POLICY } from '@/lib/tenancy/isolation';

export interface ProbeResult {
  ok: boolean;
  note?: string;
}

export type Probe = () => Promise<ProbeResult>;

export interface DriftObject {
  /** Unique, human-readable label shown in the check output (e.g. "A3 idx_knowledge_embedding"). */
  name: string;
  /** What kind of object this is (e.g. "HNSW index", "FK constraint"). */
  kind: string;
  /** The table the object lives on, for the failure message ("—" for system objects). */
  table: string;
  probe: Probe;
}

/**
 * Existence probe by index name in pg_indexes. An optional
 * `definitionContains` substring asserts the index definition text — use it
 * when a migration re-creates an index under the same name with a different
 * column set (the per-org partial uniques of §107 t-708), where the name
 * alone would vouch for the old shape.
 */
export function indexExists(indexName: string, definitionContains?: string): Probe {
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ def: string | null }>>`
      SELECT indexdef AS def
      FROM pg_indexes
      WHERE indexname = ${indexName}
    `;
    const def = rows[0]?.def;
    if (rows.length !== 1 || !def) return { ok: false };
    if (definitionContains && !def.includes(definitionContains)) {
      return {
        ok: false,
        note: `definition missing "${definitionContains}" — saw: ${def}`,
      };
    }
    return { ok: true };
  };
}

/**
 * Existence probe by constraint name in pg_constraint, in `current_schema()`.
 * An optional `predicateContains` substring asserts the constraint definition
 * text.
 *
 * Prefer `tableConstraintExists` for anything you register now. A constraint
 * name is unique only per table, so a name alone can be answered by a
 * different table: a `CREATE TABLE x_old (LIKE x INCLUDING ALL)` copy keeps
 * the original's CHECK names, and would vouch for a constraint the live table
 * has lost. This probe therefore fails, naming the tables, when the name is on
 * more than one table in the schema, rather than reading whichever row came
 * first. And a substring cannot tell a tightened predicate from a weakened one
 * that kept the same words; `tableConstraintExists` compares the whole
 * definition.
 */
export function constraintExists(constraintName: string, predicateContains?: string): Probe {
  return async () => {
    // Inherited copies are left out: Postgres repeats a CHECK or FK on every
    // partition or inheritance child under the same name, and those copies
    // are not a second declaration. A domain constraint has no table
    // (`tbl` is NULL) and is named as one in the note.
    const rows = await prisma.$queryRaw<Array<{ tbl: string | null; def: string | null }>>`
      SELECT c.relname AS tbl, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_namespace n ON n.oid = con.connamespace
      LEFT JOIN pg_class c ON c.oid = con.conrelid
      WHERE con.conname = ${constraintName}
        AND n.nspname = current_schema()
        AND con.coninhcount = 0
        AND con.conparentid = 0
    `;
    if (rows.length > 1) {
      const owners = rows.map((r) => r.tbl ?? '(a domain)').join(', ');
      return {
        ok: false,
        note: `name is on ${rows.length} tables (${owners}) — use tableConstraintExists to say which one`,
      };
    }
    const def = rows[0]?.def;
    if (!def) return { ok: false };
    if (predicateContains && !def.includes(predicateContains)) {
      return {
        ok: false,
        note: `definition missing "${predicateContains}" — saw: ${def}`,
      };
    }
    return { ok: true };
  };
}

/**
 * What `tableConstraintExists` holds the definition to: the exact text
 * `pg_get_constraintdef` returns, or, for a definition whose deparsed form you
 * would rather not pin, a substring.
 */
export type ConstraintDefinition = string | { contains: string };

/**
 * Probe for one named constraint (CHECK, FK, …) on one table in
 * `current_schema()`, optionally holding its definition.
 *
 * Scoped by the table, not just the name: a constraint name is unique only per
 * table, so a same-named constraint on a copied table or in a backup schema
 * could otherwise answer for one the live table has lost.
 *
 * Pass the definition as Postgres deparses it (`pg_get_constraintdef`, e.g.
 * `CHECK ((status = ANY (ARRAY['ready'::text, 'failed'::text])))`): read it
 * back from a migrated database rather than writing it by hand. An exact match
 * is what tells a tightened predicate from a weakened one that kept the same
 * words. A trailing ` NOT VALID` is accepted, since a constraint added
 * `NOT VALID` and not yet validated is still enforced on new rows. Pass
 * `{ contains }` instead for a looser match, still held to this table.
 */
export function tableConstraintExists(
  tableName: string,
  constraintName: string,
  definition?: ConstraintDefinition
): Probe {
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ def: string | null }>>`
      SELECT pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = ${tableName}
        AND n.nspname = current_schema()
        AND con.conname = ${constraintName}
    `;
    const def = rows[0]?.def;
    if (!def) return { ok: false, note: `no constraint of that name on ${tableName}` };
    if (definition === undefined) return { ok: true };
    if (typeof definition === 'string') {
      const enforced = def.endsWith(' NOT VALID') ? def.slice(0, -' NOT VALID'.length) : def;
      if (enforced !== definition) {
        return {
          ok: false,
          note: `definition differs — expected: ${definition} — saw: ${def} (if only the deparsed form differs, e.g. a schema-qualified type on another Postgres version or search_path, the constraint may be intact: compare the two)`,
        };
      }
      return { ok: true };
    }
    if (!def.includes(definition.contains)) {
      return { ok: false, note: `definition missing "${definition.contains}" — saw: ${def}` };
    }
    return { ok: true };
  };
}

/**
 * Existence probe by column name in information_schema.columns.
 *
 * For a column that must be `GENERATED ALWAYS`, use `generatedColumnExists`
 * instead — this probe only asks whether a column of that name is present, and
 * a plain column of the same name satisfies it while never being populated.
 */
export function columnExists(tableName: string, columnName: string): Probe {
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*)::bigint AS count
      FROM information_schema.columns
      WHERE table_name = ${tableName}
        AND column_name = ${columnName}
    `;
    return { ok: Number(rows[0]?.count ?? 0n) === 1 };
  };
}

/**
 * Existence probe for a column that MUST be `GENERATED ALWAYS AS (...) STORED`.
 *
 * Prefer this over `columnExists` for generated columns. A migration that
 * dropped the column and recreated it as a plain column of the same type leaves
 * a row in `information_schema.columns`, so `columnExists` passes and the drift
 * check reports green — while the column is never populated again.
 *
 * That failure is worse than a dropped index. A missing index degrades a query
 * to a sequential scan: slow, but correct. A generated column that stopped
 * being generated means every row written after the migration holds NULL, so
 * the feature reading it silently returns nothing for new data while continuing
 * to return correct results for old data. It reads as "the system doesn't know
 * about recent content" — easy to misdiagnose as an ingestion bug.
 *
 * `information_schema.columns.is_generated` is standard SQL and returns
 * `'ALWAYS'` or `'NEVER'`, so there is no version sensitivity here.
 */
export function generatedColumnExists(tableName: string, columnName: string): Probe {
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ is_generated: string | null }>>`
      SELECT is_generated
      FROM information_schema.columns
      WHERE table_name = ${tableName}
        AND column_name = ${columnName}
    `;
    const isGenerated = rows[0]?.is_generated;
    if (!isGenerated) return { ok: false, note: 'column missing entirely' };
    if (isGenerated !== 'ALWAYS') {
      return {
        ok: false,
        note: `column exists but is not GENERATED — saw is_generated="${isGenerated}". It will never be populated.`,
      };
    }
    return { ok: true };
  };
}

/**
 * Probe that Row-Level Security is ENABLED — and, by default, FORCED — on a
 * table (`pg_class.relrowsecurity` / `relforcerowsecurity`).
 *
 * Why the FORCE default: a table's owner bypasses its own RLS policies unless
 * `ALTER TABLE … FORCE ROW LEVEL SECURITY` has been applied, and that bypass
 * fails **open** — every query works, no error is ever raised, and the only
 * symptom is rows crossing a boundary they shouldn't. Like the
 * `generatedColumnExists` / `columnExists` split above, the weaker state is the
 * one that reads as healthy, so the probe asserts the stronger one. Pass
 * `{ requireForced: false }` only for a table you deliberately left unforced
 * (e.g. the app role can never own it), and say why at the registration site.
 *
 * Lookup is scoped to `current_schema()` — unlike the count-based probes
 * above, this one reads `rows[0]`, and a same-named table in a backup or
 * shadow schema could otherwise answer for the live one (a silent GREEN over
 * an unprotected table, the worst failure mode a drift check can have).
 * Partitioned parents (`relkind 'p'`) count: they support RLS fully, and
 * excluding them would misreport a partitioned tenant table as missing. RLS
 * being enabled says nothing about which policies exist; pair with
 * `policyExists`.
 */
export function rlsEnabled(tableName: string, opts?: { requireForced?: boolean }): Probe {
  const requireForced = opts?.requireForced ?? true;
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ enabled: boolean | null; forced: boolean | null }>>`
      SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = ${tableName}
        AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
    `;
    const row = rows[0];
    if (!row) return { ok: false, note: 'table missing entirely' };
    if (!row.enabled) {
      return {
        ok: false,
        note: 'RLS is not enabled — every role reads every row. Run npm run db:tenancy:enable (ALTER TABLE … ENABLE ROW LEVEL SECURITY).',
      };
    }
    if (requireForced && !row.forced) {
      return {
        ok: false,
        note: 'RLS is enabled but not FORCED — the table owner bypasses every policy, silently. Run ALTER TABLE … FORCE ROW LEVEL SECURITY, or register with { requireForced: false } and record why.',
      };
    }
    return { ok: true };
  };
}

/**
 * Existence probe for one named RLS policy on one table (`pg_policies`).
 *
 * The companion to `rlsEnabled`, and the probe every RLS table needs: policies
 * are Prisma-unmodelled objects, and — unlike the HNSW indexes this registry
 * was built around — `prisma migrate diff` does not see them at all
 * (measured, §107 t-704): it neither lists nor drops them, so nothing but
 * this probe notices a hand-run `DROP POLICY`, a restore from before the
 * policies' migration, or a fork migration that removed one. A policy can
 * also exist while RLS is disabled (`CREATE POLICY` on an un-enabled table
 * is inert), so register both probes per protected table.
 * Scoped to `current_schema()` so a same-named policy in a backup schema can
 * neither answer for a dropped live policy nor inflate the count past 1.
 */
export function policyExists(tableName: string, policyName: string): Probe {
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*)::bigint AS count
      FROM pg_policies
      WHERE schemaname = current_schema()
        AND tablename = ${tableName}
        AND policyname = ${policyName}
    `;
    return { ok: Number(rows[0]?.count ?? 0n) === 1 };
  };
}

/**
 * Existence probe for a `BEFORE UPDATE OR DELETE` row trigger on a table, in
 * `current_schema()`, that fires in ordinary sessions and calls the named
 * function. `prisma migrate dev` cannot model a
 * trigger, so a schema diff would never re-create one it lost; a trigger left
 * disabled (`ALTER TABLE … DISABLE TRIGGER`) or re-pointed at another function
 * enforces nothing while its name still answers, so both are checked.
 */
export function triggerExists(tableName: string, triggerName: string, functionName: string): Probe {
  return async () => {
    const rows = await prisma.$queryRaw<Array<{ enabled: string; fn: string; type: number }>>`
      SELECT t.tgenabled::text AS enabled, p.proname AS fn, t.tgtype::int AS type
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = current_schema()
        AND c.relname = ${tableName}
        AND t.tgname = ${triggerName}
        AND NOT t.tgisinternal
    `;
    const row = rows[0];
    if (rows.length !== 1 || !row) return { ok: false };
    // 'O' fires in ordinary sessions and 'A' always; 'D' never, and 'R' only
    // under session_replication_role = replica, so neither protects anything.
    if (row.enabled !== 'O' && row.enabled !== 'A') {
      return {
        ok: false,
        note: `trigger exists but does not fire in ordinary sessions (tgenabled ${row.enabled})`,
      };
    }
    // pg_trigger.tgtype bits: 1 ROW, 2 BEFORE, 8 DELETE, 16 UPDATE.
    const wanted = 1 | 2 | 8 | 16;
    if ((row.type & wanted) !== wanted) {
      return { ok: false, note: 'trigger is not BEFORE UPDATE OR DELETE FOR EACH ROW' };
    }
    if (row.fn !== functionName) {
      return { ok: false, note: `trigger calls ${row.fn}, not ${functionName}` };
    }
    return { ok: true };
  };
}

/**
 * The T-series drift probes, derived from the roster (model → table). Every
 * table gets a policy probe; at `multi` each also gets an enabled-and-forced
 * probe, because there RLS being off is the failure that reads as healthy.
 * Names are `T<n>` / `T<n>f` in roster order, which `mergeDriftProbes` keeps
 * distinct from the A-series and from a fork's.
 */
export function tenancyDriftProbes(
  roster: ReadonlyMap<string, string>,
  options: { multi: boolean }
): DriftObject[] {
  const probes: DriftObject[] = [];
  let n = 0;
  for (const [model, table] of roster) {
    n += 1;
    probes.push({
      name: `T${n} ${ORG_ISOLATION_POLICY} on ${table} (${model})`,
      kind: 'RLS policy',
      table,
      probe: policyExists(table, ORG_ISOLATION_POLICY),
    });
    if (options.multi) {
      probes.push({
        name: `T${n}f RLS enabled + forced on ${table}`,
        kind: 'RLS flags',
        table,
        probe: rlsEnabled(table, { requireForced: true }),
      });
    }
  }
  return probes;
}

/**
 * App-registered drift probes. Populated by `registerAppDriftProbe()` calls
 * from `lib/app/db-drift.ts`; read by `scripts/db/check-drift.ts`.
 */
const appDriftProbes: DriftObject[] = [];

/**
 * Register one fork-owned unmodelled object so CI probes it alongside the
 * A-series. Throws on a duplicate `name` within the app set so a copy-paste
 * slip fails loudly rather than silently shadowing an earlier probe.
 */
export function registerAppDriftProbe(obj: DriftObject): void {
  if (appDriftProbes.some((existing) => existing.name === obj.name)) {
    throw new Error(
      `Duplicate app drift probe name: "${obj.name}". Each registered probe needs a unique name.`
    );
  }
  appDriftProbes.push(obj);
}

/**
 * The app-registered probes, in registration order. Returns a copy so callers
 * can't mutate the registry.
 */
export function getAppDriftProbes(): DriftObject[] {
  return [...appDriftProbes];
}

/**
 * Clear the app registry. For tests and for the dev-server hot-reload case
 * where `registerAppDriftProbes()` re-runs on every edit.
 */
export function resetAppDriftProbes(): void {
  appDriftProbes.length = 0;
}

/**
 * Concatenate the platform (A-series) probes with the app-registered ones,
 * throwing if an app probe reuses a platform probe `name` — a fork must not be
 * able to shadow a Sunrise probe and silently disable it.
 */
export function mergeDriftProbes(
  platform: readonly DriftObject[],
  app: readonly DriftObject[]
): DriftObject[] {
  const platformNames = new Set(platform.map((p) => p.name));
  for (const probe of app) {
    if (platformNames.has(probe.name)) {
      throw new Error(
        `App drift probe "${probe.name}" collides with a platform (A-series) probe name; choose a distinct name.`
      );
    }
  }
  return [...platform, ...app];
}
