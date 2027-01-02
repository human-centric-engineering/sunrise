/**
 * Unit Tests: the read behind GET .../embeddings/switch (§132 t-1252)
 *
 * Prisma is mocked. Pins the `Run` shape the design fixes: totals summed over
 * the orgs, each org's failures under it with the document's name, the
 * no-org group's null name, ISO dates, the read under the system scope (it
 * spans every org), and an unknown stored state refused rather than passed on.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  aiEmbeddingSwitch: { findUnique: vi.fn(), findFirst: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockModels = vi.hoisted(() => ({
  currentEmbeddingModel: vi.fn(),
  listSwitchCandidates: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => mockModels);

import {
  getEmbeddingSwitchView,
  latestEmbeddingSwitchRun,
  readEmbeddingSwitchRun,
  switchStateOf,
} from '@/lib/orchestration/knowledge/embedding-switch/read';
import { getTenantContext } from '@/lib/tenancy/context';

const STARTED = new Date('2026-12-15T17:00:00.000Z');
const SWITCHED = new Date('2026-12-15T18:00:00.000Z');

const ROW = {
  id: 'sw1',
  state: 'ready',
  fromModelId: 'text-embedding-3-small',
  toModelId: 'nomic-embed-text',
  startedAt: STARTED,
  switchedAt: null as Date | null,
  unreachableSince: null as Date | null,
  startedBy: { id: 'u1', name: 'Ada' },
  orgs: [
    {
      orgId: 'org_a',
      state: 'ready',
      documentsDone: 2,
      documentsTotal: 2,
      chunksDone: 10,
      chunksTotal: 10,
      costUsd: 0.25,
      org: { name: 'Alpha' },
    },
    {
      orgId: 'org_b',
      state: 'embedding',
      documentsDone: 1,
      documentsTotal: 3,
      chunksDone: 4,
      chunksTotal: 9,
      costUsd: 0.5,
      org: { name: 'Bravo' },
    },
    {
      orgId: null,
      state: 'ready',
      documentsDone: 1,
      documentsTotal: 1,
      chunksDone: 1,
      chunksTotal: 1,
      costUsd: 0,
      org: null,
    },
  ],
  failures: [
    { orgId: 'org_b', documentId: 'd9', reason: 'refused', document: { name: 'Prices.pdf' } },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('readEmbeddingSwitchRun', () => {
  it('answers the Run in the designed shape, read under the system scope', async () => {
    let scope: unknown;
    mockPrisma.aiEmbeddingSwitch.findUnique.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return ROW;
    });

    const run = await readEmbeddingSwitchRun('sw1');

    expect(scope).toBe('system');
    expect(run).toEqual({
      id: 'sw1',
      state: 'ready',
      fromModelId: 'text-embedding-3-small',
      toModelId: 'nomic-embed-text',
      startedAt: STARTED.toISOString(),
      startedBy: { id: 'u1', name: 'Ada' },
      chunksDone: 15,
      chunksTotal: 20,
      costUsd: 0.75,
      failedDocuments: 1,
      orgs: [
        {
          orgId: 'org_a',
          name: 'Alpha',
          documentsDone: 2,
          documentsTotal: 2,
          state: 'ready',
          costUsd: 0.25,
          failed: [],
        },
        {
          orgId: 'org_b',
          name: 'Bravo',
          documentsDone: 1,
          documentsTotal: 3,
          state: 'embedding',
          costUsd: 0.5,
          failed: [{ documentId: 'd9', name: 'Prices.pdf', reason: 'refused' }],
        },
        {
          orgId: null,
          name: null,
          documentsDone: 1,
          documentsTotal: 1,
          state: 'ready',
          costUsd: 0,
          failed: [],
        },
      ],
      switchedAt: null,
      providerUnreachableSince: null,
    });
  });

  it.each([
    ['embedding', true],
    ['ready', true],
    ['switching', false],
    ['done', false],
    ['cancelled', false],
  ])('says since when the provider has not answered while %s: %s (t-1285)', async (state, says) => {
    const since = new Date('2026-12-15T17:30:00.000Z');
    mockPrisma.aiEmbeddingSwitch.findUnique.mockResolvedValue({
      ...ROW,
      state,
      unreachableSince: since,
    });

    const run = await readEmbeddingSwitchRun('sw1');

    expect(run?.providerUnreachableSince).toBe(says ? since.toISOString() : null);
  });

  it('reads an org the cut-over moved (stored switched) as ready, and never answers switched', async () => {
    mockPrisma.aiEmbeddingSwitch.findUnique.mockResolvedValue({
      ...ROW,
      state: 'done',
      orgs: ROW.orgs.map((org) => ({ ...org, state: 'switched' })),
    });

    const run = await readEmbeddingSwitchRun('sw1');

    expect(run?.orgs.map((o) => o.state)).toEqual(['ready', 'ready', 'ready']);
    expect(JSON.stringify(run)).not.toContain('"state":"switched"');
  });

  it('still reads any state but ready or switched as embedding', async () => {
    mockPrisma.aiEmbeddingSwitch.findUnique.mockResolvedValue({
      ...ROW,
      orgs: ROW.orgs.map((org) => ({ ...org, state: 'embedding' })),
    });

    const run = await readEmbeddingSwitchRun('sw1');

    expect(run?.orgs.map((o) => o.state)).toEqual(['embedding', 'embedding', 'embedding']);
  });

  it('answers the switch time once switched, and null for who started it once they are erased', async () => {
    mockPrisma.aiEmbeddingSwitch.findUnique.mockResolvedValue({
      ...ROW,
      state: 'done',
      switchedAt: SWITCHED,
      startedBy: null,
    });

    const run = await readEmbeddingSwitchRun('sw1');

    expect(run?.switchedAt).toBe(SWITCHED.toISOString());
    expect(run?.startedBy).toBeNull();
  });

  it('answers null for no such switch', async () => {
    mockPrisma.aiEmbeddingSwitch.findUnique.mockResolvedValue(null);

    await expect(readEmbeddingSwitchRun('nope')).resolves.toBeNull();
  });

  it('refuses a state the module never writes', async () => {
    mockPrisma.aiEmbeddingSwitch.findUnique.mockResolvedValue({ ...ROW, state: 'Ready' });

    await expect(readEmbeddingSwitchRun('sw1')).rejects.toThrow(
      'Unknown embedding switch state "Ready"'
    );
  });
});

describe('latestEmbeddingSwitchRun', () => {
  it('reads the most recently started switch', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(ROW);

    await expect(latestEmbeddingSwitchRun()).resolves.toMatchObject({ id: 'sw1' });
    expect(mockPrisma.aiEmbeddingSwitch.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { startedAt: 'desc' } })
    );
  });

  it('answers null when none was ever started', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);

    await expect(latestEmbeddingSwitchRun()).resolves.toBeNull();
  });
});

describe('getEmbeddingSwitchView', () => {
  it('answers the model in use without its row id, the latest run and the candidates', async () => {
    const current = { modelId: 'a', provider: 'openai', dimensions: 1536, providerModelId: 'pm' };
    const candidates = [
      { modelId: 'b', provider: 'o', dimensions: 768, selectable: true, whyNot: null },
    ];
    mockModels.currentEmbeddingModel.mockResolvedValue(current);
    mockModels.listSwitchCandidates.mockResolvedValue(candidates);
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);

    await expect(getEmbeddingSwitchView()).resolves.toEqual({
      current: { modelId: 'a', provider: 'openai', dimensions: 1536 },
      run: null,
      candidates,
    });
    expect(mockModels.listSwitchCandidates).toHaveBeenCalledWith(current);
  });

  it('answers current null when no model is in use', async () => {
    mockModels.currentEmbeddingModel.mockResolvedValue(null);
    mockModels.listSwitchCandidates.mockResolvedValue([]);
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);

    expect((await getEmbeddingSwitchView()).current).toBeNull();
  });
});

describe('switchStateOf', () => {
  it.each(['embedding', 'ready', 'switching', 'done', 'cancelled'])('keeps %s', (state) => {
    expect(switchStateOf(state)).toBe(state);
  });
});
