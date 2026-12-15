/**
 * Unit Tests: "vectors of another model exist and no switch is running" (§132 t-1253)
 *
 * Prisma and `currentEmbeddingModel` are mocked, and the two vector tables are
 * simulated by evaluating the `where` the question sends against fixture rows,
 * so a wrong clause (e.g. matching the model in use, or counting a row of the
 * right width with no model) changes the answer, not just a call count. Pins:
 * a running switch (embedding, ready, switching) answers false; no model in
 * use answers false; a chunk of another model answers true; while the latest
 * switch is `done`, message rows of another model do not count but chunk rows
 * do; and message rows count when no switch ever ran.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

interface VectorRow {
  id: string;
  embeddingModel: string | null;
  embeddingDimension: number | null;
}

const mockPrisma = vi.hoisted(() => ({
  aiEmbeddingSwitch: { findFirst: vi.fn() },
  aiKnowledgeChunk: { findFirst: vi.fn() },
  aiMessageEmbedding: { findFirst: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => ({
  currentEmbeddingModel: vi.fn(),
}));
vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  runAsSystem: vi.fn(async (_reason: string, fn: () => Promise<unknown>) => fn()),
}));

import { vectorsOfAnotherModelWithNoSwitch } from '@/lib/orchestration/knowledge/embedding-switch/mixed-store';
import { currentEmbeddingModel } from '@/lib/orchestration/knowledge/embedding-switch/models';
import { runAsSystem } from '@/lib/tenancy/context';

const CURRENT = { modelId: 'text-embedding-3-small', dimensions: 1536 };

type Where = { OR: Array<{ embeddingModel: unknown; embeddingDimension?: unknown }> };

/**
 * Whether `row` satisfies the Prisma `where` the question sends (the three arms
 * it uses). `{ not: x }` follows SQL: a NULL column is never `<> x`, so a row
 * with no model is only matched by the arm that names a null model.
 */
function matches(where: Where, row: VectorRow): boolean {
  return where.OR.some((arm) => {
    const model = arm.embeddingModel;
    const modelOk =
      model === null
        ? row.embeddingModel === null
        : typeof model === 'string'
          ? row.embeddingModel === model
          : row.embeddingModel !== null && row.embeddingModel !== (model as { not: string }).not;
    if (!modelOk) return false;
    if (arm.embeddingDimension === undefined) return true;
    return (
      row.embeddingDimension !== null &&
      row.embeddingDimension !== (arm.embeddingDimension as { not: number }).not
    );
  });
}

function store(chunks: VectorRow[], messages: VectorRow[]) {
  mockPrisma.aiKnowledgeChunk.findFirst.mockImplementation(
    async ({ where }: { where: Where }) => chunks.find((r) => matches(where, r)) ?? null
  );
  mockPrisma.aiMessageEmbedding.findFirst.mockImplementation(
    async ({ where }: { where: Where }) => messages.find((r) => matches(where, r)) ?? null
  );
}

const inUse = (id: string): VectorRow => ({
  id,
  embeddingModel: CURRENT.modelId,
  embeddingDimension: CURRENT.dimensions,
});
const otherModel = (id: string): VectorRow => ({
  id,
  embeddingModel: 'nomic-embed-text',
  embeddingDimension: 768,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(runAsSystem).mockImplementation(async (_reason, fn) => fn());
  vi.mocked(currentEmbeddingModel).mockResolvedValue(CURRENT as never);
  mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);
  store([], []);
});

describe('vectorsOfAnotherModelWithNoSwitch', () => {
  it('asks under the system scope, since it spans every org', async () => {
    await vectorsOfAnotherModelWithNoSwitch();

    expect(runAsSystem).toHaveBeenCalledWith(expect.any(String), expect.any(Function));
  });

  it.each(['embedding', 'ready', 'switching'])(
    'is false while a switch is %s, even with a chunk of another model stored, and reads no vectors',
    async (state) => {
      mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ state });
      store([otherModel('c1')], [otherModel('m1')]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(false);
      expect(mockPrisma.aiKnowledgeChunk.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.aiMessageEmbedding.findFirst).not.toHaveBeenCalled();
    }
  );

  it('judges by the latest switch that was not cancelled', async () => {
    await vectorsOfAnotherModelWithNoSwitch();

    expect(mockPrisma.aiEmbeddingSwitch.findFirst).toHaveBeenCalledWith({
      where: { state: { not: 'cancelled' } },
      orderBy: { startedAt: 'desc' },
      select: { state: true },
    });
  });

  it('is false with no model in use, whatever is stored', async () => {
    vi.mocked(currentEmbeddingModel).mockResolvedValue(null);
    store([otherModel('c1')], [otherModel('m1')]);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(false);
    expect(mockPrisma.aiKnowledgeChunk.findFirst).not.toHaveBeenCalled();
  });

  it('is true for a chunk of another model', async () => {
    store([inUse('c0'), otherModel('c1')], []);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
  });

  it('is true for a chunk of the model in use at another width', async () => {
    store([{ id: 'c1', embeddingModel: CURRENT.modelId, embeddingDimension: 3072 }], []);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
  });

  it('is false when every vector is of the model in use', async () => {
    store([inUse('c1')], [inUse('m1')]);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(false);
  });

  it('does not count a row that records no model but holds the width in use: search reads it as the model in use', async () => {
    store(
      [{ id: 'c1', embeddingModel: null, embeddingDimension: CURRENT.dimensions }],
      [{ id: 'm1', embeddingModel: null, embeddingDimension: CURRENT.dimensions }]
    );

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(false);
  });

  it('counts a row that records no model and another width', async () => {
    store([{ id: 'c1', embeddingModel: null, embeddingDimension: 768 }], []);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
  });

  it('is true for a message of another model when no switch ever ran', async () => {
    store([inUse('c1')], [otherModel('m1')]);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
  });

  it('is true for a message of another model when the only switch was cancelled (no switch stands)', async () => {
    // A cancelled switch is filtered out of the lookup: the store reads as never switched.
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);
    store([], [otherModel('m1')]);

    expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
  });

  describe('after a switch is done', () => {
    beforeEach(() => {
      mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ state: 'done' });
    });

    it('does not count message rows of another model: the backfill removes them a batch at a time', async () => {
      store([inUse('c1')], [otherModel('m1')]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(false);
      expect(mockPrisma.aiMessageEmbedding.findFirst).not.toHaveBeenCalled();
    });

    it('still counts a chunk of another model', async () => {
      store([otherModel('c1')], [inUse('m1')]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
    });
  });
});
