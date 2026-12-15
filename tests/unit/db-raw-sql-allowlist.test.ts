/**
 * Whole-tree guard: every raw-SQL call site is a conscious decision.
 *
 * Raw SQL (`.$queryRaw*` / `.$executeRaw*`) is the class of query no
 * app-layer `where` clause can reach — under the multi-tenancy capability
 * (`.context/architecture/multi-tenancy-design.md`) these are exactly the
 * sites where Postgres RLS is doing the load-bearing isolation work, and a
 * new one that nobody notices is the research doc's risk #4: policy coverage
 * silently incomplete. The prose inventories drifted within months (6 files
 * recorded in 2026-05, 8 found in 2026-08, 15 by v0.11.2) — so this test is
 * the living record, enforced the way `export-sources.test.ts` enforces the
 * privacy manifest.
 *
 * The allowlist is exact in BOTH directions: an unlisted file (or a count
 * increase in a listed one) fails until the site is deliberately admitted
 * here, and a stale entry (file gone, count dropped) fails until it is
 * removed — a list that only grows stops being a record of anything.
 * **Do not bump a count to make the test pass without reading the new call**:
 * admitting a site means asserting that, once RLS ships, its query is either
 * covered by policies on every table it touches or deliberately system-scoped.
 *
 * Scope is `lib/**` and `app/**` — request-path code plus the modules it
 * calls. `scripts/**` is deliberately excluded: scripts run out of the
 * request path under an operator's own (typically privileged) role, where
 * RLS coverage is not the control protecting anything; listing them here
 * would dilute the signal the request-path list carries. `prisma/migrations`
 * is SQL by nature and likewise out of scope.
 *
 * Matcher notes: the leading `.` requires an actual member call
 * (`prisma.$queryRaw`, `tx.$executeRawUnsafe`), so prose mentions of
 * `$queryRaw` in docblocks and comments do not count. `*.test.ts(x)` files are
 * excluded — a mocked `$queryRaw` in a test is not a database query — and that
 * is the ONLY exclusion, because every name this scan skips is a place a real
 * call can hide. A fork using a different test convention under `lib/` or
 * `app/` will see a violation naming the file, and should widen the filter in
 * `listSourceFiles` rather than add the file to `ALLOWLIST`.
 *
 * Registered in ALWAYS_RUN_TESTS (`scripts/ci/scoped-tests.ts`): adding a raw
 * call in some far-off module is exactly the change whose import graph never
 * reaches this file.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Matches an actual raw-SQL member call, not a prose mention.
 *
 * Both halves are load-bearing, and the leading `.` alone is NOT enough — the
 * earlier version of this matcher counted any text containing `.$queryRaw`,
 * so a docblock writing `` `.$queryRaw` `` failed this always-run guard with a
 * phantom violation fixable only by rewording prose or admitting a query that
 * does not exist.
 *
 * - A receiver before the dot (`prisma`, `tx`, `(await tx)`) — prose quotes the
 *   member as `` `.$queryRaw` ``, with no identifier in front of it.
 * - A call-ish suffix after it: `(` for a method call, a backtick for the
 *   tagged-template form, `<` for an explicit type argument.
 */
const RAW_SQL_CALL = /[\w$)\]]\.\$(queryRaw|executeRaw)(Unsafe|Typed)?\s*[(`<]/g;

/**
 * Every admitted raw-SQL file, with its exact call-site count and the reason
 * it is allowed to exist. Sorted by path; keep it that way.
 */
const ALLOWLIST: ReadonlyArray<{ file: string; calls: number; why: string }> = [
  {
    file: 'app/api/v1/admin/orchestration/agents/[id]/capabilities/usage/route.ts',
    calls: 1,
    why: 'capability-usage aggregation across executions',
  },
  {
    file: 'app/api/v1/admin/orchestration/evaluations/datasets/[id]/cases/[position]/route.ts',
    calls: 1,
    why: 'positional case reorder in one statement',
  },
  {
    file: 'app/api/v1/admin/orchestration/knowledge/documents/route.ts',
    calls: 2,
    why: 'chunk/embedding counts joined per document',
  },
  {
    file: 'app/api/v1/admin/orchestration/knowledge/embedding-status/route.ts',
    calls: 1,
    why: 'embedding-coverage rollup',
  },
  {
    file: 'app/api/v1/admin/orchestration/knowledge/embeddings/route.ts',
    calls: 2,
    why: 'pgvector similarity preview + count',
  },
  {
    file: 'app/api/v1/admin/orchestration/knowledge/graph/route.ts',
    calls: 2,
    why: 'knowledge-graph adjacency aggregation',
  },
  {
    file: 'lib/billing/balance/charge.ts',
    calls: 1,
    why: "the aiChargeSweep job (§144 t-1216): the org's cost rows after its watermark with no part-0 ledger entry (`NOT EXISTS` on `billing_ledger_entry` by `costLogId`, which is a plain column, not a relation Prisma can filter on). Runs as the org the job visits, filters on that `orgId` explicitly, and both tables carry org_isolation; every value is a bound parameter",
  },
  {
    file: 'lib/billing/balance/ledger.ts',
    calls: 2,
    why: 'the balance\'s lock (§144 t-1216): `INSERT … ON CONFLICT ("orgId") DO NOTHING` so an org\'s first write has an account row to lock, and `SELECT … FROM org_billing_account WHERE "orgId" = $1 FOR UPDATE`. Prisma has no call for either. Run as the org, inside its transaction, by the one org id; the table carries org_isolation',
  },
  {
    file: 'lib/billing/signup-plan.ts',
    calls: 1,
    why: "the signupPlans job (§139 t-1096): the select of the ACTIVE orgs with a registered free plan waiting from their signup (`settings->>'signupPlan' = ANY(…)`), not awaiting their founder (`settings ? …`) and owing no org-created hook this process runs (`settings->'orgCreated'->'owed' ?| …`): JSON key and array tests Prisma cannot express. Touches only `org`, a system table with no row policy; every value is a bound parameter, and the job runs once, not per org",
  },
  {
    file: 'lib/billing/subscriptions.ts',
    calls: 2,
    why: 'a plan assignment’s two locks (§139 t-1093): the per-org billing lock, `pg_advisory_xact_lock(hashtextextended(key, 0))`, so two assignments (and t-1094’s webhook, on the same key) run one after the other, which touches no table; and the org row `SELECT "id" FROM "org" WHERE "id" = $1 FOR UPDATE`, so another route’s settings write waits for it. Prisma has no call for either. `org` is a system table with no RLS policy, and the read is by the one id being assigned',
  },
  {
    file: 'lib/db/drift-probes.ts',
    calls: 8,
    why: 'catalog queries (pg_indexes/pg_constraint/pg_class/pg_policies/pg_trigger/information_schema) — reads system catalogs, never tenant rows',
  },
  {
    file: 'lib/db/tenancy-extension.ts',
    calls: 3,
    why: 'the set_config setters that scope every other query at multi (per-op wrap, interactive tx top, batch tx top) — constant SQL with the org as a bound parameter, no tenant rows read',
  },
  {
    file: 'lib/db/utils.ts',
    calls: 2,
    why: 'SELECT 1 health checks — no tenant data (the playbook’s exempt row)',
  },
  {
    file: 'lib/orchestration/chat/conversation-semantic-search.ts',
    calls: 1,
    why: 'pgvector cosine-distance conversation search (extracted from the search route for the isolation harness)',
  },
  {
    file: 'lib/orchestration/chat/message-embedder.ts',
    calls: 3,
    why: 'message-embedding vector INSERT/UPDATE (Prisma cannot write vector columns); the backfill reads (replies that never failed, then failed ones whose retry time has come, t-1016) need LENGTH(content) and an anti-join Prisma cannot express. Both reads touch ai_message, ai_conversation and ai_message_embedding only, each under org_isolation',
  },
  {
    file: 'lib/orchestration/config-versions.ts',
    calls: 4,
    why: "a versioned save of a webhook subscription, a schedule, the escalation list or a workflow's definition locks its row before it reads the version it checks (§122 t-899, t-900): `SELECT id … FOR NO KEY UPDATE`, as erasure takes on the same rows; Prisma has no row-lock call. Keyed on the row's id (the settings row on its slug), in the caller's org context, and it returns nothing",
  },
  {
    file: 'lib/orchestration/engine/run-row-lock.ts',
    calls: 1,
    why: "an action on a run takes the run's row lock before it reads the trace it writes back (§122 t-901): `SELECT id … FOR NO KEY UPDATE`, as erasure and the engine's writes take; Prisma has no row-lock call. Keyed on the run's id, in the caller's org context, and it returns nothing",
  },
  {
    file: 'lib/orchestration/invite-tokens.ts',
    calls: 1,
    why: 'atomic invite-token use_count increment guarded by max_uses — the TOCTOU guard the read-then-write cannot give (moved here from app/api/v1/chat/stream/route.ts in §106 t-673)',
  },
  {
    file: 'lib/orchestration/knowledge/document-manager.ts',
    calls: 1,
    why: 'chunk-management vector write',
  },
  {
    file: 'lib/orchestration/knowledge/embedding-dimensions.ts',
    calls: 1,
    why: 'pg_indexes catalog read: whether a width has its search index on both vector tables (§132 t-1251). Reads no table row; pg_indexes is not under RLS',
  },
  {
    file: 'lib/orchestration/knowledge/embedding-switch/cutover.ts',
    calls: 7,
    why: 'embedding switch cut-over (§132 t-1253): the lease check on the switch row (FOR SHARE per group, FOR UPDATE at the finish), the one-statement copy of side vectors onto the chunk (the CHECK needs model, width and vector together), clearing the vectors left, recording unfinished documents, deleting the side rows, and clearing stray old-model vectors at the finish. Each group move carries an explicit orgId filter and runs under runAsOrg; the install group (with the documents of no org) and the finish under runAsSystem',
  },
  {
    file: 'lib/orchestration/knowledge/embedding-switch/estimate.ts',
    calls: 1,
    why: 'embedding switch estimate (§132 t-1252): count every org’s chunks and their text length, under runAsSystem on purpose — the estimate is for the whole install',
  },
  {
    file: 'lib/orchestration/knowledge/embedding-switch/reembed.ts',
    calls: 7,
    why: "embedding switch job (§132 t-1252): pending chunks, the share lock on the switch row, the side-vector INSERT (orgId read off the chunk in the same statement), and the per-document progress count; after the cut-over (t-1253), the chunks of a document with no vector of the new model, the UPDATE that gives them one, and, for an hour after the switch under the job's system scope, recording documents an upload in flight wrote with the old model. Every chunk query keeps an explicit orgId filter; per org under runAsOrg, the no-org group under runAsSystem",
  },
  {
    file: 'lib/orchestration/knowledge/embedding-switch/start.ts',
    calls: 2,
    why: 'embedding switch start (§132 t-1252): the transaction-scoped advisory lock that holds the install to one switch, and the per-org chunk counts, under runAsSystem on purpose — the switch seeds every org’s progress row',
  },
  {
    file: 'lib/orchestration/knowledge/revisions.ts',
    calls: 1,
    why: 'SELECT … FOR UPDATE row lock on ai_knowledge_document — Prisma has no row-lock API; one row, addressed by id',
  },
  {
    file: 'lib/orchestration/knowledge/search.ts',
    calls: 2,
    why: 'pgvector similarity + hybrid BM25 search',
  },
  {
    file: 'lib/orchestration/knowledge/seeder.ts',
    calls: 2,
    why: 'embedding backfill batches',
  },
  {
    file: 'lib/orchestration/llm/cost-reports.ts',
    calls: 2,
    why: 'cost aggregation windows',
  },
  {
    file: 'lib/privacy/config-recipients.ts',
    calls: 3,
    why: 'erasure (t-791): the settings singleton (a global model, no org) and the workflow drafts and versions that could name the person, read FOR UPDATE and narrowed by a text search Prisma cannot express; deliberately system-scoped at multi, since a person must be removed from every org’s workflows, like every erasure read',
  },
  {
    file: 'lib/privacy/delivery-payloads.ts',
    calls: 4,
    why: 'deliveries whose payload names a person (JSON containment via the GIN index) and their redaction in SQL (t-783, t-806): the subject-access read, the in-transaction pass, and the pre-pass match and its chunked writes; system-scoped at multi, like every erasure and subject-access read',
  },
  {
    file: 'lib/privacy/erased-subjects.ts',
    calls: 6,
    why: 'the advisory lock erasure and every recipient writer share (t-805): `pg_advisory_xact_lock(hashtextextended(key, 0))`, taken by a writer and by erasure’s wait outside its transaction, which first sets `lock_timeout` with `set_config` (a bound parameter, transaction-local; with `statement_timeout` too when an erasure with a deadline caps its own transaction, t-845); its `_shared` form, which a notification send and an approval pause take so they exclude only an erasure, not each other (t-841); and `pg_try_advisory_xact_lock`, which erasure and the scheduler tick try (t-839, t-840). Prisma has no call for any of them, and they touch no table, so RLS has nothing to filter',
  },
  {
    file: 'lib/privacy/run-recipients.ts',
    calls: 10,
    why: "erasure (t-804): the schedules and other people's runs that could name the person, read FOR NO KEY UPDATE in pages and narrowed by a text search Prisma cannot express, plus `SELECT now()` for the run pre-pass's start time (the database clock, not the app's); deliberately system-scoped at multi, since a person must be removed from every org's runs, like every erasure read. And (t-843) a running workflow's own check for erasure receipts since its run started: `data_erasure_receipt` is install-wide (no orgId), and the subquery reads only the run's own row, in the org context the engine writes it under; and erasure's pass after its commit, which lists the runs not finished or written since by id and then locks each one by id (system-scoped, as every erasure read). And (§122 t-901) the same receipt check anchored on a copy's read time rather than a run's start, for a retroactive review: install-wide receipts only. And (t-882) a run's rows in other tables — running-step turns, step-dispatch results, lease events — read by the run's id and narrowed by the same text search, for the run erasure already holds locked; system-scoped like every erasure read",
  },
  {
    file: 'lib/tenancy/membership.ts',
    calls: 2,
    why: "self-serve signup orgs (§134 t-1062): removing an org's awaiting-founder mark (`settings - 'awaitingFounder'`) in the batch transaction that writes the founder's membership, conditional on the mark (`settings ? …`) and on the founder being able to act (a verified address, when the install requires one); and `releaseFoundedSignupOrgs`, one `UPDATE … RETURNING` that removes the mark from the marked orgs whose OWNER can now act (on verification, and as the org-created job's backstop), so two callers cannot both release one org. Prisma can neither remove a JSON key nor run a read-modify-write inside a batch transaction. Touches `org`, and reads `org_membership` and `user`, all system tables with no row policy; every value is a bound parameter",
  },
  {
    file: 'lib/tenancy/org-created-hooks.ts',
    calls: 2,
    why: "the org-created seam (§134 t-1061): a run's lease on an org's owed hooks, taken in one conditional `UPDATE … RETURNING` on the database's clock so the create and every instance's maintenance job cannot both see it free (Prisma has no conditional JSON update), and the job's select of the ACTIVE orgs whose settings still hold an owed record (`settings ? 'orgCreated'`, a JSON key test Prisma cannot express), skipping one still awaiting its signup founder (t-1062). Both touch only `org`, a system table with no row policy; the org id is a bound parameter",
  },
  {
    file: 'lib/tenancy/signup-org.ts',
    calls: 1,
    why: "the abandonedSignupOrgs job (§134 t-1062): one DELETE of the orgs a failed signup left, each still marked as awaiting its founder, past the grace period, with no member and no user's signup record naming it — every condition re-tested on the row deleted, so a founder joining between the select and the delete keeps their org. A JSON key test and two anti-joins Prisma cannot express in a delete. System-scoped: `org` has no row policy, and the job runs once, not per org",
  },
];

function countRawSqlCalls(source: string): number {
  return [...source.matchAll(RAW_SQL_CALL)].length;
}

/** Recursively list production .ts/.tsx files under `dir` (repo-relative paths). */
function listSourceFiles(repoRoot: string, dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(repoRoot, rel));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      // ONLY `*.test.ts(x)`, deliberately. An earlier version also skipped
      // `.spec.`, `__tests__/` and `__mocks__/` "for forks that use those
      // conventions" — measured afterwards, no such file exists anywhere:
      // not in Sunrise, not in any of the five forks, all of which inherit the
      // top-level `tests/` layout. It was a hole cut for nobody.
      //
      // And a hole is what it is. This guard exists to catch a raw-SQL site
      // "that nobody notices"; every name it declines to read is a place one
      // can hide. The asymmetry settles it: a fork that DOES colocate tests
      // gets a loud, self-explaining failure here and can widen this line in
      // seconds, whereas a silently skipped file is exactly the outcome the
      // guard exists to prevent. Prefer the false alarm.
      !/\.test\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(rel);
    }
  }
  return out;
}

/** Scan lib/** and app/** production TypeScript for raw-SQL member calls. */
function scanTree(repoRoot: string): Map<string, number> {
  const files = [...listSourceFiles(repoRoot, 'lib'), ...listSourceFiles(repoRoot, 'app')];
  const found = new Map<string, number>();
  for (const file of files.sort()) {
    const n = countRawSqlCalls(readFileSync(path.join(repoRoot, file), 'utf8'));
    if (n > 0) found.set(file, n);
  }
  return found;
}

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('raw-SQL allowlist guard', () => {
  // The guard is only evidence if it can demonstrably fail: prove the matcher
  // counts real call shapes and ignores prose before trusting any clean scan.
  it('self-test: the matcher counts member calls and ignores prose mentions', () => {
    const fixture = [
      'const rows = await prisma.$queryRaw<Row[]>`SELECT 1`;',
      'await tx.$executeRawUnsafe(sql);',
      'return client.$queryRawUnsafe(q, ...params);',
      'await prisma.$queryRawTyped(getUsers());', // TypedSQL preview — still a raw query
      '// a comment mentioning $queryRaw and `$executeRawUnsafe` in prose',
      ' * docblock prose: prefer $queryRaw over string interpolation',
      // The shapes the leading-dot-only matcher wrongly counted. Prose quotes
      // the member WITH its dot, which is exactly what scripts/ci did.
      ' * docblock prose quoting the member as `.$queryRaw` and `.$executeRaw`',
      ' * reason string: files using `.$queryRaw*`/`.$executeRaw*` must be listed',
    ].join('\n');
    expect(countRawSqlCalls(fixture)).toBe(4);
    expect(countRawSqlCalls('// nothing raw here')).toBe(0);
  });

  it('every raw-SQL call site in lib/ and app/ is allowlisted, at its exact count', () => {
    const found = scanTree(REPO_ROOT);
    const allowed = new Map(ALLOWLIST.map((e) => [e.file, e.calls]));

    const violations: string[] = [];
    for (const [file, calls] of found) {
      const expected = allowed.get(file);
      if (expected === undefined) {
        violations.push(`${file}: ${calls} raw-SQL call(s), not in the allowlist`);
      } else if (calls > expected) {
        violations.push(`${file}: ${calls} raw-SQL call(s), allowlist admits ${expected}`);
      }
    }

    expect
      .soft(
        violations,
        'New raw SQL found. A raw query is one no app-layer filter reaches — under ' +
          'TENANCY_MODE=multi it is covered ONLY by RLS policies. Prefer the Prisma client; if ' +
          'raw SQL is genuinely required, add the file (or bump its count) in ' +
          'tests/unit/db-raw-sql-allowlist.test.ts WITH a `why`, after checking every table the ' +
          'query touches will carry org_isolation policies or is deliberately system-scoped. ' +
          'See .context/architecture/multi-tenancy-design.md (assurance).'
      )
      .toEqual([]);
  });

  it('the allowlist carries no stale entries (file removed or count dropped)', () => {
    const found = scanTree(REPO_ROOT);

    const stale: string[] = [];
    for (const entry of ALLOWLIST) {
      const actual = found.get(entry.file) ?? 0;
      if (actual === 0) {
        stale.push(`${entry.file}: allowlisted but has no raw-SQL calls any more — remove it`);
      } else if (actual < entry.calls) {
        stale.push(
          `${entry.file}: allowlist admits ${entry.calls} but only ${actual} remain — lower it`
        );
      }
    }

    expect
      .soft(
        stale,
        'The allowlist over-admits. A list that only grows stops being a record: trim it so the ' +
          'next addition is judged against reality.'
      )
      .toEqual([]);
  });

  it('the allowlist is sorted by path (keeps diffs reviewable)', () => {
    const paths = ALLOWLIST.map((e) => e.file);
    expect(paths).toEqual([...paths].sort());
  });
});
