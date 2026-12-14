/**
 * Drift-probe primitives + app-extension registry.
 *
 * Verifies the behaviour forks and CI depend on:
 * - each factory queries the correct Postgres catalog and maps a row count /
 *   constraint definition to the right ProbeResult (including the
 *   `predicateContains` definition assertion);
 * - `tableConstraintExists` is held to its table and schema, compares the whole
 *   definition (so a weakened predicate that kept the old words fails), and
 *   `constraintExists` refuses a name it finds on more than one table (#1288);
 * - `generatedColumnExists` separates "missing" from "present but not
 *   GENERATED" — the second is the case `columnExists` cannot see;
 * - `rlsEnabled` separates "missing table" / "RLS off" / "enabled but not
 *   FORCED" — the last fails open for the table owner, which is why FORCE is
 *   the default requirement — and `policyExists` finds one named policy;
 * - the app registry adds in order, returns a defensive copy, rejects duplicate
 *   names, and resets;
 * - `mergeDriftProbes` concatenates platform + app and refuses an app probe that
 *   shadows a platform (A-series) name;
 * - `tenancyDriftProbes` derives the T-series from a roster: a policy probe per
 *   table always, an enabled-and-forced probe per table only at `multi`, with
 *   names that neither collide with each other nor with the A-series;
 * - the shipped `lib/app/db-drift.ts` scaffold registers nothing (Sunrise ships
 *   it empty — a stray committed probe should fail this test).
 *
 * ---------------------------------------------------------------------------
 * FORK NOTE — one case here asserts your seam is EMPTY
 * ---------------------------------------------------------------------------
 * `the shipped lib/app/db-drift.ts scaffold registers nothing` reads the real
 * seam, so registering your first probe is expected to fail it. Pin your own
 * probe names rather than deleting the case: what it protects is that a probe
 * committed to core by accident applies to every install, and that protection
 * is worth keeping once you have probes of your own to assert instead.
 *
 * Everything else in this file drives the registry directly and is unaffected.
 *
 * @see lib/db/drift-probes.ts
 * @see lib/app/db-drift.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The factories close over the prisma singleton; mock it so probes run without a DB.
vi.mock('@/lib/db/client', () => ({
  prisma: { $queryRaw: vi.fn() },
}));

import { registerAppDriftProbes } from '@/lib/app/db-drift';
import { prisma } from '@/lib/db/client';
import {
  columnExists,
  constraintExists,
  generatedColumnExists,
  getAppDriftProbes,
  indexExists,
  mergeDriftProbes,
  policyExists,
  rlsEnabled,
  registerAppDriftProbe,
  resetAppDriftProbes,
  tableConstraintExists,
  tenancyDriftProbes,
  triggerExists,
  type DriftObject,
} from '@/lib/db/drift-probes';

const queryRaw = vi.mocked(prisma.$queryRaw);

/** Static SQL of the most recent $queryRaw call (the tagged-template strings, joined). */
function lastSql(): string {
  const call = queryRaw.mock.calls.at(-1);
  return (call?.[0] as unknown as TemplateStringsArray).join('');
}

/** Interpolated values of the most recent $queryRaw call. */
function lastValues(): unknown[] {
  return queryRaw.mock.calls.at(-1)?.slice(1) ?? [];
}

function probe(name: string): DriftObject {
  return { name, kind: 'test', table: 't', probe: async () => ({ ok: true }) };
}

beforeEach(() => {
  resetAppDriftProbes();
  queryRaw.mockReset();
});

describe('indexExists', () => {
  const HNSW =
    'CREATE INDEX idx_knowledge_embedding ON public.ai_knowledge_chunk USING hnsw (embedding)';

  it('queries pg_indexes by name and reports ok when exactly one row exists', async () => {
    queryRaw.mockResolvedValue([{ def: HNSW }]);

    const result = await indexExists('idx_knowledge_embedding')();

    expect(result).toEqual({ ok: true });
    expect(lastSql()).toContain('pg_indexes');
    expect(lastValues()).toEqual(['idx_knowledge_embedding']);
  });

  it('treats an empty result set as absent rather than crashing', async () => {
    queryRaw.mockResolvedValue([]);
    expect(await indexExists('missing')()).toEqual({ ok: false });
  });

  it('asserts the definition when asked — an index re-created under the same name with the old columns is drift', async () => {
    const perOrg =
      'CREATE UNIQUE INDEX idx_knowledge_doc_file_hash_ready ON public.ai_knowledge_document USING btree ("orgId", "fileHash") WHERE (status = \'ready\'::text)';
    queryRaw.mockResolvedValue([{ def: perOrg }]);
    expect(await indexExists('idx_knowledge_doc_file_hash_ready', '"orgId"')()).toEqual({
      ok: true,
    });

    const global =
      'CREATE UNIQUE INDEX idx_knowledge_doc_file_hash_ready ON public.ai_knowledge_document USING btree ("fileHash") WHERE (status = \'ready\'::text)';
    queryRaw.mockResolvedValue([{ def: global }]);
    const result = await indexExists('idx_knowledge_doc_file_hash_ready', '"orgId"')();
    expect(result.ok).toBe(false);
    expect(result.note).toContain('definition missing');
    expect(result.note).toContain(global);
  });
});

describe('triggerExists', () => {
  const check = () =>
    triggerExists(
      'price_book_version',
      'price_book_version_immutable',
      'price_book_version_immutable'
    )();

  it('looks the trigger up on the table in the current schema, and passes when it is enabled and calls the function', async () => {
    queryRaw.mockResolvedValue([{ enabled: 'O', fn: 'price_book_version_immutable', type: 27 }]);
    expect(await check()).toEqual({ ok: true });
    expect(lastSql()).toContain('pg_trigger');
    expect(lastSql()).toContain('current_schema()');
    expect(lastValues()).toEqual(['price_book_version', 'price_book_version_immutable']);
  });

  it('fails when the trigger is missing', async () => {
    queryRaw.mockResolvedValue([]);
    expect(await check()).toEqual({ ok: false });
  });

  it.each([['D'], ['R']])(
    'fails, and says so, when the trigger does not fire in ordinary sessions (tgenabled %s)',
    async (enabled) => {
      queryRaw.mockResolvedValue([{ enabled, fn: 'price_book_version_immutable', type: 27 }]);
      expect(await check()).toEqual({
        ok: false,
        note: `trigger exists but does not fire in ordinary sessions (tgenabled ${enabled})`,
      });
    }
  );

  it('passes one that always fires (tgenabled A)', async () => {
    queryRaw.mockResolvedValue([{ enabled: 'A', fn: 'price_book_version_immutable', type: 27 }]);
    expect(await check()).toEqual({ ok: true });
  });

  it('fails a trigger that covers only UPDATE, or fires AFTER', async () => {
    // 1 ROW + 2 BEFORE + 16 UPDATE: no DELETE.
    queryRaw.mockResolvedValue([{ enabled: 'O', fn: 'price_book_version_immutable', type: 19 }]);
    expect((await check()).ok).toBe(false);
    // 1 ROW + 8 DELETE + 16 UPDATE: AFTER.
    queryRaw.mockResolvedValue([{ enabled: 'O', fn: 'price_book_version_immutable', type: 25 }]);
    expect((await check()).ok).toBe(false);
  });

  it('fails, naming it, when the trigger calls another function', async () => {
    queryRaw.mockResolvedValue([{ enabled: 'O', fn: 'allow_everything', type: 27 }]);
    expect(await check()).toEqual({
      ok: false,
      note: 'trigger calls allow_everything, not price_book_version_immutable',
    });
  });
});

describe('columnExists', () => {
  it('queries information_schema.columns by table + column', async () => {
    queryRaw.mockResolvedValue([{ count: 1n }]);

    const result = await columnExists('ai_knowledge_chunk', 'searchVector')();

    expect(result).toEqual({ ok: true });
    expect(lastSql()).toContain('information_schema.columns');
    expect(lastValues()).toEqual(['ai_knowledge_chunk', 'searchVector']);
  });

  it('reports not-ok when the column is absent', async () => {
    queryRaw.mockResolvedValue([{ count: 0n }]);
    expect(await columnExists('t', 'c')()).toEqual({ ok: false });
  });

  it('treats an empty result set as absent rather than crashing', async () => {
    queryRaw.mockResolvedValue([]);
    expect(await columnExists('t', 'c')()).toEqual({ ok: false });
  });
});

describe('generatedColumnExists', () => {
  it('reports ok when the column is GENERATED ALWAYS', async () => {
    queryRaw.mockResolvedValue([{ is_generated: 'ALWAYS' }]);

    const result = await generatedColumnExists('ai_knowledge_chunk', 'searchVector')();

    expect(result).toEqual({ ok: true });
    expect(lastSql()).toContain('is_generated');
    expect(lastValues()).toEqual(['ai_knowledge_chunk', 'searchVector']);
  });

  it('reports not-ok, and says so, when the column exists but is NOT generated', async () => {
    // The whole reason this factory exists. `columnExists` passes here: a
    // migration that recreated the column as a plain tsvector leaves a row in
    // information_schema.columns, so existence is satisfied while the column is
    // never populated again.
    queryRaw.mockResolvedValue([{ is_generated: 'NEVER' }]);

    const result = await generatedColumnExists('ai_knowledge_chunk', 'searchVector')();

    expect(result.ok).toBe(false);
    expect(result.note).toContain('not GENERATED');
    expect(result.note).toContain('NEVER');
  });

  it('distinguishes a missing column from a non-generated one', async () => {
    // Both are failures, but they need different remediation — recreate the
    // column vs re-add the GENERATED expression — so the note must say which.
    queryRaw.mockResolvedValue([]);

    const result = await generatedColumnExists('t', 'c')();

    expect(result.ok).toBe(false);
    expect(result.note).toBe('column missing entirely');
  });

  it('treats a null is_generated as missing rather than crashing', async () => {
    queryRaw.mockResolvedValue([{ is_generated: null }]);
    expect(await generatedColumnExists('t', 'c')()).toEqual({
      ok: false,
      note: 'column missing entirely',
    });
  });
});

describe('rlsEnabled', () => {
  it('queries pg_class by table name and reports ok when RLS is enabled AND forced', async () => {
    queryRaw.mockResolvedValue([{ enabled: true, forced: true }]);

    const result = await rlsEnabled('AiConversation')();

    expect(result).toEqual({ ok: true });
    expect(lastSql()).toContain('pg_class');
    expect(lastSql()).toContain('relrowsecurity');
    // Scoped to the live schema and admitting partitioned parents: a same-named
    // table in a backup schema must not answer for the real one (rows[0] would
    // make that a silent green), and relkind 'p' supports RLS fully.
    // The scoping is a pg_namespace join comparing nspname, NOT a
    // `current_schema()::regnamespace` cast: that cast re-parses the schema
    // name as an identifier and down-cases it, so a mixed-case schema makes
    // the cast RAISE and the probe throw instead of returning a ProbeResult.
    expect(lastSql()).toContain('JOIN pg_namespace n ON n.oid = c.relnamespace');
    expect(lastSql()).toContain('n.nspname = current_schema()');
    expect(lastSql()).not.toContain('::regnamespace');
    expect(lastSql()).toContain("relkind IN ('r', 'p')");
    expect(lastValues()).toEqual(['AiConversation']);
  });

  it('reports not-ok, and says so, when RLS is enabled but NOT forced (the default posture)', async () => {
    // The whole reason FORCE is the default. An unforced table fails OPEN for
    // its owner: every query works, nothing errors, and the drift check is the
    // only thing that can say the boundary has a hole in it.
    queryRaw.mockResolvedValue([{ enabled: true, forced: false }]);

    const result = await rlsEnabled('AiConversation')();

    expect(result.ok).toBe(false);
    expect(result.note).toContain('not FORCED');
    expect(result.note).toContain('owner bypasses');
  });

  it('accepts enabled-but-unforced when requireForced is explicitly waived', async () => {
    queryRaw.mockResolvedValue([{ enabled: true, forced: false }]);

    const result = await rlsEnabled('AiConversation', { requireForced: false })();

    expect(result).toEqual({ ok: true });
  });

  it('reports not-ok when RLS is not enabled at all, whatever the force flag says', async () => {
    queryRaw.mockResolvedValue([{ enabled: false, forced: false }]);

    const result = await rlsEnabled('AiConversation')();

    expect(result.ok).toBe(false);
    expect(result.note).toContain('not enabled');
  });

  it('distinguishes a missing table from a table without RLS', async () => {
    // Different remediation — the table was dropped/renamed vs RLS was never
    // (or no longer is) enabled — so the note must say which.
    queryRaw.mockResolvedValue([]);

    const result = await rlsEnabled('gone')();

    expect(result.ok).toBe(false);
    expect(result.note).toBe('table missing entirely');
  });
});

describe('policyExists', () => {
  it('queries pg_policies by table + policy name and reports ok on exactly one row', async () => {
    queryRaw.mockResolvedValue([{ count: 1n }]);

    const result = await policyExists('AiConversation', 'org_isolation')();

    expect(result).toEqual({ ok: true });
    expect(lastSql()).toContain('pg_policies');
    // Same-schema scoping: a same-named policy in a backup schema must neither
    // stand in for a dropped live policy nor inflate the exact ===1 count.
    expect(lastSql()).toContain('schemaname = current_schema()');
    expect(lastValues()).toEqual(['AiConversation', 'org_isolation']);
  });

  it('reports not-ok when the policy is absent (count 0)', async () => {
    // The DROP POLICY case: `prisma migrate dev` emits it for any policy, the
    // same way it drops the HNSW indexes this registry was built around.
    queryRaw.mockResolvedValue([{ count: 0n }]);
    expect(await policyExists('AiConversation', 'org_isolation')()).toEqual({ ok: false });
  });

  it('treats an empty result set as absent rather than crashing', async () => {
    queryRaw.mockResolvedValue([]);
    expect(await policyExists('t', 'p')()).toEqual({ ok: false });
  });
});

describe('constraintExists', () => {
  const FK = 'FOREIGN KEY (userId) REFERENCES "User"(id) ON DELETE CASCADE';

  it('queries pg_constraint in the current schema and reports ok when a definition is returned', async () => {
    queryRaw.mockResolvedValue([{ tbl: 'AppUserProfile', def: FK }]);

    const result = await constraintExists('AppUserProfile_userId_fkey')();

    expect(result).toEqual({ ok: true });
    expect(lastSql()).toContain('pg_constraint');
    expect(lastSql()).toContain('current_schema()');
    expect(lastValues()).toEqual(['AppUserProfile_userId_fkey']);
  });

  it('reports not-ok when the constraint is missing', async () => {
    queryRaw.mockResolvedValue([]);
    expect(await constraintExists('missing')()).toEqual({ ok: false });
  });

  it('refuses a name found on more than one table instead of reading the first row', async () => {
    // A `LIKE … INCLUDING ALL` copy keeps the original's constraint names, so
    // the copy can answer for a constraint the live table has lost.
    queryRaw.mockResolvedValue([
      { tbl: 'ai_conversation_old', def: 'CHECK (true)' },
      { tbl: 'ai_conversation', def: 'CHECK (true)' },
    ]);

    const result = await constraintExists('ai_conversation_owner_exclusive')();

    expect(result.ok).toBe(false);
    expect(result.note).toContain('ai_conversation_old, ai_conversation');
    expect(result.note).toContain('tableConstraintExists');
  });

  it('leaves out inherited copies on partitions and inheritance children', async () => {
    // Postgres repeats a CHECK or FK on every partition under the same name;
    // those copies must not make the name read as ambiguous.
    queryRaw.mockResolvedValue([{ tbl: 'events', def: FK }]);

    expect(await constraintExists('events_userId_fkey')()).toEqual({ ok: true });
    expect(lastSql()).toContain('coninhcount = 0');
    expect(lastSql()).toContain('conparentid = 0');
  });

  it('names a domain constraint as one when it shares the name', async () => {
    queryRaw.mockResolvedValue([
      { tbl: null, def: 'CHECK ((VALUE > 0))' },
      { tbl: 'payments', def: 'CHECK ((amount > 0))' },
    ]);

    const result = await constraintExists('positive_amount')();

    expect(result.ok).toBe(false);
    expect(result.note).toContain('(a domain), payments');
    expect(result.note).not.toContain('null');
  });

  it('passes when the definition contains the asserted substring', async () => {
    queryRaw.mockResolvedValue([{ tbl: 'AppUserProfile', def: FK }]);

    const result = await constraintExists('fk', 'ON DELETE CASCADE')();

    expect(result.ok).toBe(true);
  });

  it('fails with a diagnostic note when the definition lacks the asserted substring', async () => {
    queryRaw.mockResolvedValue([
      {
        tbl: 'AppUserProfile',
        def: 'FOREIGN KEY (userId) REFERENCES "User"(id) ON DELETE SET NULL',
      },
    ]);

    const result = await constraintExists('fk', 'ON DELETE CASCADE')();

    expect(result.ok).toBe(false);
    // The note must surface BOTH the missing assertion and what was actually seen,
    // so an operator can tell a wrong-policy FK from an absent one.
    expect(result.note).toContain('ON DELETE CASCADE');
    expect(result.note).toContain('ON DELETE SET NULL');
  });

  it('treats a null definition (no row) as not-ok even with a predicate', async () => {
    queryRaw.mockResolvedValue([{ tbl: null, def: null }]);
    expect(await constraintExists('fk', 'anything')()).toEqual({ ok: false });
  });
});

describe('tableConstraintExists', () => {
  // As Postgres deparses A6 (read back from a migrated database).
  const LEASE =
    'CHECK (((("leaseToken" IS NULL) = ("leaseExpiresAt" IS NULL)) AND (("leaseToken" IS NULL) OR (length("leaseToken") > 0))))';

  it('looks the constraint up on the named table in the current schema', async () => {
    queryRaw.mockResolvedValue([{ def: LEASE }]);

    const result = await tableConstraintExists(
      'ai_workflow_execution',
      'ai_workflow_execution_lease_pair_coherent'
    )();

    expect(result).toEqual({ ok: true });
    // Held to the table by its oid, not just the name: a same-named constraint
    // on a copied table or in a backup schema cannot answer for this one.
    expect(lastSql()).toContain('con.conrelid');
    expect(lastSql()).toContain('c.relname =');
    expect(lastSql()).toContain('n.nspname = current_schema()');
    expect(lastValues()).toEqual([
      'ai_workflow_execution',
      'ai_workflow_execution_lease_pair_coherent',
    ]);
  });

  it('fails, naming the table, when the table has no constraint of that name', async () => {
    queryRaw.mockResolvedValue([]);

    const result = await tableConstraintExists(
      'ai_conversation',
      'ai_conversation_owner_exclusive'
    )();

    expect(result.ok).toBe(false);
    expect(result.note).toContain('ai_conversation');
  });

  it('passes when the definition matches exactly', async () => {
    queryRaw.mockResolvedValue([{ def: LEASE }]);
    expect(await tableConstraintExists('t', 'c', LEASE)()).toEqual({ ok: true });
  });

  it('accepts a constraint added NOT VALID, which is still enforced on new rows', async () => {
    queryRaw.mockResolvedValue([{ def: `${LEASE} NOT VALID` }]);
    expect(await tableConstraintExists('t', 'c', LEASE)()).toEqual({ ok: true });
  });

  it('fails a weakened predicate that still contains the old words', async () => {
    // `> 0` loosened to `>= 0`: a substring check for "length" passes this.
    const weakened =
      'CHECK (((("leaseToken" IS NULL) = ("leaseExpiresAt" IS NULL)) AND (("leaseToken" IS NULL) OR (length("leaseToken") >= 0))))';
    queryRaw.mockResolvedValue([{ def: weakened }]);

    const result = await tableConstraintExists('t', 'c', LEASE)();

    expect(result.ok).toBe(false);
    expect(result.note).toContain(`expected: ${LEASE}`);
    expect(result.note).toContain(`saw: ${weakened}`);
  });

  it("holds a { contains } definition to a substring of this table's constraint", async () => {
    queryRaw.mockResolvedValue([
      { def: 'FOREIGN KEY ("userId") REFERENCES "user"(id) ON DELETE CASCADE' },
    ]);

    expect(await tableConstraintExists('t', 'fk', { contains: 'ON DELETE CASCADE' })()).toEqual({
      ok: true,
    });
    const missing = await tableConstraintExists('t', 'fk', { contains: 'ON DELETE SET NULL' })();
    expect(missing.ok).toBe(false);
    expect(missing.note).toContain('ON DELETE SET NULL');
  });
});

describe('app drift-probe registry', () => {
  it('registers probes and returns them in registration order', () => {
    registerAppDriftProbe(probe('first'));
    registerAppDriftProbe(probe('second'));

    expect(getAppDriftProbes().map((p) => p.name)).toEqual(['first', 'second']);
  });

  it('returns a defensive copy — mutating it does not corrupt the registry', () => {
    registerAppDriftProbe(probe('only'));

    getAppDriftProbes().push(probe('sneaky'));

    expect(getAppDriftProbes().map((p) => p.name)).toEqual(['only']);
  });

  it('throws on a duplicate probe name', () => {
    registerAppDriftProbe(probe('dup'));
    expect(() => registerAppDriftProbe(probe('dup'))).toThrow(
      /Duplicate app drift probe name: "dup"/
    );
  });

  it('resetAppDriftProbes clears the registry', () => {
    registerAppDriftProbe(probe('x'));
    resetAppDriftProbes();
    expect(getAppDriftProbes()).toEqual([]);
  });
});

describe('mergeDriftProbes', () => {
  it('concatenates platform probes before app probes', () => {
    const merged = mergeDriftProbes([probe('A1'), probe('A2')], [probe('app1')]);
    expect(merged.map((p) => p.name)).toEqual(['A1', 'A2', 'app1']);
  });

  it('throws when an app probe reuses a platform probe name (anti-shadowing)', () => {
    expect(() => mergeDriftProbes([probe('A3')], [probe('A3')])).toThrow(
      /App drift probe "A3" collides with a platform/
    );
  });

  it('allows an empty app set', () => {
    const merged = mergeDriftProbes([probe('A1')], []);
    expect(merged.map((p) => p.name)).toEqual(['A1']);
  });
});

describe('tenancyDriftProbes', () => {
  const roster = new Map([
    ['AiAgent', 'ai_agent'],
    ['AiAgentEmbedToken', 'ai_agent_embed_token'],
    ['AppWidget', 'app_widget'],
  ]);

  it('derives one policy probe per roster entry at single, in roster order', () => {
    const probes = tenancyDriftProbes(roster, { multi: false });
    expect(probes.map((p) => p.name)).toEqual([
      'T1 org_isolation on ai_agent (AiAgent)',
      'T2 org_isolation on ai_agent_embed_token (AiAgentEmbedToken)',
      'T3 org_isolation on app_widget (AppWidget)',
    ]);
    expect(probes.map((p) => p.table)).toEqual(['ai_agent', 'ai_agent_embed_token', 'app_widget']);
    expect(new Set(probes.map((p) => p.kind))).toEqual(new Set(['RLS policy']));
  });

  it('adds an enabled-and-forced probe per table at multi, interleaved after its policy probe', () => {
    const probes = tenancyDriftProbes(roster, { multi: true });
    expect(probes).toHaveLength(6);
    expect(probes.map((p) => p.name.split(' ')[0])).toEqual([
      'T1',
      'T1f',
      'T2',
      'T2f',
      'T3',
      'T3f',
    ]);
    expect(probes[1]).toMatchObject({ kind: 'RLS flags', table: 'ai_agent' });
  });

  it('asks pg_policies for org_isolation, and pg_class for both flags', async () => {
    const [policy, flags] = tenancyDriftProbes(roster, { multi: true });
    queryRaw.mockResolvedValueOnce([{ count: 1n }]);
    expect(await policy.probe()).toEqual({ ok: true });
    expect(lastSql()).toContain('pg_policies');
    expect(lastValues()).toEqual(['ai_agent', 'org_isolation']);

    queryRaw.mockResolvedValueOnce([{ enabled: true, forced: false }]);
    const result = await flags.probe();
    expect(result.ok).toBe(false);
    expect(result.note).toMatch(/not FORCED/);
    expect(lastSql()).toContain('relforcerowsecurity');
  });

  it('produces names that merge beside the A-series and a fork probe without collision', () => {
    const platform = [probe('A1 something'), ...tenancyDriftProbes(roster, { multi: true })];
    const merged = mergeDriftProbes(platform, [probe('B1 fork thing')]);
    expect(new Set(merged.map((p) => p.name)).size).toBe(merged.length);
  });

  it('derives nothing from an empty roster', () => {
    expect(tenancyDriftProbes(new Map(), { multi: true })).toEqual([]);
  });
});

describe('shipped lib/app/db-drift.ts scaffold', () => {
  it('registers zero probes by default (Sunrise ships the scaffold empty)', () => {
    registerAppDriftProbes();
    expect(getAppDriftProbes()).toEqual([]);
  });
});
