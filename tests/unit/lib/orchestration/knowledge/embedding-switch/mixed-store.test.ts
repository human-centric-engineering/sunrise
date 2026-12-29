/**
 * Unit Tests: "vectors of another model exist and no switch is running" (§132 t-1253)
 *
 * Prisma and `currentEmbeddingModel` are mocked, and the two vector tables are
 * simulated by evaluating the `where` the question sends against fixture rows,
 * so a wrong clause (e.g. matching the model in use, or counting a row of the
 * right width with no model) changes the answer, not just a call count. Pins:
 * a running switch (embedding, ready, switching) answers false; no model in
 * use answers false; a chunk of another model answers true; while the latest
 * switch is `done`, message rows of a model switched from do not count (a
 * third model's do) and chunk rows do; and message rows count when no switch ever ran.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

interface VectorRow {
  id: string;
  embeddingModel: string | null;
  embeddingDimension: number | null;
}

const mockPrisma = vi.hoisted(() => ({
  aiEmbeddingSwitch: { findFirst: vi.fn(), findMany: vi.fn() },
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

interface Where {
  OR?: Where[];
  AND?: Where[];
  NOT?: Where;
  embeddingModel?: unknown;
  embeddingDimension?: unknown;
}

/** One column against a Prisma filter: equality, `{ not }` (SQL: a NULL is never `<> x`), or null. */
function columnMatches(filter: unknown, value: string | number | null): boolean {
  if (filter === null) return value === null;
  if (typeof filter === 'object')
    return value !== null && value !== (filter as { not: unknown }).not;
  return value === filter;
}

/**
 * Whether `row` satisfies the Prisma `where` the question sends: `OR` arms,
 * `AND` lists and `NOT`, with the two columns it filters on.
 */
function matches(where: Where, row: VectorRow): boolean {
  if (where.OR && !where.OR.some((arm) => matches(arm, row))) return false;
  if (where.AND && !where.AND.every((part) => matches(part, row))) return false;
  if (where.NOT && matches(where.NOT, row)) return false;
  if (
    where.embeddingModel !== undefined &&
    !columnMatches(where.embeddingModel, row.embeddingModel)
  )
    return false;
  if (
    where.embeddingDimension !== undefined &&
    !columnMatches(where.embeddingDimension, row.embeddingDimension)
  )
    return false;
  return true;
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
      select: { state: true, toModelId: true, toDimensions: true },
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
      mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({
        state: 'done',
        toModelId: CURRENT.modelId,
        toDimensions: CURRENT.dimensions,
      });
      mockPrisma.aiEmbeddingSwitch.findMany.mockResolvedValue([
        { fromModelId: 'nomic-embed-text', fromDimensions: 768 },
      ]);
    });

    it('does not count message rows of the model it switched from: the backfill removes them a batch at a time', async () => {
      store([inUse('c1')], [otherModel('m1')]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(false);
      expect(mockPrisma.aiMessageEmbedding.findFirst).toHaveBeenCalledTimes(1);
    });

    it('counts a message row of a third model', async () => {
      store([inUse('c1')], [{ id: 'm1', embeddingModel: 'third-model', embeddingDimension: 1024 }]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
    });

    it('counts a message row of the model it switched from at another width', async () => {
      store(
        [inUse('c1')],
        [{ id: 'm1', embeddingModel: 'nomic-embed-text', embeddingDimension: 512 }]
      );

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
    });

    it('still counts a chunk of the model it switched from', async () => {
      store([otherModel('c1')], [inUse('m1')]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
    });

    it('still counts a chunk of another model', async () => {
      store([{ id: 'c1', embeddingModel: 'third-model', embeddingDimension: 1024 }], [inUse('m1')]);

      expect(await vectorsOfAnotherModelWithNoSwitch()).toBe(true);
    });
  });
});
