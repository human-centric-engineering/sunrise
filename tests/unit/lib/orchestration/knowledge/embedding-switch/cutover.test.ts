/**
 * Unit Tests: the embedding switch's cut-over (§132 t-1253)
 *
 * Prisma is a small in-memory fake: one switch row (state, lease), the orgs
 * and progress rows the groups are read from, and a log of the raw statements
 * each group's transaction runs, with the tenant scope each ran in. The embed
 * module is mocked so it can be shown never to be called. `smoke:embedding-switch`
 * runs the cut-over against a real database.
 *
 * Pins: the refusals (404, 409 x2, 422) and that nothing changes on them; the
 * ready -> switching take is conditional on `ready`; a live lease refuses and
 * a lapsed one is resumed; groups run non-install orgs oldest first, then the
 * install group, each org as itself and the install group under the system
 * scope; a group already `switched` runs no statement (never twice); a group
 * that finds the lease lost moves nothing and stops the cut-over; `afterGroup`
 * runs after each group and a throw from it releases the lease and leaves the
 * switch not done; the finish sets the install's model, `done` and `switchedAt`.
 * And, with the real idle gate: a cut-over that moved or stopped wakes a paused
 * maintenance job, a refused one does not (t-1281).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'single' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

interface FakeSwitch {
  id: string;
  state: string;
  toModelId: string;
  toDimensions: number;
  toProviderModelId: string;
  leaseUntil: Date | null;
}

interface Statement {
  kind: 'copy' | 'clear' | 'failures' | 'delete' | 'stray' | 'other';
  orgId: string | null | undefined;
  source: string | undefined;
  /** The group filter's SQL, for the statements that carry one. */
  filter: string;
  filterValues: unknown[];
}

const db = vi.hoisted(() => ({
  sw: null as null | {
    id: string;
    state: string;
    toModelId: string;
    toDimensions: number;
    toProviderModelId: string;
    leaseUntil: Date | null;
  },
  /** Orgs holding chunks, as `groupBy` answers them. */
  chunkOrgs: [] as string[],
  /** Orgs the progress rows name, and their state. */
  progress: [] as Array<{ id: string; orgId: string | null; state: string }>,
  /** Org rows in the order they were made; `findMany` sorts them as asked. */
  orgs: [] as Array<{ id: string; createdAt: Date }>,
  unfinishedDocuments: 0,
  failedDocuments: 0,
  /** How many chunks the finish clears as written with another model. */
  strays: 0,
  statements: [] as Array<{
    kind: string;
    orgId: string | null | undefined;
    source: string | undefined;
    filter: string;
    filterValues: unknown[];
  }>,
  /** Runs when a transaction reads the switch row, before it answers. */
  onHeldRead: null as null | (() => void),
  /** Makes the ready -> switching take find nothing to update. */
  takeFindsNothing: false,
  heldReads: 0,
}));

function sqlText(strings: unknown): string {
  return Array.isArray(strings) ? (strings as string[]).join('?') : String(strings);
}

const mockPrisma = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  aiEmbeddingSwitch: {
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  aiEmbeddingSwitchOrg: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
  },
  aiEmbeddingSwitchFailure: { count: vi.fn() },
  aiKnowledgeDocument: { count: vi.fn() },
  aiKnowledgeChunk: { groupBy: vi.fn() },
  aiOrchestrationSettings: { updateMany: vi.fn() },
  aiProviderModel: { findUnique: vi.fn() },
  aiProviderConfig: { findFirst: vi.fn() },
  org: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const mockSettings = vi.hoisted(() => ({
  getOrchestrationSettings: vi.fn(),
  invalidateOrchestrationSettingsCache: vi.fn(),
}));
vi.mock('@/lib/orchestration/settings', () => mockSettings);

const mockRead = vi.hoisted(() => ({ readEmbeddingSwitchRun: vi.fn() }));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/read', () => mockRead);

const mockEmbed = vi.hoisted(() => ({
  embedWithSwitchModel: vi.fn(),
  callSwitchModel: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/embed', () => mockEmbed);

import {
  CUTOVER_LEASE_MS,
  NOT_REEMBEDDED_REASON,
  countUnfinishedDocuments,
  cutOverEmbeddingSwitch,
  resumeStalledCutover,
} from '@/lib/orchestration/knowledge/embedding-switch/cutover';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import {
  __resetIdleGateForTests,
  armIdleGate,
  shouldSkipIdleTick,
} from '@/lib/orchestration/maintenance/idle-gate';
import { getTenantContext } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const RUN_VIEW = { id: 'sw1', state: 'done' };

function makeSwitch(overrides: Partial<FakeSwitch> = {}): FakeSwitch {
  return {
    id: 'sw1',
    state: 'ready',
    toModelId: 'nomic-embed-text',
    toDimensions: 768,
    toProviderModelId: 'pm_nomic',
    leaseUntil: null,
    ...overrides,
  };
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

function kindOf(text: string): Statement['kind'] {
  if (text.includes('INSERT INTO ai_embedding_switch_failure')) return 'failures';
  if (text.includes('DELETE FROM ai_knowledge_chunk_switch_vector')) return 'delete';
  if (text.includes('SET embedding = v.embedding')) return 'copy';
  if (text.includes('SET embedding = NULL')) {
    return text.includes('NOT EXISTS') ? 'clear' : 'stray';
  }
  return 'other';
}

function statementsFor(orgId: string | null): Statement[] {
  return db.statements.filter((s) => s.orgId === orgId) as Statement[];
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetIdleGateForTests();
  mockEnv.TENANCY_MODE = 'single';
  db.sw = makeSwitch();
  db.chunkOrgs = [];
  db.progress = [];
  db.orgs = [];
  db.unfinishedDocuments = 0;
  db.failedDocuments = 0;
  db.strays = 0;
  db.statements = [];
  db.onHeldRead = null;
  db.takeFindsNothing = false;
  db.heldReads = 0;

  mockSettings.getOrchestrationSettings.mockResolvedValue({});
  mockRead.readEmbeddingSwitchRun.mockResolvedValue(RUN_VIEW);

  mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) =>
    cb(mockPrisma)
  );

  mockPrisma.aiEmbeddingSwitch.findFirst.mockImplementation(
    async ({ where }: { where?: { state?: string; OR?: unknown } }) => {
      const sw = db.sw;
      if (!sw) return null;
      if (where?.state === 'switching') {
        const lapsed = sw.leaseUntil === null || sw.leaseUntil.getTime() < Date.now();
        return sw.state === 'switching' && lapsed ? { ...sw } : null;
      }
      return { ...sw };
    }
  );
  mockPrisma.aiEmbeddingSwitch.updateMany.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: { state: string; OR?: unknown; leaseUntil?: Date };
      data: { state?: string; leaseUntil: Date | null };
    }) => {
      const sw = db.sw;
      if (!sw || sw.state !== where.state) return { count: 0 };
      if (data.state === 'switching') {
        // The take: ready -> switching.
        if (db.takeFindsNothing) return { count: 0 };
        sw.state = 'switching';
        sw.leaseUntil = data.leaseUntil;
        return { count: 1 };
      }
      if (where.OR) {
        // Taking a lapsed lease.
        const lapsed = sw.leaseUntil === null || sw.leaseUntil.getTime() < Date.now();
        if (!lapsed) return { count: 0 };
        sw.leaseUntil = data.leaseUntil;
        return { count: 1 };
      }
      // A renewal or a release: only while the lease is still the caller's.
      if (where.leaseUntil && sw.leaseUntil?.getTime() === where.leaseUntil.getTime()) {
        sw.leaseUntil = data.leaseUntil;
        return { count: 1 };
      }
      return { count: 0 };
    }
  );
  mockPrisma.aiEmbeddingSwitch.update.mockImplementation(
    async ({ data }: { data: Partial<FakeSwitch> }) => {
      Object.assign(db.sw as FakeSwitch, data);
      return db.sw;
    }
  );

  mockPrisma.aiKnowledgeChunk.groupBy.mockImplementation(async () =>
    db.chunkOrgs.map((orgId) => ({ orgId }))
  );
  mockPrisma.aiEmbeddingSwitchOrg.findMany.mockImplementation(async () =>
    db.progress.filter((p) => p.orgId !== null).map((p) => ({ orgId: p.orgId }))
  );
  mockPrisma.org.findMany.mockImplementation(
    async ({
      where,
      orderBy,
    }: {
      where: { id: { in: string[] } };
      orderBy: { createdAt: 'asc' | 'desc' };
    }) => {
      const rows = db.orgs.filter((o) => where.id.in.includes(o.id));
      if (orderBy.createdAt === 'asc') rows.sort((a, b) => +a.createdAt - +b.createdAt);
      return rows.map((o) => ({ id: o.id }));
    }
  );

  mockPrisma.aiEmbeddingSwitchOrg.findFirst.mockImplementation(
    async ({ where }: { where: { orgId: string; state?: string } }) => {
      const found = db.progress.find(
        (p) => p.orgId === where.orgId && (where.state === undefined || p.state === where.state)
      );
      return found ? { id: found.id } : null;
    }
  );
  mockPrisma.aiEmbeddingSwitchOrg.updateMany.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: { orgId?: string; OR?: Array<{ orgId: string | null }> };
      data: { state: string };
    }) => {
      const hits = db.progress.filter((p) =>
        where.OR ? where.OR.some((c) => c.orgId === p.orgId) : p.orgId === where.orgId
      );
      for (const p of hits) p.state = data.state;
      return { count: hits.length };
    }
  );
  mockPrisma.aiEmbeddingSwitchOrg.create.mockImplementation(
    async ({ data }: { data: { orgId: string; state: string } }) => {
      db.progress.push({ id: `p_${db.progress.length}`, orgId: data.orgId, state: data.state });
      return { id: 'new' };
    }
  );

  mockPrisma.$queryRaw.mockImplementation(async () => {
    db.heldReads += 1;
    db.onHeldRead?.();
    const sw = db.sw as FakeSwitch;
    return [{ state: sw.state, leaseUntil: sw.leaseUntil }];
  });
  mockPrisma.$executeRaw.mockImplementation(async (strings: unknown, ...values: unknown[]) => {
    const text = sqlText(strings);
    const ctx = getTenantContext();
    const flat = flatValues(values);
    const filterFragment = values.find(
      (v) =>
        v &&
        typeof v === 'object' &&
        'sql' in v &&
        String((v as { sql: string }).sql).includes('orgId')
    ) as { sql: string; values: unknown[] } | undefined;
    const kind = kindOf(text);
    db.statements.push({
      kind,
      orgId: ctx?.orgId,
      source: ctx?.source,
      filter: filterFragment?.sql ?? '',
      filterValues: flat,
    });
    return kind === 'stray' ? db.strays : 1;
  });

  mockPrisma.aiKnowledgeDocument.count.mockImplementation(async () => db.unfinishedDocuments);
  mockPrisma.aiEmbeddingSwitchFailure.count.mockImplementation(async () => db.failedDocuments);
  mockPrisma.aiOrchestrationSettings.updateMany.mockResolvedValue({ count: 1 });
  // The new model can still embed: an active embedding row at the switch's
  // width, on an active provider with a base URL.
  mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
    isActive: true,
    capabilities: ['embedding'],
    dimensions: 768,
    providerSlug: 'ollama-local',
  });
  mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({
    baseUrl: 'http://localhost:11434',
    providerType: 'openai-compatible',
  });
});

const takes = () =>
  mockPrisma.aiEmbeddingSwitch.updateMany.mock.calls.filter(
    ([arg]) => (arg as { data: { state?: string } }).data.state === 'switching'
  );

const releases = () =>
  mockPrisma.aiEmbeddingSwitch.updateMany.mock.calls.filter(
    ([arg]) => (arg as { data: { leaseUntil: unknown } }).data.leaseUntil === null
  );

async function refusal(promise: Promise<unknown>): Promise<EmbeddingSwitchError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(EmbeddingSwitchError);
  return err as EmbeddingSwitchError;
}

describe('cutOverEmbeddingSwitch — what it refuses, and changes nothing', () => {
  it('answers 404 SWITCH_NOT_FOUND when no switch was ever started', async () => {
    db.sw = null;

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

    expect(err.code).toBe('SWITCH_NOT_FOUND');
    expect(err.status).toBe(404);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('answers 404 SWITCH_NOT_FOUND when the latest switch was cancelled', async () => {
    db.sw = makeSwitch({ state: 'cancelled' });

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

    expect(err.code).toBe('SWITCH_NOT_FOUND');
    expect(err.status).toBe(404);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
  });

  it.each(['embedding', 'done'])(
    'answers 409 SWITCH_NOT_READY for a switch that is %s, naming the state',
    async (state) => {
      db.sw = makeSwitch({ state });

      const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

      expect(err.code).toBe('SWITCH_NOT_READY');
      expect(err.status).toBe(409);
      expect(err.details).toEqual({ switchId: 'sw1', state });
      expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    }
  );

  it('says a done switch is done, and a re-embedding one is not ready', async () => {
    db.sw = makeSwitch({ state: 'done' });
    const done = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: false }));
    db.sw = makeSwitch({ state: 'embedding' });
    const embedding = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: false }));

    expect(done.message).toContain('already uses the new model');
    expect(embedding.message).toContain('still being re-embedded');
  });

  it('answers 422 DOCUMENTS_UNFINISHED with both counts, and moves and takes nothing', async () => {
    db.unfinishedDocuments = 4;
    db.failedDocuments = 1;

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: false }));

    expect(err.code).toBe('DOCUMENTS_UNFINISHED');
    expect(err.status).toBe(422);
    expect(err.details).toEqual({
      switchId: 'sw1',
      unfinishedDocuments: 4,
      failedDocuments: 1,
    });
    expect(takes()).toHaveLength(0);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(db.statements).toHaveLength(0);
    expect(db.sw?.state).toBe('ready');
  });

  it('answers 409 SWITCH_NOT_READY when the switch moved on between the read and the take', async () => {
    db.takeFindsNothing = true;

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

    expect(err.code).toBe('SWITCH_NOT_READY');
    expect(err.status).toBe(409);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('cutOverEmbeddingSwitch — taking the switch', () => {
  it('takes a ready switch to switching, with `ready` in the update’s where, and a lease', async () => {
    db.unfinishedDocuments = 2;
    const before = Date.now();

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    const [take] = takes();
    expect(take[0]).toEqual({
      where: { id: 'sw1', state: 'ready' },
      data: { state: 'switching', leaseUntil: expect.any(Date) },
    });
    const taken = (take[0] as { data: { leaseUntil: Date } }).data.leaseUntil.getTime();
    expect(taken).toBeGreaterThanOrEqual(before + CUTOVER_LEASE_MS);
    expect(taken).toBeLessThanOrEqual(Date.now() + CUTOVER_LEASE_MS);
  });

  it('goes ahead with nothing unfinished and acceptUnfinished false', async () => {
    db.unfinishedDocuments = 0;

    await cutOverEmbeddingSwitch({ acceptUnfinished: false });

    expect(takes()).toHaveLength(1);
    expect(db.sw?.state).toBe('done');
  });

  it('answers the Run read after the cut-over', async () => {
    const run = await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(mockRead.readEmbeddingSwitchRun).toHaveBeenCalledWith('sw1');
    expect(run).toBe(RUN_VIEW);
  });

  it('throws when the switch cannot be read after its cut-over', async () => {
    mockRead.readEmbeddingSwitchRun.mockResolvedValue(null);

    await expect(cutOverEmbeddingSwitch({ acceptUnfinished: true })).rejects.toThrow(
      'was not found after its cut-over'
    );
  });

  it('answers 409 CUTOVER_IN_PROGRESS for a switching run whose lease is live, and moves nothing', async () => {
    db.sw = makeSwitch({ state: 'switching', leaseUntil: new Date(Date.now() + 60_000) });
    const lease = db.sw.leaseUntil;

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

    expect(err.code).toBe('CUTOVER_IN_PROGRESS');
    expect(err.status).toBe(409);
    expect(err.details).toEqual({ switchId: 'sw1' });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(db.sw.leaseUntil).toBe(lease);
  });

  it.each([
    ['a lapsed lease', () => new Date(Date.now() - 60_000)],
    ['no lease', () => null],
  ])(
    'resumes a switching run with %s, without asking about unfinished documents',
    async (_, lease) => {
      db.sw = makeSwitch({ state: 'switching', leaseUntil: lease() });
      db.unfinishedDocuments = 9;

      await cutOverEmbeddingSwitch({ acceptUnfinished: false });

      expect(mockPrisma.aiKnowledgeDocument.count).not.toHaveBeenCalled();
      expect(db.sw.state).toBe('done');
      // It is the install group's move, then the finish.
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
    }
  );
});

describe('cutOverEmbeddingSwitch — the groups', () => {
  beforeEach(() => {
    // Inserted newest first, so only the `orderBy` puts the oldest first.
    db.orgs = [
      { id: 'org_new', createdAt: new Date('2026-03-01') },
      { id: 'org_old', createdAt: new Date('2026-01-01') },
      { id: 'org_mid', createdAt: new Date('2026-02-01') },
    ];
    db.chunkOrgs = ['org_new', 'org_old', INSTALL_ORG_ID];
    db.progress = [{ id: 'p_mid', orgId: 'org_mid', state: 'ready' }];
  });

  it('moves the non-install orgs oldest first, then the install group, with afterGroup after each', async () => {
    const seen: Array<{ orgId: string; withNoOrg: boolean; moved: boolean }> = [];

    await cutOverEmbeddingSwitch(
      { acceptUnfinished: true },
      {
        afterGroup: async (group, moved) => {
          // The group's move has committed by now: its progress row is marked.
          expect(db.progress.some((p) => p.orgId === group.orgId && p.state === 'switched')).toBe(
            true
          );
          seen.push({ ...group, moved });
        },
      }
    );

    expect(mockPrisma.org.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: 'asc' } })
    );
    expect(seen).toEqual([
      { orgId: 'org_old', withNoOrg: false, moved: true },
      { orgId: 'org_mid', withNoOrg: false, moved: true },
      { orgId: 'org_new', withNoOrg: false, moved: true },
      { orgId: INSTALL_ORG_ID, withNoOrg: true, moved: true },
    ]);
  });

  it('lists an org that has only a progress row, and never lists the install org as a plain org', async () => {
    db.chunkOrgs = [INSTALL_ORG_ID];
    const groups: string[] = [];

    await cutOverEmbeddingSwitch(
      { acceptUnfinished: true },
      { afterGroup: async (g) => void groups.push(g.orgId) }
    );

    expect(groups).toEqual(['org_mid', INSTALL_ORG_ID]);
    const asked = mockPrisma.org.findMany.mock.calls[0][0] as { where: { id: { in: string[] } } };
    expect(asked.where.id.in).toEqual(['org_mid']);
  });

  it('moves each non-install org as itself and the install group under the system scope', async () => {
    const scopes: Array<{ orgId: unknown; source: unknown }> = [];
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => {
      const ctx = getTenantContext();
      scopes.push({ orgId: ctx?.orgId, source: ctx?.source });
      return cb(mockPrisma);
    });

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    // Three orgs, the install group, then the finish.
    expect(scopes).toEqual([
      { orgId: 'org_old', source: 'job' },
      { orgId: 'org_mid', source: 'job' },
      { orgId: 'org_new', source: 'job' },
      { orgId: null, source: 'system' },
      { orgId: null, source: 'system' },
    ]);
  });

  it('runs each group’s five steps in order, filtered to the group (the install group with the no-org documents)', async () => {
    db.chunkOrgs = [];
    db.progress = [];
    db.orgs = [];

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    const install = statementsFor(null).filter((s) => s.kind !== 'stray');
    expect(install.map((s) => s.kind)).toEqual(['copy', 'clear', 'failures', 'delete']);
    for (const s of install) {
      expect(s.source).toBe('system');
      expect(s.filter).toContain('IS NULL');
      expect(s.filterValues).toContain(INSTALL_ORG_ID);
    }
    expect(mockPrisma.aiEmbeddingSwitchOrg.updateMany).toHaveBeenCalledWith({
      where: { switchId: 'sw1', OR: [{ orgId: INSTALL_ORG_ID }, { orgId: null }] },
      data: { state: 'switched' },
    });
    expect(mockPrisma.aiEmbeddingSwitchOrg.create).toHaveBeenCalledWith({
      data: { switchId: 'sw1', orgId: INSTALL_ORG_ID, state: 'switched' },
    });
  });

  it('filters an org’s statements to that org alone, and marks the progress row it has, making none for it', async () => {
    db.chunkOrgs = ['org_old'];
    db.orgs = [{ id: 'org_old', createdAt: new Date('2026-01-01') }];
    db.progress = [{ id: 'p_old', orgId: 'org_old', state: 'embedding' }];

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    const own = statementsFor('org_old');
    expect(own.map((s) => s.kind)).toEqual(['copy', 'clear', 'failures', 'delete']);
    for (const s of own) {
      expect(s.filter).not.toContain('IS NULL');
      expect(s.filterValues).toContain('org_old');
    }
    expect(mockPrisma.aiEmbeddingSwitchOrg.updateMany).toHaveBeenCalledWith({
      where: { switchId: 'sw1', orgId: 'org_old' },
      data: { state: 'switched' },
    });
    expect(db.progress.find((p) => p.id === 'p_old')?.state).toBe('switched');
    // It had a row, so none is made for it; the install group had none, so one is.
    const created = mockPrisma.aiEmbeddingSwitchOrg.create.mock.calls.map(
      ([arg]) => (arg as { data: { orgId: string } }).data.orgId
    );
    expect(created).toEqual([INSTALL_ORG_ID]);
  });

  it('records the documents left with no vector under the not-re-embedded reason', async () => {
    db.chunkOrgs = [];
    db.progress = [];

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    const failures = db.statements.find((s) => s.kind === 'failures');
    expect(failures?.filterValues).toContain(NOT_REEMBEDDED_REASON);
    expect(failures?.filterValues).toContain('sw1');
  });

  it('skips a group whose progress row is already switched: no statement runs for it (never twice)', async () => {
    db.progress = [
      { id: 'p_old', orgId: 'org_old', state: 'switched' },
      { id: 'p_mid', orgId: 'org_mid', state: 'ready' },
    ];
    const seen: Array<{ orgId: string; moved: boolean }> = [];

    const outcome = await resumeAfter(db, (g, moved) => seen.push({ orgId: g.orgId, moved }));

    expect(statementsFor('org_old')).toHaveLength(0);
    expect(statementsFor('org_mid').length).toBeGreaterThan(0);
    expect(mockPrisma.aiEmbeddingSwitchOrg.findFirst).toHaveBeenCalledWith({
      where: { switchId: 'sw1', orgId: 'org_old', state: 'switched' },
      select: { id: true },
    });
    expect(seen.find((s) => s.orgId === 'org_old')).toEqual({ orgId: 'org_old', moved: false });
    expect(seen.find((s) => s.orgId === 'org_mid')?.moved).toBe(true);
    // Not counted as moved by this call, and the cut-over still finishes.
    expect(outcome).toEqual({ switchId: 'sw1', groupsMoved: 3, done: true });
    expect(db.progress.find((p) => p.id === 'p_old')?.state).toBe('switched');
  });

  it('runs a second cut-over after a stopped one without touching the groups already moved', async () => {
    const stops = new Error('the request was killed');
    let groupsDone = 0;
    await expect(
      cutOverEmbeddingSwitch(
        { acceptUnfinished: true },
        {
          afterGroup: async () => {
            groupsDone += 1;
            if (groupsDone === 2) throw stops;
          },
        }
      )
    ).rejects.toThrow(stops);
    // org_old moved, org_mid moved (the throw came after it), the rest not.
    const movedFirst = db.statements.filter((s) => s.kind === 'copy').map((s) => s.orgId);
    expect(movedFirst).toEqual(['org_old', 'org_mid']);
    expect(db.sw?.state).toBe('switching');
    expect(db.sw?.leaseUntil).toBeNull();
    db.statements = [];

    const outcome = await resumeStalledCutover();

    expect(outcome).toEqual({ switchId: 'sw1', groupsMoved: 2, done: true });
    const movedSecond = db.statements.filter((s) => s.kind === 'copy').map((s) => s.orgId);
    expect(movedSecond).toEqual(['org_new', null]);
  });
});

/** Mark some groups switched, then resume a stalled cut-over that reports each group. */
async function resumeAfter(
  state: typeof db,
  onGroup: (group: { orgId: string }, moved: boolean) => void
) {
  state.sw = makeSwitch({ state: 'switching', leaseUntil: null });
  const outcome = await resumeStalledCutover({
    afterGroup: async (group, moved) => onGroup(group, moved),
  });
  return outcome;
}

describe('cutOverEmbeddingSwitch — a lost lease', () => {
  beforeEach(() => {
    db.orgs = [
      { id: 'org_a', createdAt: new Date('2026-01-01') },
      { id: 'org_b', createdAt: new Date('2026-02-01') },
    ];
    db.chunkOrgs = ['org_a', 'org_b'];
    db.sw = makeSwitch({ state: 'switching', leaseUntil: null });
  });

  it.each([
    [
      'another runner took the lease',
      () => {
        (db.sw as FakeSwitch).leaseUntil = new Date(Date.now() + 99 * 60_000);
      },
    ],
    [
      'the switch is no longer switching',
      () => {
        (db.sw as FakeSwitch).state = 'cancelled';
      },
    ],
  ])('moves nothing more when, inside a group’s transaction, %s', async (_, steal) => {
    db.onHeldRead = () => {
      steal();
      db.onHeldRead = null;
    };
    const afterGroup = vi.fn();

    const outcome = await resumeStalledCutover({ afterGroup });

    expect(outcome).toEqual({ switchId: 'sw1', groupsMoved: 0, done: false });
    // No statement of the group ran, no group after it, no finish.
    expect(db.statements).toHaveLength(0);
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(afterGroup).not.toHaveBeenCalled();
    expect(db.progress).toHaveLength(0);
    expect(mockPrisma.aiOrchestrationSettings.updateMany).not.toHaveBeenCalled();
    expect(mockSettings.invalidateOrchestrationSettingsCache).not.toHaveBeenCalled();
    expect(db.sw?.state).not.toBe('done');
    // The lease is not ours any more, so it is not released.
    expect(releases()).toHaveLength(0);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('stops at the next renewal, saying so, when the lease was taken between groups', async () => {
    const afterGroup = vi.fn(async () => {
      (db.sw as FakeSwitch).leaseUntil = new Date(Date.now() + 99 * 60_000);
    });

    const outcome = await resumeStalledCutover({ afterGroup });

    expect(outcome).toEqual({ switchId: 'sw1', groupsMoved: 1, done: false });
    expect(afterGroup).toHaveBeenCalledTimes(1);
    expect(statementsFor('org_b')).toHaveLength(0);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('lost its lease'),
      expect.objectContaining({ switchId: 'sw1' })
    );
    expect(releases()).toHaveLength(0);
    expect(db.sw?.state).toBe('switching');
  });

  it('does not finish when the lease is lost between the last group and the finish', async () => {
    db.chunkOrgs = ['org_a'];
    let finishRead = 0;
    db.onHeldRead = () => {
      // The first read is the org's move; the second the install group's; the third the finish.
      finishRead += 1;
      if (finishRead === 3) (db.sw as FakeSwitch).leaseUntil = new Date(Date.now() + 99 * 60_000);
    };

    const outcome = await resumeStalledCutover();

    expect(outcome).toEqual({ switchId: 'sw1', groupsMoved: 2, done: false });
    expect(db.sw?.state).toBe('switching');
    expect(mockPrisma.aiOrchestrationSettings.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.aiEmbeddingSwitch.update).not.toHaveBeenCalled();
    expect(mockSettings.invalidateOrchestrationSettingsCache).not.toHaveBeenCalled();
    expect(releases()).toHaveLength(0);
  });
});

describe('cutOverEmbeddingSwitch — a lost lease answers 409, not a Run', () => {
  beforeEach(() => {
    db.orgs = [
      { id: 'org_a', createdAt: new Date('2026-01-01') },
      { id: 'org_b', createdAt: new Date('2026-02-01') },
    ];
    db.chunkOrgs = ['org_a', 'org_b'];
  });

  it('throws CUTOVER_IN_PROGRESS with the switch id, and reads no Run, when another runner took the lease inside a group', async () => {
    db.onHeldRead = () => {
      (db.sw as FakeSwitch).leaseUntil = new Date(Date.now() + 99 * 60_000);
      db.onHeldRead = null;
    };

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

    expect(err.code).toBe('CUTOVER_IN_PROGRESS');
    expect(err.status).toBe(409);
    expect(err.details).toEqual({ switchId: 'sw1' });
    expect(mockRead.readEmbeddingSwitchRun).not.toHaveBeenCalled();
    expect(db.sw?.state).toBe('switching');
    expect(releases()).toHaveLength(0);
  });

  it('throws CUTOVER_IN_PROGRESS when the lease is lost between the last group and the finish', async () => {
    db.chunkOrgs = ['org_a'];
    let reads = 0;
    db.onHeldRead = () => {
      reads += 1;
      if (reads === 3) (db.sw as FakeSwitch).leaseUntil = new Date(Date.now() + 99 * 60_000);
    };

    const err = await refusal(cutOverEmbeddingSwitch({ acceptUnfinished: true }));

    expect(err.code).toBe('CUTOVER_IN_PROGRESS');
    expect(mockRead.readEmbeddingSwitchRun).not.toHaveBeenCalled();
    expect(db.sw?.state).toBe('switching');
  });

  it('answers the Run when the move finishes, as before', async () => {
    const run = await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(run).toBe(RUN_VIEW);
    expect(db.sw?.state).toBe('done');
  });
});

describe('cutOverEmbeddingSwitch — a throw from afterGroup', () => {
  it('releases the lease it holds and leaves the switch switching, not done, with no later group moved', async () => {
    db.orgs = [
      { id: 'org_a', createdAt: new Date('2026-01-01') },
      { id: 'org_b', createdAt: new Date('2026-02-01') },
    ];
    db.chunkOrgs = ['org_a', 'org_b'];
    const boom = new Error('smoke stops the cut-over here');

    await expect(
      cutOverEmbeddingSwitch(
        { acceptUnfinished: true },
        {
          afterGroup: async () => {
            throw boom;
          },
        }
      )
    ).rejects.toBe(boom);

    // The release is an update on the switch, only while it is ours.
    expect(releases()).toHaveLength(1);
    expect(releases()[0][0]).toEqual({
      where: { id: 'sw1', state: 'switching', leaseUntil: expect.any(Date) },
      data: { leaseUntil: null },
    });
    // The fake releases only a lease that matches, so null means it was ours.
    expect(db.sw?.leaseUntil).toBeNull();
    expect(db.sw?.state).toBe('switching');
    expect(mockPrisma.aiEmbeddingSwitch.update).not.toHaveBeenCalled();
    expect(mockSettings.invalidateOrchestrationSettingsCache).not.toHaveBeenCalled();
    expect(statementsFor('org_a').length).toBeGreaterThan(0);
    expect(statementsFor('org_b')).toHaveLength(0);
    expect(mockRead.readEmbeddingSwitchRun).not.toHaveBeenCalled();
  });
});

describe('cutOverEmbeddingSwitch — the finish', () => {
  it('makes the new model the install’s, marks the switch done with its time, and clears the cache', async () => {
    db.sw = makeSwitch({ toProviderModelId: 'pm_new' });
    const before = Date.now();

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(mockSettings.getOrchestrationSettings).toHaveBeenCalledTimes(1);
    expect(mockPrisma.aiOrchestrationSettings.updateMany).toHaveBeenCalledWith({
      where: { slug: 'global' },
      data: { activeEmbeddingModelId: 'pm_new' },
    });
    expect(mockPrisma.aiEmbeddingSwitch.update).toHaveBeenCalledWith({
      where: { id: 'sw1' },
      data: { state: 'done', switchedAt: expect.any(Date), leaseUntil: null },
    });
    const switchedAt = (
      mockPrisma.aiEmbeddingSwitch.update.mock.calls[0][0] as { data: { switchedAt: Date } }
    ).data.switchedAt.getTime();
    expect(switchedAt).toBeGreaterThanOrEqual(before);
    expect(db.sw).toMatchObject({ state: 'done', leaseUntil: null });
    expect(mockSettings.invalidateOrchestrationSettingsCache).toHaveBeenCalledTimes(1);
    // Done and released by the update itself: no separate release.
    expect(releases()).toHaveLength(0);
  });

  it('reads the settings row before the finish transaction, so it exists to update', async () => {
    const order: string[] = [];
    mockSettings.getOrchestrationSettings.mockImplementation(async () => {
      order.push('settings');
      return {};
    });
    mockPrisma.aiOrchestrationSettings.updateMany.mockImplementation(async () => {
      order.push('update');
      return { count: 1 };
    });

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(order).toEqual(['settings', 'update']);
  });

  it('clears vectors of another model written during the cut-over and records their documents', async () => {
    db.strays = 3;

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    const kinds = db.statements.map((s) => s.kind);
    // The install group's four, then the stray clear and its failures insert.
    expect(kinds).toEqual(['copy', 'clear', 'failures', 'delete', 'stray', 'failures']);
    const stray = mockPrisma.$executeRaw.mock.calls.find(
      ([strings]) => kindOf(sqlText(strings)) === 'stray'
    );
    // Stray = a vector whose model or width is not the new model's.
    const condition = stray?.[1] as { sql: string; values: unknown[] };
    expect(condition.sql).toContain('IS NOT NULL');
    expect(condition.sql).toContain('IS DISTINCT FROM');
    expect(condition.values).toEqual(['nomic-embed-text', 768]);
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining('cleared vectors written with the old model'),
      { switchId: 'sw1', chunks: 3 }
    );
  });

  it('records no documents at the finish when no stray vector was found', async () => {
    db.strays = 0;

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(db.statements.map((s) => s.kind)).toEqual([
      'copy',
      'clear',
      'failures',
      'delete',
      'stray',
    ]);
  });

  it('never calls an embed function: the cut-over only moves vectors', async () => {
    db.chunkOrgs = ['org_a'];
    db.orgs = [{ id: 'org_a', createdAt: new Date('2026-01-01') }];

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(mockEmbed.embedWithSwitchModel).not.toHaveBeenCalled();
    expect(mockEmbed.callSwitchModel).not.toHaveBeenCalled();
  });
});

describe('resumeStalledCutover', () => {
  it('answers null when no switch is switching', async () => {
    db.sw = makeSwitch({ state: 'ready' });

    await expect(resumeStalledCutover()).resolves.toBeNull();
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('answers null for a switching run whose lease is still live', async () => {
    db.sw = makeSwitch({ state: 'switching', leaseUntil: new Date(Date.now() + 60_000) });

    await expect(resumeStalledCutover()).resolves.toBeNull();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('answers null when another runner takes the lapsed lease first', async () => {
    db.sw = makeSwitch({ state: 'switching', leaseUntil: new Date(Date.now() - 60_000) });
    mockPrisma.aiEmbeddingSwitch.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(resumeStalledCutover()).resolves.toBeNull();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('finishes a stopped cut-over whose lease lapsed, and says it did', async () => {
    db.sw = makeSwitch({ state: 'switching', leaseUntil: new Date(Date.now() - 60_000) });

    const outcome = await resumeStalledCutover();

    expect(outcome).toEqual({ switchId: 'sw1', groupsMoved: 1, done: true });
    expect(db.sw.state).toBe('done');
    expect(mockSettings.invalidateOrchestrationSettingsCache).toHaveBeenCalledTimes(1);
    expect(mockEmbed.embedWithSwitchModel).not.toHaveBeenCalled();
  });
});

describe('countUnfinishedDocuments', () => {
  it('answers both counts, read for this switch under the system scope', async () => {
    db.unfinishedDocuments = 7;
    db.failedDocuments = 2;
    const scopes: unknown[] = [];
    mockPrisma.aiKnowledgeDocument.count.mockImplementation(async () => {
      scopes.push(getTenantContext()?.source);
      return 7;
    });

    const counts = await countUnfinishedDocuments('sw9');

    expect(counts).toEqual({ documents: 7, failed: 2 });
    expect(scopes).toEqual(['system']);
    expect(mockPrisma.aiKnowledgeDocument.count).toHaveBeenCalledWith({
      where: { chunks: { some: { switchVectors: { none: { switchId: 'sw9' } } } } },
    });
    expect(mockPrisma.aiEmbeddingSwitchFailure.count).toHaveBeenCalledWith({
      where: { switchId: 'sw9' },
    });
  });
});

describe('cutOverEmbeddingSwitch — the new model must still embed (review round 3)', () => {
  beforeEach(() => {
    db.sw = makeSwitch();
  });

  it.each([
    ['its row is gone', () => mockPrisma.aiProviderModel.findUnique.mockResolvedValue(null)],
    [
      'its row is inactive',
      () =>
        mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
          isActive: false,
          capabilities: ['embedding'],
          dimensions: 768,
          providerSlug: 'ollama-local',
        }),
    ],
    [
      'its row lost the embedding capability',
      () =>
        mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
          isActive: true,
          capabilities: ['chat'],
          dimensions: 768,
          providerSlug: 'ollama-local',
        }),
    ],
    [
      'its width changed',
      () =>
        mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
          isActive: true,
          capabilities: ['embedding'],
          dimensions: 1024,
          providerSlug: 'ollama-local',
        }),
    ],
    [
      'its provider is inactive',
      () => mockPrisma.aiProviderConfig.findFirst.mockResolvedValue(null),
    ],
    [
      'its provider has no base URL',
      () =>
        mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({
          baseUrl: null,
          providerType: 'openai-compatible',
        }),
    ],
  ])(
    'refuses with 422 MODEL_NOT_ACTIVE when %s, and takes and moves nothing',
    async (_why, arrange) => {
      arrange();
      const err = await cutOverEmbeddingSwitch({ acceptUnfinished: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EmbeddingSwitchError);
      expect((err as EmbeddingSwitchError).code).toBe('MODEL_NOT_ACTIVE');
      expect((err as EmbeddingSwitchError).status).toBe(422);
      expect(takes()).toHaveLength(0);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    }
  );

  it('lets a Voyage provider with no base URL through: it has its own', async () => {
    mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({
      baseUrl: null,
      providerType: 'voyage',
    });
    await cutOverEmbeddingSwitch({ acceptUnfinished: true });
    expect(takes()).toHaveLength(1);
  });
});

describe('cutOverEmbeddingSwitch and a paused maintenance job (t-1281)', () => {
  beforeEach(() => {
    db.chunkOrgs = [INSTALL_ORG_ID];
    armIdleGate({ now: Date.now(), nextWorkAtMs: null });
    expect(shouldSkipIdleTick()).toBe(true);
  });

  it('ends the pause, so the next tick embeds the documents left out of search', async () => {
    db.unfinishedDocuments = 2;

    await cutOverEmbeddingSwitch({ acceptUnfinished: true });

    expect(db.sw?.state).toBe('done');
    expect(shouldSkipIdleTick()).toBe(false);
  });

  it('ends it when a move throws, so the next tick finishes the cut-over', async () => {
    await expect(
      cutOverEmbeddingSwitch(
        { acceptUnfinished: false },
        { afterGroup: () => Promise.reject(new Error('connection lost')) }
      )
    ).rejects.toThrow('connection lost');

    // What the job looks for: still switching, with nobody holding it.
    expect(db.sw).toMatchObject({ state: 'switching', leaseUntil: null });
    expect(shouldSkipIdleTick()).toBe(false);
  });

  it('leaves it alone when the cut-over is refused', async () => {
    db.unfinishedDocuments = 2;

    await expect(cutOverEmbeddingSwitch({ acceptUnfinished: false })).rejects.toMatchObject({
      code: 'DOCUMENTS_UNFINISHED',
    });

    expect(shouldSkipIdleTick()).toBe(true);
  });
});
