/**
 * Unit Tests: what a new embedding pick records while messages, and no
 * document, hold vectors (t-1256)
 *
 * Prisma and the model reads are mocked; the start's lock is the real one over
 * the mocked transaction. Pins: nothing to record for no pick, an unknown row,
 * the model already in use, or no message vector; otherwise the change goes
 * from the model in use, or from `unrecorded` when the vectors name none; an
 * unusable target's refusal reaches the caller; and the record is a switch
 * already `done`, refused if one is running.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  aiProviderModel: { findUnique: vi.fn() },
  aiMessageEmbedding: { findFirst: vi.fn() },
  aiEmbeddingSwitch: { findFirst: vi.fn(), create: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockModels = vi.hoisted(() => ({
  currentEmbeddingModel: vi.fn(),
  resolveSwitchTarget: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => mockModels);

import {
  planDirectEmbeddingChange,
  recordDirectEmbeddingChange,
} from '@/lib/orchestration/knowledge/embedding-switch/direct-change';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { prisma } from '@/lib/db/client';
import { getTenantContext } from '@/lib/tenancy/context';

const CURRENT = { modelId: 'te3s', provider: 'openai', dimensions: 1536, providerModelId: 'pm_a' };
const TARGET = {
  modelId: 'nomic',
  provider: 'ollama',
  dimensions: 768,
  providerModelId: 'pm_b',
  isLocal: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockModels.currentEmbeddingModel.mockResolvedValue(CURRENT);
  mockModels.resolveSwitchTarget.mockResolvedValue(TARGET);
  mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
    modelId: 'nomic',
    providerSlug: 'ollama',
    dimensions: 768,
  });
  mockPrisma.aiMessageEmbedding.findFirst.mockResolvedValue({ embeddingDimension: 1536 });
  mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);
});

describe('planDirectEmbeddingChange', () => {
  it('goes from the model in use to the pick, asking about every org’s messages', async () => {
    let scope: unknown;
    mockPrisma.aiMessageEmbedding.findFirst.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return { embeddingDimension: 1536 };
    });

    await expect(planDirectEmbeddingChange('pm_b')).resolves.toEqual({
      from: CURRENT,
      target: TARGET,
    });
    expect(scope).toBe('system');
    expect(mockModels.resolveSwitchTarget).toHaveBeenCalledWith(
      { modelId: 'nomic', provider: 'ollama' },
      CURRENT
    );
  });

  it('goes from `unrecorded`, at the stored width, when the vectors name no model', async () => {
    mockModels.currentEmbeddingModel.mockResolvedValue(null);

    const plan = await planDirectEmbeddingChange('pm_b');

    expect(plan?.from).toEqual({ modelId: 'unrecorded', provider: 'unknown', dimensions: 1536 });
  });

  it.each([undefined, null])('plans nothing for a pick of %s, and reads nothing', async (pick) => {
    await expect(planDirectEmbeddingChange(pick)).resolves.toBeNull();
    expect(mockModels.currentEmbeddingModel).not.toHaveBeenCalled();
  });

  it('plans nothing when no message holds a vector, so a new install is not held to the checks', async () => {
    mockPrisma.aiMessageEmbedding.findFirst.mockResolvedValue(null);

    await expect(planDirectEmbeddingChange('pm_b')).resolves.toBeNull();
    expect(mockModels.resolveSwitchTarget).not.toHaveBeenCalled();
  });

  it('plans nothing when the pick is the model in use', async () => {
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
      modelId: 'te3s',
      providerSlug: 'azure',
      dimensions: 1536,
    });

    await expect(planDirectEmbeddingChange('pm_c')).resolves.toBeNull();
  });

  it('plans nothing for a row that does not exist', async () => {
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue(null);

    await expect(planDirectEmbeddingChange('pm_x')).resolves.toBeNull();
  });

  it('passes on the refusal of a model that cannot be used', async () => {
    const refusal = new EmbeddingSwitchError('EMBEDDING_WIDTH_NOT_INDEXED', 'No index.');
    mockModels.resolveSwitchTarget.mockRejectedValue(refusal);

    await expect(planDirectEmbeddingChange('pm_b')).rejects.toBe(refusal);
  });
});

describe('recordDirectEmbeddingChange', () => {
  it('records a finished switch with no chunks, under the start’s lock', async () => {
    await recordDirectEmbeddingChange(prisma, { from: CURRENT, target: TARGET }, { userId: 'u1' });

    const lock = (mockPrisma.$executeRaw.mock.calls[0][0] as string[]).join('?');
    expect(lock).toContain('pg_advisory_xact_lock');
    expect(mockPrisma.aiEmbeddingSwitch.create).toHaveBeenCalledWith({
      data: {
        state: 'done',
        fromModelId: 'te3s',
        fromProvider: 'openai',
        fromDimensions: 1536,
        toModelId: 'nomic',
        toProvider: 'ollama',
        toDimensions: 768,
        toProviderModelId: 'pm_b',
        estimatedChunks: 0,
        estimatedOrgs: 0,
        estimatedCostUsd: 0,
        local: true,
        startedById: 'u1',
        readyAt: expect.any(Date),
        switchedAt: expect.any(Date),
      },
    });
  });

  it('refuses, recording nothing, while a switch is running', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw0', state: 'embedding' });

    await expect(
      recordDirectEmbeddingChange(prisma, { from: CURRENT, target: TARGET }, { userId: 'u1' })
    ).rejects.toMatchObject({ code: 'SWITCH_RUNNING' });
    expect(mockPrisma.aiEmbeddingSwitch.create).not.toHaveBeenCalled();
  });
});
