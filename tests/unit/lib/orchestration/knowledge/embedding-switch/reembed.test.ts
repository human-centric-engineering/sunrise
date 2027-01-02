/**
 * Unit Tests: the re-embedding job (§132 t-1252)
 *
 * Prisma is a small in-memory fake: chunks, the side vectors the job's insert
 * stores, failures and progress rows, with the job's raw queries answered by
 * what their SQL asks. The embed call is the test's own; `logCost` is mocked
 * and records the tenant scope it was called in. `smoke:embedding-switch`
 * runs the same job against a real database.
 *
 * Pins: no switch, or another runner's lease, does nothing; each org runs in
 * its own scope and the no-org group in the system one; at most 200 chunks a
 * run in calls of 100; a run stopped part way leaves the next the rest and no
 * text is embedded twice; a failed document is recorded and tried again, and
 * its record goes once it is finished; a cancel mid-run stores nothing more;
 * who pays decides where the cost row is written; and readiness.
 *
 * After the switch (t-1253): with no switch re-embedding, a stalled cut-over is
 * resumed (its module mocked here) and says so; else the latest `done` switch's
 * failed documents are embedded onto the chunk (an UPDATE, never the side
 * table), their failure record goes once every chunk has a vector, and a
 * provider-wide fault counts a group error while a document's fault is recorded.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'single' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

interface FakeChunk {
  id: string;
  documentId: string;
  content: string;
  orgId: string | null;
}

const db = vi.hoisted(() => ({
  state: 'embedding',
  unreachableSince: null as Date | null,
  leaseFree: true,
  /** Another runner took the lease over after this one's first group. */
  leaseStolenAfter: null as number | null,
  renewals: 0,
  chunks: [] as FakeChunk[],
  vectors: new Set<string>(),
  failures: new Map<
    string,
    { reason: string; tries: number; orgId: string | null; lastFailedAt: Date }
  >(),
  progress: [] as Array<{ orgId: string | null; state: string; org: { status: string } | null }>,
  orgs: [] as string[],
  refreshThrowsFor: null as string | null,
  /** When the latest done switch moved search; undefined: the field is not set. */
  switchedAt: undefined as Date | undefined,
  /** Orgs whose status is not ACTIVE. */
  suspendedOrgs: new Set<string>(),
  /** The text of every raw statement the job executed. */
  executed: [] as string[],
}));

function sqlText(strings: unknown): string {
  return Array.isArray(strings) ? (strings as string[]).join('?') : String(strings);
}

/** The values of a Prisma.Sql fragment passed into a raw query, flattened. */
function flatValues(values: unknown[]): unknown[] {
  return values.flatMap((v) =>
    v &&
    typeof v === 'object' &&
    'values' in v &&
    Array.isArray((v as { values: unknown[] }).values)
      ? flatValues((v as { values: unknown[] }).values)
      : [v]
  );
}

/** The org a fragment filters on: the first `orgId` value, or null for `IS NULL`. */
function orgOfFilter(values: unknown[]): string | null {
  const filter = values.find(
    (v) =>
      v &&
      typeof v === 'object' &&
      'sql' in v &&
      String((v as { sql: string }).sql).includes('orgId')
  ) as { values: unknown[]; sql: string } | undefined;
  if (!filter || filter.sql.includes('IS NULL')) return null;
  return filter.values[0] as string;
}

const mockPrisma = vi.hoisted(() => {
  const p = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    aiEmbeddingSwitch: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    aiEmbeddingSwitchFailure: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    aiEmbeddingSwitchOrg: {
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      findMany: vi.fn(),
    },
    aiKnowledgeChunk: { count: vi.fn() },
    org: { findMany: vi.fn() },
  };
  return p;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockCutover = vi.hoisted(() => ({ resumeStalledCutover: vi.fn() }));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/cutover', () => mockCutover);

const costCalls = vi.hoisted(
  () => [] as Array<{ params: Record<string, unknown>; orgId: unknown; source: unknown }>
);
vi.mock('@/lib/orchestration/llm/cost-tracker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orchestration/llm/cost-tracker')>();
  const { getTenantContext } = await import('@/lib/tenancy/context');
  return {
    ...actual,
    logCost: vi.fn(async (params: Record<string, unknown>) => {
      const ctx = getTenantContext();
      costCalls.push({ params, orgId: ctx?.orgId, source: ctx?.source });
      return null;
    }),
  };
});

import {
  CHUNKS_PER_CALL,
  CHUNKS_PER_ORG_PER_RUN,
  LEASE_MS,
  retryBackoffMs,
  runEmbeddingSwitchJob,
  STRAY_SWEEP_MS,
} from '@/lib/orchestration/knowledge/embedding-switch/reembed';
import type { SwitchEmbedResult } from '@/lib/orchestration/knowledge/embedding-switch/embed';
import { getTenantContext } from '@/lib/tenancy/context';
import { ProviderError } from '@/lib/orchestration/llm/provider';
import { ProviderCallRefusedError } from '@/lib/orchestration/llm/provider-eligibility';
import { SpendCapExceededError } from '@/lib/orchestration/llm/spend-caps';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const RUN = {
  id: 'sw1',
  toModelId: 'text-embedding-3-small',
  toProvider: 'openai',
  toDimensions: 3,
  toProviderModelId: 'pm1',
};

function chunks(documentId: string, count: number, orgId: string | null): FakeChunk[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${documentId}-c${i}`,
    documentId,
    content: `${documentId} text ${i}`,
    orgId,
  }));
}

const embeddedTexts = new Map<string, number>();
const embedScopes: Array<{ orgId: unknown; source: unknown }> = [];
function okEmbed(texts: string[]): Promise<SwitchEmbedResult> {
  const ctx = getTenantContext();
  embedScopes.push({ orgId: ctx?.orgId, source: ctx?.source });
  for (const t of texts) embeddedTexts.set(t, (embeddedTexts.get(t) ?? 0) + 1);
  return Promise.resolve({
    embeddings: texts.map(() => [0.1, 0.2, 0.3]),
    inputTokens: 1_000_000 * texts.length,
    ownKey: false,
    isLocal: false,
    providerType: 'openai-compatible',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TENANCY_MODE = 'single';
  db.state = 'embedding';
  db.unreachableSince = null;
  db.leaseFree = true;
  db.leaseStolenAfter = null;
  db.renewals = 0;
  db.chunks = [];
  db.vectors = new Set();
  db.failures = new Map();
  db.progress = [];
  db.orgs = [INSTALL_ORG_ID];
  db.refreshThrowsFor = null;
  db.switchedAt = undefined;
  db.suspendedOrgs = new Set();
  db.executed = [];
  embeddedTexts.clear();
  embedScopes.length = 0;
  costCalls.length = 0;

  mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) =>
    cb(mockPrisma)
  );
  mockPrisma.org.findMany.mockImplementation(async () => db.orgs.map((id) => ({ id })));
  mockCutover.resumeStalledCutover.mockResolvedValue(null);
  mockPrisma.aiEmbeddingSwitch.findFirst.mockImplementation(
    async ({ where }: { where: { state: { in?: string[]; not?: string } } }) => {
      // After the switch: the latest switch that was not cancelled, in any state.
      if (where.state.not !== undefined) {
        return db.state === where.state.not
          ? null
          : {
              ...RUN,
              unreachableSince: db.unreachableSince,
              state: db.state,
              switchedAt: db.switchedAt,
            };
      }
      return ['embedding', 'ready'].includes(db.state)
        ? { ...RUN, unreachableSince: db.unreachableSince }
        : null;
    }
  );
  mockPrisma.aiEmbeddingSwitch.findUnique.mockImplementation(async () => ({ state: db.state }));
  mockPrisma.aiEmbeddingSwitch.updateMany.mockImplementation(
    async ({
      data,
      where,
    }: {
      data: Record<string, unknown>;
      where: Record<string, unknown> & { state?: { in: string[] } | string };
    }) => {
      if ('unreachableSince' in data) {
        db.unreachableSince = data.unreachableSince as Date | null;
        return { count: 1 };
      }
      if ('leaseUntil' in data && data.leaseUntil !== null) {
        if ('OR' in where) return { count: db.leaseFree ? 1 : 0 };
        // A renewal: held while re-embedding and nobody took it over.
        db.renewals += 1;
        const stolen = db.leaseStolenAfter !== null && db.renewals > db.leaseStolenAfter;
        const states = typeof where.state === 'object' ? where.state.in : ['embedding', 'ready'];
        const holds = states.includes(db.state);
        return { count: holds && !stolen ? 1 : 0 };
      }
      if (data.state === 'ready' && where.state === 'embedding' && db.state === 'embedding') {
        db.state = 'ready';
        return { count: 1 };
      }
      return { count: 'leaseUntil' in data ? 1 : 0 };
    }
  );
  mockPrisma.aiEmbeddingSwitchFailure.findMany.mockImplementation(
    async ({ where }: { where: { orgId: string | null } }) =>
      [...db.failures.entries()]
        .filter(([, f]) => f.orgId === where.orgId)
        .map(([documentId, f]) => ({ documentId, tries: f.tries, lastFailedAt: f.lastFailedAt }))
  );
  // Evaluates the one filter the job sends: a failure of no org or of an active org.
  mockPrisma.aiEmbeddingSwitchFailure.findFirst.mockImplementation(
    async ({ where }: { where: { OR?: unknown } }) => {
      const counts = [...db.failures.values()].filter(
        (f) => !where.OR || f.orgId === null || !db.suspendedOrgs.has(f.orgId)
      );
      return counts.length > 0 ? { id: 'f' } : null;
    }
  );
  mockPrisma.aiEmbeddingSwitchFailure.upsert.mockImplementation(
    async ({
      where,
      create,
    }: {
      where: { switchId_documentId: { documentId: string } };
      create: { reason: string; orgId: string | null };
    }) => {
      const id = where.switchId_documentId.documentId;
      const found = db.failures.get(id);
      db.failures.set(id, {
        reason: create.reason,
        tries: (found?.tries ?? 0) + 1,
        orgId: create.orgId,
        lastFailedAt: new Date(),
      });
    }
  );
  mockPrisma.aiEmbeddingSwitchFailure.deleteMany.mockImplementation(
    async ({ where }: { where: { documentId: string } }) => {
      db.failures.delete(where.documentId);
      return { count: 1 };
    }
  );
  mockPrisma.aiKnowledgeChunk.count.mockImplementation(
    async ({ where }: { where: { documentId: string } }) =>
      db.chunks.filter((c) => c.documentId === where.documentId && !db.vectors.has(c.id)).length
  );
  mockPrisma.aiEmbeddingSwitchOrg.findFirst.mockImplementation(
    async ({ where }: { where: { orgId: string | null } }) =>
      db.progress.some((p) => p.orgId === where.orgId) ? { id: 'p' } : null
  );
  mockPrisma.aiEmbeddingSwitchOrg.create.mockImplementation(
    async ({ data }: { data: { orgId: string | null } }) => {
      db.progress.push({ orgId: data.orgId, state: 'embedding', org: { status: 'ACTIVE' } });
      return { id: 'p' };
    }
  );
  mockPrisma.aiEmbeddingSwitchOrg.updateMany.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: { orgId: string | null; state?: { not: string } };
      data: { state?: string };
    }) => {
      const row = db.progress.find((p) => p.orgId === where.orgId);
      // The one state filter the job sends: rows in that state are left alone.
      if (row && where.state && row.state === where.state.not) return { count: 0 };
      if (row && data.state) row.state = data.state;
      return { count: row ? 1 : 0 };
    }
  );
  mockPrisma.aiEmbeddingSwitchOrg.findMany.mockImplementation(async () =>
    db.progress.map((p) => ({ orgId: p.orgId, state: p.state, org: p.org }))
  );

  mockPrisma.$queryRaw.mockImplementation(async (strings: unknown, ...values: unknown[]) => {
    const text = sqlText(strings);
    if (text.includes('FOR SHARE')) return [{ state: db.state }];
    const org = orgOfFilter(values);
    const inGroup = (c: FakeChunk) => c.orgId === org;
    if (text.includes('WITH d AS')) {
      if (db.refreshThrowsFor !== null && db.refreshThrowsFor === org)
        throw new Error('count failed');
      const docs = [...new Set(db.chunks.filter(inGroup).map((c) => c.documentId))];
      const left = docs.filter(
        (d) =>
          db.chunks.some((c) => c.documentId === d && !db.vectors.has(c.id)) && !db.failures.has(d)
      );
      return [
        {
          documentsTotal: docs.length,
          documentsDone: docs.length - left.length,
          chunksTotal: db.chunks.filter(inGroup).length,
          chunksDone: db.chunks.filter((c) => inGroup(c) && db.vectors.has(c.id)).length,
          documentsLeft: left.length,
        },
      ];
    }
    const flat = flatValues(values);
    const limit = flat.filter((v): v is number => typeof v === 'number').at(-1) ?? 0;
    // After the switch: one document's chunks with no vector of the new model.
    if (!text.includes('ai_knowledge_chunk_switch_vector')) {
      const documentId = flat.find(
        (v) => typeof v === 'string' && db.chunks.some((c) => c.documentId === v)
      );
      return db.chunks
        .filter((c) => inGroup(c) && c.documentId === documentId && !db.vectors.has(c.id))
        .slice(0, limit)
        .map(({ id, documentId: d, content }) => ({ id, documentId: d, content }));
    }
    // Pending chunks: of the given documents (a retry), or of any not failed.
    const only = flat.find((v): v is string[] => Array.isArray(v));
    return db.chunks
      .filter((c) => inGroup(c) && !db.vectors.has(c.id))
      .filter((c) => (only ? only.includes(c.documentId) : !db.failures.has(c.documentId)))
      .slice(0, limit)
      .map(({ id, documentId, content }) => ({ id, documentId, content }));
  });
  mockPrisma.$executeRaw.mockImplementation(async (strings: unknown, ...values: unknown[]) => {
    db.executed.push(sqlText(strings));
    const ids = values.find((v): v is string[] => Array.isArray(v)) ?? [];
    let stored = 0;
    for (const id of ids) {
      if (db.chunks.some((c) => c.id === id) && !db.vectors.has(id)) {
        db.vectors.add(id);
        stored += 1;
      }
    }
    return stored;
  });
});

describe('runEmbeddingSwitchJob — when it does nothing', () => {
  it('does nothing when no switch is re-embedding', async () => {
    db.state = 'done';

    await expect(runEmbeddingSwitchJob({ embed: okEmbed })).resolves.toEqual({
      switchId: null,
      embedded: 0,
      failed: 0,
      groupErrors: 0,
      becameReady: false,
      skipped: 'no_switch',
    });
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
  });

  it('leaves the switch to the runner that holds its lease', async () => {
    db.leaseFree = false;
    db.chunks = chunks('d1', 2, INSTALL_ORG_ID);

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.skipped).toBe('leased');
    expect(embeddedTexts.size).toBe(0);
  });
});

describe('runEmbeddingSwitchJob — re-embedding', () => {
  it('stores a vector for every chunk, per org in its scope, and becomes ready', async () => {
    db.orgs = [INSTALL_ORG_ID, 'org_b'];
    db.chunks = [...chunks('d1', 2, INSTALL_ORG_ID), ...chunks('d2', 3, 'org_b')];

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result).toEqual({
      switchId: 'sw1',
      embedded: 5,
      failed: 0,
      groupErrors: 0,
      becameReady: true,
    });
    expect(db.vectors.size).toBe(5);
    expect(embedScopes.map((s) => s.orgId)).toEqual([INSTALL_ORG_ID, 'org_b']);
    expect(db.state).toBe('ready');
    // A progress row for each org that had chunks, set ready.
    expect(db.progress.map((p) => [p.orgId, p.state])).toEqual([
      [INSTALL_ORG_ID, 'ready'],
      ['org_b', 'ready'],
    ]);
    // The lease is released.
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'sw1', leaseUntil: expect.any(Date) },
      data: { leaseUntil: null },
    });
  });

  it('embeds at most 200 chunks a run, in calls of 100, and the next run the rest — never one twice', async () => {
    expect([CHUNKS_PER_ORG_PER_RUN, CHUNKS_PER_CALL]).toEqual([200, 100]);
    db.chunks = chunks('big', 250, INSTALL_ORG_ID);
    const sizes: number[] = [];
    const embed = (texts: string[]) => {
      sizes.push(texts.length);
      return okEmbed(texts);
    };

    const first = await runEmbeddingSwitchJob({ embed });
    expect(first.embedded).toBe(200);
    expect(sizes).toEqual([100, 100]);
    expect(first.becameReady).toBe(false);

    const second = await runEmbeddingSwitchJob({ embed });
    expect(second.embedded).toBe(50);
    expect(sizes).toEqual([100, 100, 50]);
    expect(second.becameReady).toBe(true);
    expect(embeddedTexts.size).toBe(250);
    expect([...embeddedTexts.values()].every((n) => n === 1)).toBe(true);
  });

  it('resumes a document stopped half way: the next run embeds only what is left', async () => {
    db.chunks = chunks('big', 150, INSTALL_ORG_ID);
    let calls = 0;
    const stopsAfter100 = (texts: string[]) =>
      ++calls > 1 ? Promise.reject(new Error('stopped half way')) : okEmbed(texts);

    const first = await runEmbeddingSwitchJob({ embed: stopsAfter100 });
    expect(first.embedded).toBe(100);
    expect(first.failed).toBe(1);
    expect(db.failures.get('big')?.reason).toBe('stopped half way');

    const second = await runEmbeddingSwitchJob({ embed: okEmbed });
    expect(second.embedded).toBe(50);
    expect(embeddedTexts.size).toBe(150);
    expect([...embeddedTexts.values()].every((n) => n === 1)).toBe(true);
    // Finished, so its failure record goes.
    expect(db.failures.has('big')).toBe(false);
  });

  it('records a failed document with its reason, embeds the others, and is ready with it listed', async () => {
    db.chunks = [...chunks('bad', 2, INSTALL_ORG_ID), ...chunks('good', 2, INSTALL_ORG_ID)];
    const embed = (texts: string[]) =>
      texts[0].startsWith('bad')
        ? Promise.reject(new Error('the provider refused this text'))
        : okEmbed(texts);

    const result = await runEmbeddingSwitchJob({ embed });

    expect(result).toMatchObject({ embedded: 2, failed: 1, becameReady: true });
    expect(db.failures.get('bad')).toMatchObject({
      reason: 'the provider refused this text',
      tries: 1,
      orgId: INSTALL_ORG_ID,
    });

    // The next run tries it again; it fails again, one more try.
    await runEmbeddingSwitchJob({ embed });
    expect(db.failures.get('bad')?.tries).toBe(2);
  });

  it('gives a failing document one call a run, so the rest still move', async () => {
    db.chunks = [...chunks('poison', 250, INSTALL_ORG_ID), ...chunks('fine', 3, INSTALL_ORG_ID)];
    const embed = (texts: string[]) =>
      texts[0].startsWith('poison') ? Promise.reject(new Error('refused')) : okEmbed(texts);
    // The first run records it, with the fresh documents behind it.
    await runEmbeddingSwitchJob({ embed });
    db.vectors.clear();
    const calls: number[] = [];

    await runEmbeddingSwitchJob({
      embed: (texts) => {
        calls.push(texts.length);
        return embed(texts);
      },
    });

    expect(calls[0]).toBe(100);
    expect(db.vectors.size).toBe(3);
  });

  it('backs a document off after three tries: 15 minutes, doubling, at most a day', async () => {
    expect([0, 1, 2].map(retryBackoffMs)).toEqual([0, 0, 0]);
    expect(retryBackoffMs(3)).toBe(15 * 60 * 1000);
    expect(retryBackoffMs(4)).toBe(30 * 60 * 1000);
    expect(retryBackoffMs(20)).toBe(24 * 60 * 60 * 1000);

    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    db.failures.set('bad', {
      reason: 'refused',
      tries: 3,
      orgId: INSTALL_ORG_ID,
      lastFailedAt: new Date(),
    });
    const calls: string[][] = [];
    await runEmbeddingSwitchJob({
      embed: (texts) => {
        calls.push(texts);
        return okEmbed(texts);
      },
    });
    expect(calls).toEqual([]);

    db.failures.get('bad')!.lastFailedAt = new Date(Date.now() - 16 * 60 * 1000);
    await runEmbeddingSwitchJob({ embed: okEmbed });
    expect(db.vectors.has('bad-c0')).toBe(true);
  });

  it('tries the failed document waiting longest first, then the next one in a later run', async () => {
    db.chunks = [...chunks('a-big', 150, INSTALL_ORG_ID), ...chunks('z-small', 1, INSTALL_ORG_ID)];
    const old = new Date(Date.now() - 60_000);
    db.failures.set('z-small', { reason: 'x', tries: 1, orgId: INSTALL_ORG_ID, lastFailedAt: old });
    db.failures.set('a-big', {
      reason: 'x',
      tries: 1,
      orgId: INSTALL_ORG_ID,
      lastFailedAt: new Date(),
    });
    mockPrisma.aiEmbeddingSwitchFailure.findMany.mockImplementation(async () =>
      [...db.failures.entries()]
        .sort(([, a], [, b]) => a.lastFailedAt.getTime() - b.lastFailedAt.getTime())
        .map(([documentId, f]) => ({ documentId, tries: f.tries, lastFailedAt: f.lastFailedAt }))
    );
    const first: string[] = [];

    await runEmbeddingSwitchJob({
      embed: (texts) => {
        first.push(texts[0].split(' ')[0]);
        return okEmbed(texts);
      },
    });

    // The small one waited longest: it is tried, though its id sorts last.
    expect(first[0]).toBe('z-small');
  });

  it('clears the record of a failed document with nothing left to embed', async () => {
    db.chunks = [];
    db.failures.set('gone', {
      reason: 'x',
      tries: 1,
      orgId: INSTALL_ORG_ID,
      lastFailedAt: new Date(),
    });

    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(db.failures.has('gone')).toBe(false);
  });

  it('fails no document for a fault of the provider, and is not ready on it', async () => {
    db.chunks = [...chunks('d1', 1, INSTALL_ORG_ID), ...chunks('d2', 1, INSTALL_ORG_ID)];
    const down = () =>
      Promise.reject(new ProviderError('unreachable', { code: 'network', retriable: true }));

    const result = await runEmbeddingSwitchJob({ embed: down });

    expect(db.failures.size).toBe(0);
    expect(result).toMatchObject({ failed: 0, groupErrors: 1, becameReady: false });
  });

  it('logs the cost of a call answered with too few vectors, then fails the document', async () => {
    db.orgs = ['org_a'];
    db.chunks = chunks('d1', 2, 'org_a');
    const short = (texts: string[]) =>
      okEmbed(texts).then((r) => ({ ...r, embeddings: r.embeddings.slice(1) }));

    const result = await runEmbeddingSwitchJob({ embed: short });

    expect(result.failed).toBe(1);
    expect(costCalls).toHaveLength(1);
    expect(mockPrisma.aiEmbeddingSwitchOrg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ costUsd: { increment: 0.04 } }) })
    );
  });

  it('cuts a very long failure reason', async () => {
    db.chunks = chunks('d1', 1, INSTALL_ORG_ID);

    await runEmbeddingSwitchJob({ embed: () => Promise.reject(new Error('x'.repeat(2000))) });

    expect(db.failures.get('d1')?.reason).toHaveLength(1001);
  });

  it('records vectors of the wrong width as a failure, storing none', async () => {
    db.chunks = chunks('d1', 2, INSTALL_ORG_ID);
    const wrongWidth = (texts: string[]) =>
      okEmbed(texts).then((r) => ({ ...r, embeddings: r.embeddings.map(() => [1, 2]) }));

    const result = await runEmbeddingSwitchJob({ embed: wrongWidth });

    expect(result.failed).toBe(1);
    expect(db.vectors.size).toBe(0);
    expect(db.failures.get('d1')?.reason).toContain('3 were expected');
  });

  it('stores nothing more once the switch is cancelled mid-run', async () => {
    db.chunks = [...chunks('d1', 1, INSTALL_ORG_ID), ...chunks('d2', 1, INSTALL_ORG_ID)];
    const cancelsAfterFirst = (texts: string[]) => {
      if (texts[0].startsWith('d2')) db.state = 'cancelled';
      return okEmbed(texts);
    };

    const result = await runEmbeddingSwitchJob({ embed: cancelsAfterFirst });

    expect(result.embedded).toBe(1);
    expect([...db.vectors]).toEqual(['d1-c0']);
  });

  it('re-embeds the documents of no org under the system scope, their call as the install org at multi', async () => {
    mockEnv.TENANCY_MODE = 'multi';
    db.orgs = [];
    db.chunks = chunks('orphan', 2, null);
    const readScopes: unknown[] = [];
    const original = mockPrisma.$queryRaw.getMockImplementation();
    mockPrisma.$queryRaw.mockImplementation(async (...args: unknown[]) => {
      readScopes.push(getTenantContext()?.source);
      return original?.(...args);
    });

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.embedded).toBe(2);
    expect(embedScopes).toEqual([{ orgId: INSTALL_ORG_ID, source: 'job' }]);
    expect(readScopes.every((s) => s === 'system')).toBe(true);
    expect(db.progress).toEqual([{ orgId: null, state: 'ready', org: { status: 'ACTIVE' } }]);
    // The operator pays for documents of no org.
    expect(costCalls.every((c) => c.orgId === null)).toBe(true);
  });

  it('counts a group that threw outside a document and still runs the next', async () => {
    db.orgs = [INSTALL_ORG_ID, 'org_b'];
    db.chunks = [...chunks('d1', 1, INSTALL_ORG_ID), ...chunks('d2', 1, 'org_b')];
    db.refreshThrowsFor = INSTALL_ORG_ID;

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.groupErrors).toBe(1);
    expect(db.vectors.has('d2-c0')).toBe(true);
    // The install org's row stayed `embedding`, so the switch is not ready.
    expect(result.becameReady).toBe(false);
  });
});

describe('runEmbeddingSwitchJob — a provider that does not answer (t-1285)', () => {
  /** What a refused connection is once `toProviderError` has it: no status, not retriable. */
  const refused = () =>
    new ProviderError('Connection error.', {
      code: 'provider_error',
      retriable: false,
      cause: new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    });
  const busy = () =>
    new ProviderError('slow down', { code: 'http_429', status: 429, retriable: true });
  const down = vi.fn((_texts: string[], _model: unknown) => Promise.reject(refused()));

  beforeEach(() => {
    down.mockClear();
  });

  it('fails no document, is not ready, and tries the same chunks on the next run', async () => {
    db.chunks = [...chunks('d1', 2, INSTALL_ORG_ID), ...chunks('d2', 1, INSTALL_ORG_ID)];

    const first = await runEmbeddingSwitchJob({ embed: down });

    expect(first).toMatchObject({
      embedded: 0,
      failed: 0,
      groupErrors: 1,
      becameReady: false,
      waitingForProvider: true,
    });
    expect(db.failures.size).toBe(0);
    expect(db.state).toBe('embedding');

    const second = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(second).toMatchObject({ embedded: 3, failed: 0, becameReady: true });
    expect(second.waitingForProvider).toBeUndefined();
    // The host is asked about a short text first; then the same three chunks.
    expect([...embeddedTexts.keys()][0]).toBe('ping');
    expect(embeddedTexts.size).toBe(4);
  });

  it('still records an error about one document against it, and embeds the rest', async () => {
    db.chunks = [...chunks('a-bad', 1, INSTALL_ORG_ID), ...chunks('b-good', 1, INSTALL_ORG_ID)];
    const nonsense = new ProviderError('not the expected shape', {
      code: 'invalid_response',
      retriable: false,
    });

    const result = await runEmbeddingSwitchJob({
      embed: (texts) => (texts[0].startsWith('a-bad') ? Promise.reject(nonsense) : okEmbed(texts)),
    });

    expect([...db.failures.keys()]).toEqual(['a-bad']);
    expect(result).toMatchObject({ embedded: 1, failed: 1, groupErrors: 0 });
    expect(result.waitingForProvider).toBeUndefined();
    expect(db.unreachableSince).toBeNull();
  });

  describe('a failure that could be one document’s doing', () => {
    const dropped = () =>
      new ProviderError('Connection error.', {
        code: 'provider_error',
        retriable: false,
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    const failing = () =>
      new ProviderError('input too long', { code: 'http_500', status: 500, retriable: true });

    it.each([
      ['a dropped connection', dropped],
      ['a 500', failing],
    ])(
      'is recorded against the document when the host answers a short text after %s, and the rest go on',
      async (_label, fault) => {
        db.chunks = [...chunks('a-bad', 1, INSTALL_ORG_ID), ...chunks('b-good', 1, INSTALL_ORG_ID)];

        const result = await runEmbeddingSwitchJob({
          embed: (texts) =>
            texts[0].startsWith('a-bad') ? Promise.reject(fault()) : okEmbed(texts),
        });

        expect([...db.failures.keys()]).toEqual(['a-bad']);
        expect(result).toMatchObject({ embedded: 1, failed: 1, groupErrors: 0, becameReady: true });
        expect(result.waitingForProvider).toBeUndefined();
        // The short text was paid for, so it is on the books, as is b-good's.
        expect(embeddedTexts.get('ping')).toBe(1);
        expect(costCalls).toHaveLength(2);
      }
    );

    it.each([
      ['a dropped connection', dropped],
      ['a 500', failing],
    ])('is the provider’s when the short text fails too, after %s', async (_label, fault) => {
      db.chunks = chunks('d1', 1, INSTALL_ORG_ID);
      const embed = vi.fn(() => Promise.reject(fault()));
      const result = await runEmbeddingSwitchJob({ embed });
      expect(embed).toHaveBeenCalledTimes(2);
      expect(db.failures.size).toBe(0);
      expect(result).toMatchObject({ failed: 0, groupErrors: 1, waitingForProvider: true });
    });
  });

  describe('a host that one document brings down', () => {
    /** Up again by the next run, and down from the moment it is sent `a-bad` until then. */
    function crashingHost() {
      let up = true;
      const gone = (code: string) =>
        new ProviderError('Connection error.', {
          code: 'provider_error',
          retriable: false,
          cause: Object.assign(new Error(code), { code }),
        });
      return {
        restart: () => {
          up = true;
        },
        embed: vi.fn((texts: string[]) => {
          if (!up) return Promise.reject(gone('ECONNREFUSED'));
          if (!texts[0].startsWith('a-bad')) return okEmbed(texts);
          up = false;
          return Promise.reject(gone('ECONNRESET'));
        }),
      };
    }

    it('is found out on the next run, and no longer holds up the rest', async () => {
      db.chunks = [...chunks('a-bad', 1, INSTALL_ORG_ID), ...chunks('b-good', 1, INSTALL_ORG_ID)];
      const host = crashingHost();

      // Nothing tells it from an outage yet.
      await runEmbeddingSwitchJob({ embed: host.embed });
      expect(db.failures.size).toBe(0);
      expect(db.unreachableSince).not.toBeNull();

      for (let run = 0; run < 4; run++) {
        host.restart();
        await runEmbeddingSwitchJob({ embed: host.embed });
      }

      expect([...db.failures.keys()]).toEqual(['a-bad']);
      expect(db.vectors.has('b-good-c0')).toBe(true);
      expect(db.state).toBe('ready');
      expect(db.unreachableSince).toBeNull();
    });

    it.each([
      ['its spend cap', new SpendCapExceededError('org', 'openai')],
      ['its approved providers', new ProviderCallRefusedError('openai', 'policy')],
    ])('is found out though the first org is stopped by %s', async (_label, refusal) => {
      db.orgs = ['org_a', 'org_b'];
      db.chunks = [...chunks('first', 1, 'org_a'), ...chunks('a-bad', 1, 'org_b')];
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      const host = crashingHost();
      await runEmbeddingSwitchJob({
        embed: (texts) =>
          getTenantContext()?.orgId === 'org_a' ? Promise.reject(refusal) : host.embed(texts),
      });
      expect(db.failures.has('a-bad')).toBe(true);
    });

    it('reads a refusal of the short text as an answer', async () => {
      db.chunks = chunks('a-bad', 1, INSTALL_ORG_ID);
      const refusal = new ProviderError('no', { code: 'http_400', status: 400, retriable: false });
      const host = crashingHost();
      const embed = vi.fn((texts: string[]) => {
        host.restart();
        return texts[0] === 'ping' ? Promise.reject(refusal) : host.embed(texts);
      });
      await runEmbeddingSwitchJob({ embed });
      expect([...db.failures.keys()]).toEqual(['a-bad']);

      // And when it is asked first, after a run that got no answer.
      db.failures.clear();
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      await runEmbeddingSwitchJob({ embed });
      expect([...db.failures.keys()]).toEqual(['a-bad']);
      expect(db.unreachableSince).toBeNull();
    });

    it('sends no document to a host still down: only the short text', async () => {
      db.chunks = chunks('d1', 1, INSTALL_ORG_ID);
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      await runEmbeddingSwitchJob({ embed: down });
      expect(down.mock.calls).toEqual([[['ping'], expect.anything()]]);
      expect(db.failures.size).toBe(0);
    });
  });

  it('stops the whole run at the first call with no answer, and only the org’s part when overloaded', async () => {
    db.orgs = ['org_a', 'org_b', 'org_c'];
    db.chunks = db.orgs.flatMap((org) => chunks(`doc-${org}`, 1, org));

    const unanswered = await runEmbeddingSwitchJob({ embed: down });
    expect(down).toHaveBeenCalledTimes(1);
    expect(unanswered.groupErrors).toBe(1);

    const overloaded = vi.fn((texts: string[]) =>
      texts[0].startsWith('doc-org_a') ? Promise.reject(busy()) : okEmbed(texts)
    );
    const result = await runEmbeddingSwitchJob({ embed: overloaded });
    // The short text first, as the last run got no answer; then every org.
    expect(overloaded).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({ embedded: 2, groupErrors: 1, waitingForProvider: true });
  });

  it('asks for no wait on a fault only a person can end', async () => {
    db.chunks = chunks('d1', 1, INSTALL_ORG_ID);
    for (const err of [
      new SpendCapExceededError('global', 'openai'),
      new ProviderError('no', { code: 'http_401', status: 401, retriable: false }),
      new ProviderError('off', { code: 'embedding_provider_inactive', retriable: false }),
    ]) {
      const result = await runEmbeddingSwitchJob({ embed: () => Promise.reject(err) });
      expect(result).toMatchObject({ groupErrors: 1, failed: 0, becameReady: false });
      expect(result.waitingForProvider).toBeUndefined();
    }
    expect(db.unreachableSince).toBeNull();
  });

  it('nor on a group error that is not the provider’s', async () => {
    db.chunks = chunks('d1', 1, INSTALL_ORG_ID);
    db.refreshThrowsFor = INSTALL_ORG_ID;
    const result = await runEmbeddingSwitchJob({ embed: okEmbed });
    expect(result.groupErrors).toBe(1);
    expect(result.waitingForProvider).toBeUndefined();
  });

  describe('since when', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const at = (iso: string) => {
      vi.setSystemTime(new Date(iso));
    };

    it('is the first run that got no answer, kept while it lasts, and cleared by the first that gets through', async () => {
      db.chunks = chunks('d1', 1, INSTALL_ORG_ID);

      at('2027-01-02T10:00:00Z');
      await runEmbeddingSwitchJob({ embed: down });
      at('2027-01-02T10:01:00Z');
      await runEmbeddingSwitchJob({ embed: down });
      expect(db.unreachableSince).toEqual(new Date('2027-01-02T10:00:00Z'));

      await runEmbeddingSwitchJob({ embed: okEmbed });
      expect(db.unreachableSince).toBeNull();
    });

    it('is this run for a provider that goes down part way, and counts what was embedded before', async () => {
      db.chunks = [...chunks('d1', 1, INSTALL_ORG_ID), ...chunks('d2', 1, INSTALL_ORG_ID)];
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      at('2027-01-02T10:00:00Z');

      const result = await runEmbeddingSwitchJob({
        embed: (texts, model) => (texts[0].startsWith('d2') ? down(texts, model) : okEmbed(texts)),
      });

      expect(result).toMatchObject({ embedded: 1, failed: 0, waitingForProvider: true });
      expect(db.unreachableSince).toEqual(new Date('2027-01-02T10:00:00Z'));
    });

    it.each([
      ['limits the rate', () => busy()],
      [
        'refuses the key',
        () => new ProviderError('no', { code: 'http_401', status: 401, retriable: false }),
      ],
    ])('is cleared once the provider answers, though it %s', async (_label, fault) => {
      db.chunks = chunks('d1', 1, INSTALL_ORG_ID);
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      await runEmbeddingSwitchJob({ embed: () => Promise.reject(fault()) });
      expect(db.unreachableSince).toBeNull();
    });

    it('is left by a run that only failed for a reason of ours', async () => {
      db.chunks = [];
      db.refreshThrowsFor = INSTALL_ORG_ID;
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      await runEmbeddingSwitchJob({ embed: okEmbed });
      expect(db.unreachableSince).toEqual(new Date('2027-01-01T00:00:00Z'));
    });

    it('is cleared by a run with nothing left to ask the provider', async () => {
      db.unreachableSince = new Date('2027-01-01T00:00:00Z');
      await runEmbeddingSwitchJob({ embed: down });
      expect(down).not.toHaveBeenCalled();
      expect(db.unreachableSince).toBeNull();
    });
  });
});

describe('runEmbeddingSwitchJob — the lease and a cancel', () => {
  it('stops at the next group, and releases nothing, once another runner holds the lease', async () => {
    db.orgs = [INSTALL_ORG_ID, 'org_b'];
    db.chunks = [...chunks('d1', 1, INSTALL_ORG_ID), ...chunks('d2', 1, 'org_b')];
    // Renewed before the first org and before its one call; taken over after.
    db.leaseStolenAfter = 2;

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect([...db.vectors]).toEqual(['d1-c0']);
    expect(result.becameReady).toBe(false);
    const releases = mockPrisma.aiEmbeddingSwitch.updateMany.mock.calls.filter(
      ([arg]) => (arg as { data: { leaseUntil: unknown } }).data.leaseUntil === null
    );
    expect(releases).toHaveLength(0);
  });

  it('renews its lease while one call waits longer than it lasts (t-1285)', async () => {
    db.chunks = chunks('d1', 1, INSTALL_ORG_ID);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      let answer = (): void => undefined;
      const sent = new Promise<void>((called) => {
        void runEmbeddingSwitchJob({
          embed: (texts) =>
            new Promise<void>((resolve) => {
              answer = resolve;
              called();
            }).then(() => okEmbed(texts)),
        }).then(() => {
          finished();
        });
      });
      let finished = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        finished = resolve;
      });
      await sent;
      const before = db.renewals;
      await vi.advanceTimersByTimeAsync(LEASE_MS * 1.5);
      expect(db.renewals - before).toBe(4);
      answer();
      await done;
      // Nothing goes on renewing once the run is over.
      expect(vi.getTimerCount()).toBe(0);
      expect(db.vectors.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases only its own lease', async () => {
    db.chunks = chunks('d1', 1, INSTALL_ORG_ID);

    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(mockPrisma.aiEmbeddingSwitch.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'sw1', leaseUntil: expect.any(Date) },
      data: { leaseUntil: null },
    });
  });

  it('makes no vendor call for the orgs after a cancel', async () => {
    db.orgs = [INSTALL_ORG_ID, 'org_b', 'org_c'];
    db.chunks = [
      ...chunks('d1', 1, INSTALL_ORG_ID),
      ...chunks('d2', 1, 'org_b'),
      ...chunks('d3', 1, 'org_c'),
    ];
    const cancelsAfterFirst = (texts: string[]) => {
      db.state = 'cancelled';
      return okEmbed(texts);
    };

    await runEmbeddingSwitchJob({ embed: cancelsAfterFirst });

    expect(embedScopes).toHaveLength(1);
    expect(db.vectors.size).toBe(0);
  });
});

describe('runEmbeddingSwitchJob — a progress row the cut-over marked switched', () => {
  it('never recounts over it: its state stays switched, with the filter in the update’s where', async () => {
    // The cut-over moved the org while this run was past its state check.
    db.chunks = chunks('d1', 2, INSTALL_ORG_ID);
    db.progress = [{ orgId: INSTALL_ORG_ID, state: 'switched', org: { status: 'ACTIVE' } }];

    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(db.vectors.size).toBe(2);
    expect(db.progress[0].state).toBe('switched');
    expect(mockPrisma.aiEmbeddingSwitchOrg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { switchId: 'sw1', orgId: INSTALL_ORG_ID, state: { not: 'switched' } },
      })
    );
  });

  it('still recounts a row that is not switched, to ready once nothing is left', async () => {
    db.chunks = chunks('d1', 2, INSTALL_ORG_ID);
    db.progress = [{ orgId: INSTALL_ORG_ID, state: 'embedding', org: { status: 'ACTIVE' } }];

    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(db.progress[0].state).toBe('ready');
  });
});

describe('runEmbeddingSwitchJob — readiness', () => {
  it('is not held by a suspended org, and is by an active one still embedding', async () => {
    db.progress = [
      { orgId: 'org_s', state: 'embedding', org: { status: 'SUSPENDED' } },
      { orgId: INSTALL_ORG_ID, state: 'ready', org: { status: 'ACTIVE' } },
    ];

    expect((await runEmbeddingSwitchJob({ embed: okEmbed })).becameReady).toBe(true);

    db.state = 'embedding';
    db.progress.push({ orgId: 'org_x', state: 'embedding', org: { status: 'ACTIVE' } });
    expect((await runEmbeddingSwitchJob({ embed: okEmbed })).becameReady).toBe(false);
  });

  it('keeps embedding new chunks once ready, without moving the state back', async () => {
    db.state = 'ready';
    db.chunks = chunks('late', 1, INSTALL_ORG_ID);

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.embedded).toBe(1);
    expect(result.becameReady).toBe(false);
    expect(db.state).toBe('ready');
  });
});

describe('runEmbeddingSwitchJob — who pays', () => {
  beforeEach(() => {
    db.orgs = ['org_a'];
    db.chunks = chunks('d1', 2, 'org_a');
  });

  it('writes the operator’s cost row with no org, naming the org in its metadata', async () => {
    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(costCalls).toHaveLength(1);
    expect(costCalls[0].orgId).toBeNull();
    expect(costCalls[0].source).toBe('system');
    expect(costCalls[0].params).toMatchObject({
      model: 'text-embedding-3-small',
      provider: 'openai-compatible',
      operation: 'embedding',
      inputTokens: 2_000_000,
      outputTokens: 0,
      isLocal: false,
      ownKey: false,
      metadata: {
        kind: 'embedding_switch',
        switchId: 'sw1',
        forOrgId: 'org_a',
        paidBy: 'operator',
      },
    });
    // The org's spend is on its progress row: 2M tokens at $0.02 a million.
    expect(mockPrisma.aiEmbeddingSwitchOrg.updateMany).toHaveBeenCalledWith({
      where: { switchId: 'sw1', orgId: 'org_a' },
      data: { costUsd: { increment: 0.04 }, inputTokens: { increment: 2_000_000 } },
    });
  });

  it('writes the cost row in the org when the who-pays function says the org pays', async () => {
    const payer = vi.fn(() => 'org' as const);

    await runEmbeddingSwitchJob({ embed: okEmbed, payer });

    expect(payer).toHaveBeenCalledWith({
      orgId: 'org_a',
      switchId: 'sw1',
      toModelId: 'text-embedding-3-small',
    });
    expect(costCalls[0].orgId).toBe('org_a');
    expect(costCalls[0].params.metadata).toMatchObject({ paidBy: 'org' });
  });

  it('records a local call as free on the progress row', async () => {
    const local = (texts: string[]) => okEmbed(texts).then((r) => ({ ...r, isLocal: true }));

    await runEmbeddingSwitchJob({ embed: local });

    expect(mockPrisma.aiEmbeddingSwitchOrg.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ costUsd: { increment: 0 } }) })
    );
  });
});

describe('runEmbeddingSwitchJob — a cut-over that stopped', () => {
  it('resumes it when no switch is re-embedding, and says the cut-over finished', async () => {
    db.state = 'switching';
    mockCutover.resumeStalledCutover.mockResolvedValue({
      switchId: 'sw1',
      groupsMoved: 2,
      done: true,
    });

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result).toEqual({
      switchId: 'sw1',
      embedded: 0,
      failed: 0,
      groupErrors: 0,
      becameReady: false,
      cutOver: true,
    });
    // Nothing else ran: no lease taken, no embed call, no after-switch read.
    expect(mockPrisma.aiEmbeddingSwitch.findFirst).toHaveBeenCalledTimes(1);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
    expect(embeddedTexts.size).toBe(0);
  });

  it('says the cut-over did not finish when the resumed one stopped again', async () => {
    db.state = 'switching';
    mockCutover.resumeStalledCutover.mockResolvedValue({
      switchId: 'sw1',
      groupsMoved: 1,
      done: false,
    });

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result).toMatchObject({ switchId: 'sw1', cutOver: false });
  });

  it('does not look for a stopped cut-over while a switch is re-embedding', async () => {
    db.chunks = chunks('d1', 1, INSTALL_ORG_ID);

    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(mockCutover.resumeStalledCutover).not.toHaveBeenCalled();
  });

  it('leaves out `cutOver` when there was none to resume', async () => {
    db.state = 'done';

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(mockCutover.resumeStalledCutover).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('cutOver');
  });
});

describe('runEmbeddingSwitchJob — after the switch', () => {
  const OLD = new Date(Date.now() - 60 * 60 * 1000);

  function failed(documentId: string, tries = 1, lastFailedAt = OLD) {
    db.failures.set(documentId, { reason: 'x', tries, orgId: INSTALL_ORG_ID, lastFailedAt });
  }

  beforeEach(() => {
    db.state = 'done';
  });

  it('embeds a failed document onto its chunks, not into the side table, and drops its record', async () => {
    db.chunks = chunks('bad', 2, INSTALL_ORG_ID);
    failed('bad');

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result).toEqual({
      switchId: 'sw1',
      embedded: 2,
      failed: 0,
      groupErrors: 0,
      becameReady: false,
    });
    expect([...embeddedTexts.keys()]).toEqual(['bad text 0', 'bad text 1']);
    expect(db.vectors.size).toBe(2);
    // The write is an UPDATE of the chunk; nothing goes to the side table.
    expect(db.executed.filter((t) => t.includes('UPDATE ai_knowledge_chunk'))).toHaveLength(1);
    expect(
      db.executed.some((t) => t.includes('INSERT INTO ai_knowledge_chunk_switch_vector'))
    ).toBe(false);
    expect(db.failures.has('bad')).toBe(false);
    expect(mockPrisma.aiEmbeddingSwitchFailure.deleteMany).toHaveBeenCalledWith({
      where: { switchId: 'sw1', documentId: 'bad' },
    });
  });

  it('holds the lease while the switch is done, never marks it ready, and releases its own lease', async () => {
    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    failed('bad');

    await runEmbeddingSwitchJob({ embed: okEmbed });

    const leaseTake = mockPrisma.aiEmbeddingSwitch.updateMany.mock.calls[0][0] as {
      where: { id: string; state: unknown };
    };
    expect(leaseTake.where).toMatchObject({ id: 'sw1', state: { in: ['done'] } });
    const readyMoves = mockPrisma.aiEmbeddingSwitch.updateMany.mock.calls.filter(
      ([arg]) => (arg as { data: { state?: string } }).data.state === 'ready'
    );
    expect(readyMoves).toHaveLength(0);
    expect(db.state).toBe('done');
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'sw1', leaseUntil: expect.any(Date) },
      data: { leaseUntil: null },
    });
  });

  it('keeps a failure record while the document still has a chunk with no vector', async () => {
    // One call's worth is embedded a run; the document's other chunks stay.
    db.chunks = chunks('big', 150, INSTALL_ORG_ID);
    failed('big');
    const sizes: number[] = [];

    const result = await runEmbeddingSwitchJob({
      embed: (texts) => {
        sizes.push(texts.length);
        return okEmbed(texts);
      },
    });

    expect(sizes).toEqual([CHUNKS_PER_CALL]);
    expect(result.embedded).toBe(100);
    expect(db.failures.has('big')).toBe(true);
    expect(mockPrisma.aiEmbeddingSwitchFailure.deleteMany).not.toHaveBeenCalled();
  });

  it('drops the record of a failed document that already has a vector on every chunk, embedding nothing', async () => {
    db.chunks = chunks('upload', 2, INSTALL_ORG_ID);
    for (const c of db.chunks) db.vectors.add(c.id);
    failed('upload');

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.embedded).toBe(0);
    expect(embeddedTexts.size).toBe(0);
    expect(db.failures.has('upload')).toBe(false);
  });

  it('waits out a failed document’s back-off', async () => {
    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    failed('bad', 3, new Date());

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.embedded).toBe(0);
    expect(embeddedTexts.size).toBe(0);
    expect(db.failures.has('bad')).toBe(true);
  });

  it('tries at most five failed documents a run', async () => {
    for (let i = 0; i < 7; i += 1) {
      db.chunks.push(...chunks(`doc${i}`, 1, INSTALL_ORG_ID));
      failed(`doc${i}`);
    }

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result.embedded).toBe(5);
    expect(db.failures.size).toBe(2);
  });

  describe('the sweep for documents written with the old model', () => {
    const insertText = (t: string) => t.includes('INSERT INTO ai_embedding_switch_failure');
    const inserts = () => mockPrisma.$executeRaw.mock.calls.filter(([s]) => insertText(sqlText(s)));

    it.each([
      ['a minute after the switch', 60 * 1000],
      ['just inside the hour', STRAY_SWEEP_MS - 5000],
    ])('records them as failures of the switch, %s', async (_label, age) => {
      db.switchedAt = new Date(Date.now() - age);

      await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(inserts()).toHaveLength(1);
      const [strings, ...values] = inserts()[0];
      const text = sqlText(strings);
      expect(text).toContain('ON CONFLICT ("switchId", "documentId") DO NOTHING');
      // The switch, the model and width the vectors must be of.
      expect(values).toEqual(
        expect.arrayContaining(['sw1', 'text-embedding-3-small', 3, expect.any(String)])
      );
    });

    it.each([
      ['just past the hour', STRAY_SWEEP_MS + 1000],
      ['a day after the switch', 24 * 60 * 60 * 1000],
    ])('does not look for them %s', async (_label, age) => {
      db.switchedAt = new Date(Date.now() - age);
      db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
      db.failures.set('bad', { reason: 'x', tries: 1, orgId: INSTALL_ORG_ID, lastFailedAt: OLD });

      await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(inserts()).toHaveLength(0);
    });

    it('does not look for them when the switch records no switchedAt', async () => {
      db.switchedAt = undefined;

      await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(inserts()).toHaveLength(0);
    });

    it('embeds a document the sweep recorded in the same run, with the new model', async () => {
      db.switchedAt = new Date(Date.now() - 60 * 1000);
      db.chunks = chunks('stray', 2, INSTALL_ORG_ID);
      const original = mockPrisma.$executeRaw.getMockImplementation();
      mockPrisma.$executeRaw.mockImplementation(async (strings: unknown, ...values: unknown[]) => {
        if (!insertText(sqlText(strings))) return original?.(strings, ...values);
        db.failures.set('stray', {
          reason: 'r',
          tries: 0,
          orgId: INSTALL_ORG_ID,
          lastFailedAt: OLD,
        });
        return 1;
      });

      const result = await runEmbeddingSwitchJob({ embed: okEmbed });

      // The sweep ran before the check for a failure left, so there was one.
      expect(result.skipped).toBeUndefined();
      expect(result.embedded).toBe(2);
      expect(db.vectors.size).toBe(2);
      expect(db.failures.has('stray')).toBe(false);
    });

    it('finds nothing to do when it records nothing and no failure is left', async () => {
      db.switchedAt = new Date(Date.now() - 60 * 1000);

      const result = await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(inserts()).toHaveLength(1);
      expect(result.skipped).toBe('no_switch');
      expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('the failure check ignores a suspended org', () => {
    it('asks only for a failure of no org or of an active org', async () => {
      db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
      db.failures.set('bad', { reason: 'x', tries: 1, orgId: INSTALL_ORG_ID, lastFailedAt: OLD });

      await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(mockPrisma.aiEmbeddingSwitchFailure.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { switchId: 'sw1', OR: [{ orgId: null }, { org: { status: 'ACTIVE' } }] },
        })
      );
    });

    it('is no_switch, and takes no lease, when only a suspended org has a failure', async () => {
      db.suspendedOrgs = new Set(['org_s']);
      db.chunks = chunks('held', 1, 'org_s');
      db.failures.set('held', { reason: 'x', tries: 1, orgId: 'org_s', lastFailedAt: OLD });

      const result = await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(result).toEqual({
        switchId: null,
        embedded: 0,
        failed: 0,
        groupErrors: 0,
        becameReady: false,
        skipped: 'no_switch',
      });
      expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
      expect(embeddedTexts.size).toBe(0);
      expect(db.failures.has('held')).toBe(true);
    });

    it('goes ahead when a suspended org’s failure sits beside an active org’s', async () => {
      db.suspendedOrgs = new Set(['org_s']);
      db.chunks = chunks('mine', 1, INSTALL_ORG_ID);
      db.failures.set('held', { reason: 'x', tries: 1, orgId: 'org_s', lastFailedAt: OLD });
      db.failures.set('mine', { reason: 'x', tries: 1, orgId: INSTALL_ORG_ID, lastFailedAt: OLD });

      const result = await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(result.skipped).toBeUndefined();
      expect(result.embedded).toBe(1);
      expect(db.failures.has('held')).toBe(true);
    });

    it('goes ahead for a failure of no org', async () => {
      db.orgs = [];
      db.chunks = chunks('orphan', 1, null);
      db.failures.set('orphan', { reason: 'x', tries: 1, orgId: null, lastFailedAt: OLD });

      const result = await runEmbeddingSwitchJob({ embed: okEmbed });

      expect(result.embedded).toBe(1);
    });
  });

  it.each([
    ['no failed document is left', [] as string[], 'done'],
    ['the latest switch was cancelled', ['bad'], 'cancelled'],
  ])('does nothing when %s', async (_, failures, state) => {
    db.state = state;
    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    for (const id of failures) failed(id);
    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result).toEqual({
      switchId: null,
      embedded: 0,
      failed: 0,
      groupErrors: 0,
      becameReady: false,
      skipped: 'no_switch',
    });
    expect(embeddedTexts.size).toBe(0);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
  });

  it('embeds nothing while a cut-over holds the switch, and says it is held, not that there is none (t-1281)', async () => {
    db.state = 'switching';
    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    failed('bad');

    const result = await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(result).toEqual({
      switchId: 'sw1',
      embedded: 0,
      failed: 0,
      groupErrors: 0,
      becameReady: false,
      skipped: 'leased',
    });
    expect(embeddedTexts.size).toBe(0);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
  });

  it('stores nothing when the switch is no longer done at the write', async () => {
    db.chunks = chunks('bad', 2, INSTALL_ORG_ID);
    failed('bad');
    const leavesDone = (texts: string[]) => {
      db.state = 'switching';
      return okEmbed(texts);
    };

    const result = await runEmbeddingSwitchJob({ embed: leavesDone });

    expect(result.embedded).toBe(0);
    expect(db.vectors.size).toBe(0);
    expect(db.executed.some((t) => t.includes('UPDATE ai_knowledge_chunk'))).toBe(false);
    expect(db.failures.has('bad')).toBe(true);
  });

  it('counts a group error, and fails no document, for a fault of the provider', async () => {
    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    failed('bad', 2);
    const down = () =>
      Promise.reject(new ProviderError('unreachable', { code: 'network', retriable: true }));

    const result = await runEmbeddingSwitchJob({ embed: down });

    expect(result).toMatchObject({ embedded: 0, failed: 0, groupErrors: 1, becameReady: false });
    expect(mockPrisma.aiEmbeddingSwitchFailure.upsert).not.toHaveBeenCalled();
    // Its record is untouched: no new try is counted, nothing is deleted.
    expect(db.failures.get('bad')?.tries).toBe(2);
    expect(db.vectors.size).toBe(0);
  });

  it('counts no try when the provider does not answer, and leaves the switch and the idle gate as they were (t-1285)', async () => {
    db.chunks = chunks('bad', 1, INSTALL_ORG_ID);
    failed('bad', 2);
    const refused = new ProviderError('Connection error.', {
      code: 'provider_error',
      retriable: false,
      cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    });

    const result = await runEmbeddingSwitchJob({ embed: () => Promise.reject(refused) });

    expect(result).toMatchObject({ failed: 0, groupErrors: 1 });
    expect(result.waitingForProvider).toBeUndefined();
    expect(db.failures.get('bad')?.tries).toBe(2);
    expect(db.unreachableSince).toBeNull();
  });

  it('counts a try for a dropped connection though the host is then down, and stops there (t-1285)', async () => {
    db.chunks = [...chunks('bad', 1, INSTALL_ORG_ID), ...chunks('other', 1, INSTALL_ORG_ID)];
    failed('bad', 2);
    failed('other', 1);
    const dropped = new ProviderError('Connection error.', {
      code: 'provider_error',
      retriable: false,
      cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    });
    const embed = vi.fn(() => Promise.reject(dropped));
    const result = await runEmbeddingSwitchJob({ embed });
    expect(result).toMatchObject({ failed: 1, groupErrors: 1 });
    expect(db.failures.get('bad')?.tries).toBe(3);
    // The document and the short text; not the next document, which waits a run.
    expect(embed).toHaveBeenCalledTimes(2);
    expect(db.failures.get('other')?.tries).toBe(1);
  });

  it('records a document’s own fault with its reason, counts a try, and goes on to the next document', async () => {
    db.chunks = [...chunks('a-bad', 1, INSTALL_ORG_ID), ...chunks('b-good', 1, INSTALL_ORG_ID)];
    failed('a-bad', 1);
    failed('b-good', 1);
    const embed = (texts: string[]) =>
      texts[0].startsWith('a-bad')
        ? Promise.reject(new Error('the provider refused this text'))
        : okEmbed(texts);

    const result = await runEmbeddingSwitchJob({ embed });

    expect(result).toMatchObject({ embedded: 1, failed: 1, groupErrors: 0 });
    expect(db.failures.get('a-bad')).toMatchObject({
      reason: 'the provider refused this text',
      tries: 2,
    });
    expect(db.failures.has('b-good')).toBe(false);
    expect(db.vectors.has('b-good-c0')).toBe(true);
  });

  it('charges the operator, naming the org on the cost row, for an org’s failed document', async () => {
    db.orgs = ['org_a'];
    db.chunks = chunks('bad', 2, 'org_a');
    db.failures.set('bad', { reason: 'x', tries: 1, orgId: 'org_a', lastFailedAt: OLD });

    await runEmbeddingSwitchJob({ embed: okEmbed });

    expect(costCalls).toHaveLength(1);
    expect(costCalls[0].orgId).toBeNull();
    expect(costCalls[0].params.metadata).toMatchObject({
      kind: 'embedding_switch',
      switchId: 'sw1',
      forOrgId: 'org_a',
      paidBy: 'operator',
    });
    expect(db.vectors.size).toBe(2);
  });
});
