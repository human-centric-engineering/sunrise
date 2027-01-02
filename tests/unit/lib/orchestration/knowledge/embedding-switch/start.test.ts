/**
 * Unit Tests: start and cancel (§132 t-1252)
 *
 * Prisma is mocked, with `$transaction` running its callback on the same
 * mock. The model resolution, the estimate and the read are mocked; their own
 * tests cover them. Pins: a start is refused while a switch runs (before and
 * under the advisory lock), with nothing in use, or when the target is
 * refused; a start records who, from, to and the estimate, and one progress
 * row per org that holds chunks (the no-org group included); a cancel is
 * refused with no switch, after done and while switching, and otherwise
 * marks it cancelled and removes every side vector in one transaction. And,
 * with the real idle gate: a start wakes a maintenance job that is paused, a
 * refused one does not (t-1281).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  aiEmbeddingSwitch: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  aiEmbeddingSwitchOrg: { createMany: vi.fn() },
  aiKnowledgeChunkSwitchVector: { deleteMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockDeps = vi.hoisted(() => ({
  currentEmbeddingModel: vi.fn(),
  resolveSwitchTarget: vi.fn(),
  countChunksToReembed: vi.fn(),
  priceReembedding: vi.fn(),
  readEmbeddingSwitchRun: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => ({
  currentEmbeddingModel: mockDeps.currentEmbeddingModel,
  resolveSwitchTarget: mockDeps.resolveSwitchTarget,
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/estimate', () => ({
  countChunksToReembed: mockDeps.countChunksToReembed,
  priceReembedding: mockDeps.priceReembedding,
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/read', () => ({
  readEmbeddingSwitchRun: mockDeps.readEmbeddingSwitchRun,
}));

import {
  cancelEmbeddingSwitch,
  startEmbeddingSwitch,
} from '@/lib/orchestration/knowledge/embedding-switch/start';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import {
  __resetIdleGateForTests,
  armIdleGate,
  shouldSkipIdleTick,
} from '@/lib/orchestration/maintenance/idle-gate';
import { getTenantContext } from '@/lib/tenancy/context';

const CURRENT = { modelId: 'te3s', provider: 'openai', dimensions: 1536, providerModelId: 'pm_a' };
const TARGET = {
  modelId: 'nomic-embed-text',
  provider: 'ollama',
  dimensions: 768,
  providerModelId: 'pm_b',
  isLocal: true,
};
const RUN = { id: 'sw1', state: 'embedding' };

async function caught(fn: () => Promise<unknown>): Promise<EmbeddingSwitchError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof EmbeddingSwitchError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetIdleGateForTests();
  mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) =>
    cb(mockPrisma)
  );
  mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);
  mockPrisma.aiEmbeddingSwitch.create.mockResolvedValue({ id: 'sw1' });
  mockPrisma.$queryRaw.mockResolvedValue([
    { orgId: 'org_a', chunks: 10, documents: 2 },
    { orgId: null, chunks: 1, documents: 1 },
  ]);
  mockDeps.currentEmbeddingModel.mockResolvedValue(CURRENT);
  mockDeps.resolveSwitchTarget.mockResolvedValue(TARGET);
  mockDeps.countChunksToReembed.mockResolvedValue({ chunks: 11, orgs: 2, characters: 400 });
  mockDeps.priceReembedding.mockResolvedValue({ estimatedCostUsd: 0, local: true });
  mockDeps.readEmbeddingSwitchRun.mockResolvedValue(RUN);
});

describe('startEmbeddingSwitch', () => {
  it('records the switch and one progress row per org, under the lock, and answers the Run', async () => {
    let scope: unknown;
    mockPrisma.aiEmbeddingSwitch.create.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return { id: 'sw1' };
    });

    await expect(
      startEmbeddingSwitch({ modelId: 'nomic-embed-text' }, { userId: 'u1' })
    ).resolves.toBe(RUN);

    expect(scope).toBe('system');
    const lock = (mockPrisma.$executeRaw.mock.calls[0][0] as string[]).join('?');
    expect(lock).toContain('pg_advisory_xact_lock');
    expect(mockPrisma.aiEmbeddingSwitch.create).toHaveBeenCalledWith({
      data: {
        fromModelId: 'te3s',
        fromProvider: 'openai',
        fromDimensions: 1536,
        toModelId: 'nomic-embed-text',
        toProvider: 'ollama',
        toDimensions: 768,
        toProviderModelId: 'pm_b',
        estimatedChunks: 11,
        estimatedOrgs: 2,
        estimatedCostUsd: 0,
        local: true,
        startedById: 'u1',
      },
      select: { id: true },
    });
    expect(mockPrisma.aiEmbeddingSwitchOrg.createMany).toHaveBeenCalledWith({
      data: [
        { switchId: 'sw1', orgId: 'org_a', chunksTotal: 10, documentsTotal: 2 },
        { switchId: 'sw1', orgId: null, chunksTotal: 1, documentsTotal: 1 },
      ],
    });
    expect(mockDeps.readEmbeddingSwitchRun).toHaveBeenCalledWith('sw1');
  });

  it('creates no progress rows on an install with no chunks', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);

    await startEmbeddingSwitch({ modelId: 'nomic-embed-text' }, { userId: null });

    expect(mockPrisma.aiEmbeddingSwitchOrg.createMany).not.toHaveBeenCalled();
  });

  it('refuses while a switch is running, before resolving anything', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw0', state: 'ready' });

    const err = await caught(() => startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' }));

    expect(err.code).toBe('SWITCH_RUNNING');
    expect(err.status).toBe(409);
    expect(err.message).toContain('already running');
    expect(mockDeps.resolveSwitchTarget).not.toHaveBeenCalled();
  });

  it('names a switching switch as switching', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw0', state: 'switching' });

    expect(
      (await caught(() => startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' }))).message
    ).toContain('already switching');
  });

  it('refuses a start that raced another: the check under the lock finds it, and nothing is created', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'sw0', state: 'embedding' });

    const err = await caught(() => startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' }));

    expect(err.code).toBe('SWITCH_RUNNING');
    expect(mockPrisma.aiEmbeddingSwitch.create).not.toHaveBeenCalled();
  });

  it('refuses with nothing to switch from', async () => {
    mockDeps.currentEmbeddingModel.mockResolvedValue(null);

    const err = await caught(() => startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' }));

    expect(err.code).toBe('NO_CURRENT_MODEL');
    expect(mockDeps.resolveSwitchTarget).not.toHaveBeenCalled();
  });

  it('passes the target’s refusal on and creates nothing', async () => {
    mockDeps.resolveSwitchTarget.mockRejectedValue(
      new EmbeddingSwitchError('MODEL_IN_USE', 'in use')
    );

    expect(
      (await caught(() => startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' }))).code
    ).toBe('MODEL_IN_USE');
    expect(mockPrisma.aiEmbeddingSwitch.create).not.toHaveBeenCalled();
  });

  it('throws when the switch cannot be read back', async () => {
    mockDeps.readEmbeddingSwitchRun.mockResolvedValue(null);

    await expect(startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' })).rejects.toThrow(
      'not found after its start'
    );
  });
});

describe('startEmbeddingSwitch and a paused maintenance job (t-1281)', () => {
  beforeEach(() => {
    armIdleGate({ now: Date.now(), nextWorkAtMs: null });
    expect(shouldSkipIdleTick()).toBe(true);
  });

  it('ends the pause, so the next tick embeds', async () => {
    await startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' });

    expect(shouldSkipIdleTick()).toBe(false);
  });

  it('ends it only once the start has committed', async () => {
    let pausedAtCommit: boolean | undefined;
    mockPrisma.$transaction.mockImplementation(
      async (cb: (tx: typeof mockPrisma) => Promise<unknown>) => {
        const result = await cb(mockPrisma);
        pausedAtCommit = shouldSkipIdleTick();
        return result;
      }
    );

    await startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' });

    expect(pausedAtCommit).toBe(true);
    expect(shouldSkipIdleTick()).toBe(false);
  });

  it('ends it when the start committed and the read after it fails', async () => {
    mockDeps.readEmbeddingSwitchRun.mockRejectedValue(new Error('connection lost'));

    await expect(startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' })).rejects.toThrow(
      'connection lost'
    );

    expect(shouldSkipIdleTick()).toBe(false);
  });

  it('leaves it alone when the start is refused', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw0', state: 'embedding' });

    await caught(() => startEmbeddingSwitch({ modelId: 'x' }, { userId: 'u1' }));

    expect(shouldSkipIdleTick()).toBe(true);
  });
});

describe('cancelEmbeddingSwitch', () => {
  it('marks the switch cancelled, then removes every side vector', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw1', state: 'ready' });
    const order: string[] = [];
    mockPrisma.aiEmbeddingSwitch.updateMany.mockImplementation(async () => {
      order.push('cancel');
      return { count: 1 };
    });
    mockPrisma.aiKnowledgeChunkSwitchVector.deleteMany.mockImplementation(async () => {
      order.push('delete');
      return { count: 3 };
    });

    await expect(cancelEmbeddingSwitch()).resolves.toBe(RUN);

    expect(order).toEqual(['cancel', 'delete']);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).toHaveBeenCalledWith({
      where: { id: 'sw1', state: { in: ['embedding', 'ready'] } },
      data: { state: 'cancelled', cancelledAt: expect.any(Date), leaseUntil: null },
    });
    expect(mockPrisma.aiKnowledgeChunkSwitchVector.deleteMany).toHaveBeenCalledWith({
      where: { switchId: 'sw1' },
    });
  });

  it.each([
    ['no switch at all', null],
    ['a switch already cancelled', { id: 'sw1', state: 'cancelled' }],
  ])('answers 404 for %s', async (_, latest) => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(latest);
    mockPrisma.aiKnowledgeChunkSwitchVector.deleteMany.mockResolvedValue({ count: 0 });

    const err = await caught(() => cancelEmbeddingSwitch());

    expect(err.code).toBe('SWITCH_NOT_FOUND');
    expect(err.status).toBe(404);
  });

  it('finishes a cancel whose delete failed: side vectors of a cancelled switch are removed on asking again', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw1', state: 'cancelled' });
    mockPrisma.aiKnowledgeChunkSwitchVector.deleteMany.mockResolvedValue({ count: 40 });

    await expect(cancelEmbeddingSwitch()).resolves.toBe(RUN);
    expect(mockPrisma.aiEmbeddingSwitch.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['done', 'search already uses the new model'],
    ['switching', 'can no longer be cancelled'],
  ])('refuses a %s switch with 409 and removes nothing', async (state, words) => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw1', state });

    const err = await caught(() => cancelEmbeddingSwitch());

    expect(err.code).toBe('SWITCH_NOT_CANCELLABLE');
    expect(err.status).toBe(409);
    expect(err.message).toContain(words);
    expect(mockPrisma.aiKnowledgeChunkSwitchVector.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses when the switch moved on between the read and the update, removing nothing', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw1', state: 'ready' });
    mockPrisma.aiEmbeddingSwitch.updateMany.mockResolvedValue({ count: 0 });

    expect((await caught(() => cancelEmbeddingSwitch())).code).toBe('SWITCH_NOT_CANCELLABLE');
    expect(mockPrisma.aiKnowledgeChunkSwitchVector.deleteMany).not.toHaveBeenCalled();
  });

  it('throws when the switch cannot be read back', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw1', state: 'embedding' });
    mockPrisma.aiEmbeddingSwitch.updateMany.mockResolvedValue({ count: 1 });
    mockDeps.readEmbeddingSwitchRun.mockResolvedValue(null);

    await expect(cancelEmbeddingSwitch()).rejects.toThrow('not found after its cancel');
  });
});
