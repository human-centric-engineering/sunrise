/**
 * Unit Tests: a new embedding pick while messages, and no document, hold
 * vectors (t-1256)
 *
 * Prisma and the model reads are mocked. Pins: no change for no pick, an
 * unknown row, one with no width, or the model already in use; an unusable
 * model's refusal reaches the caller only when a message holds a vector; and
 * the clean-up takes every vector the new model did not make.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  aiOrchestrationSettings: { findUnique: vi.fn() },
  aiProviderModel: { findUnique: vi.fn() },
  aiMessage: { updateMany: vi.fn() },
  aiMessageEmbedding: { findFirst: vi.fn(), count: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));
vi.mock('@/lib/logging', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockModels = vi.hoisted(() => ({
  currentEmbeddingModel: vi.fn(),
  resolveSwitchTarget: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => mockModels);

import {
  MAX_REMOVED_IN_SAVE,
  clearMessageVectorsAhead,
  forgetMessageEmbeddingFailures,
  planDirectEmbeddingChange,
  removeOtherModelsMessageVectors,
} from '@/lib/orchestration/knowledge/embedding-switch/direct-change';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { getTenantContext } from '@/lib/tenancy/context';

const CURRENT = { modelId: 'te3s', provider: 'openai', dimensions: 1536, providerModelId: 'pm_a' };
const CHANGE = { modelId: 'nomic', dimensions: 768 };

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue({
    activeEmbeddingModelId: 'pm_a',
  });
  mockModels.currentEmbeddingModel.mockResolvedValue(CURRENT);
  mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
    modelId: 'nomic',
    providerSlug: 'ollama',
    dimensions: 768,
  });
  mockPrisma.aiMessageEmbedding.findFirst.mockResolvedValue({ id: 'e1' });
});

describe('planDirectEmbeddingChange', () => {
  it('names the new model, holding it to a switch’s checks over any org’s messages', async () => {
    let scope: unknown;
    mockPrisma.aiMessageEmbedding.findFirst.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return { id: 'e1' };
    });

    await expect(planDirectEmbeddingChange('pm_b')).resolves.toEqual(CHANGE);
    expect(scope).toBe('system');
    expect(mockModels.resolveSwitchTarget).toHaveBeenCalledWith(
      { modelId: 'nomic', provider: 'ollama' },
      CURRENT
    );
  });

  it('names it when nothing says which model is in use', async () => {
    mockModels.currentEmbeddingModel.mockResolvedValue(null);

    await expect(planDirectEmbeddingChange('pm_b')).resolves.toEqual(CHANGE);
  });

  it.each([undefined, null])('plans nothing for a pick of %s, and reads nothing', async (pick) => {
    await expect(planDirectEmbeddingChange(pick)).resolves.toBeNull();
    expect(mockModels.currentEmbeddingModel).not.toHaveBeenCalled();
  });

  it('does not hold a model to the checks while no message holds a vector', async () => {
    mockPrisma.aiMessageEmbedding.findFirst.mockResolvedValue(null);

    await expect(planDirectEmbeddingChange('pm_b')).resolves.toEqual(CHANGE);
    expect(mockModels.resolveSwitchTarget).not.toHaveBeenCalled();
  });

  it('plans nothing for the pick already saved, though the model in use has fallen back from it', async () => {
    mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue({
      activeEmbeddingModelId: 'pm_b',
    });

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

  it.each([null, { modelId: 'nomic', providerSlug: 'ollama', dimensions: null }])(
    'plans nothing for a row the save refuses (%o)',
    async (row) => {
      mockPrisma.aiProviderModel.findUnique.mockResolvedValue(row);

      await expect(planDirectEmbeddingChange('pm_x')).resolves.toBeNull();
    }
  );

  it('passes on the refusal of a model that cannot be used', async () => {
    const refusal = new EmbeddingSwitchError('EMBEDDING_WIDTH_NOT_INDEXED', 'No index.');
    mockModels.resolveSwitchTarget.mockRejectedValue(refusal);

    await expect(planDirectEmbeddingChange('pm_b')).rejects.toBe(refusal);
  });
});

describe('removeOtherModelsMessageVectors', () => {
  it('removes every vector the new model did not make, whichever model did', async () => {
    mockPrisma.aiMessageEmbedding.deleteMany.mockResolvedValue({ count: 7 });

    await expect(removeOtherModelsMessageVectors(prisma, CHANGE)).resolves.toBe(7);
    // Null is named: `not` alone would leave the rows that record no model.
    expect(mockPrisma.aiMessageEmbedding.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { embeddingModel: null },
          { embeddingModel: { not: 'nomic' } },
          { embeddingDimension: null },
          { embeddingDimension: { not: 768 } },
        ],
      },
    });
  });
});

describe('clearMessageVectorsAhead', () => {
  it('leaves an install the save can clear itself to the save', async () => {
    mockPrisma.aiMessageEmbedding.count.mockResolvedValue(MAX_REMOVED_IN_SAVE);

    await clearMessageVectorsAhead(CHANGE);

    expect(mockPrisma.aiMessageEmbedding.deleteMany).not.toHaveBeenCalled();
  });

  it('takes a larger one down to what the save can clear, in batches, in every org', async () => {
    let left = MAX_REMOVED_IN_SAVE * 3 + 1;
    const scopes: unknown[] = [];
    mockPrisma.aiMessageEmbedding.count.mockResolvedValue(left);
    mockPrisma.aiMessageEmbedding.deleteMany.mockImplementation(
      async ({ limit }: { limit: number }) => {
        scopes.push(getTenantContext()?.source);
        left -= limit;
        return { count: limit };
      }
    );

    await clearMessageVectorsAhead(CHANGE);

    expect(left).toBe(1);
    expect(scopes).toEqual(['system', 'system', 'system']);
    expect(mockPrisma.aiMessageEmbedding.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        OR: expect.arrayContaining([{ embeddingModel: { not: 'nomic' } }]),
      }),
      limit: MAX_REMOVED_IN_SAVE,
    });
  });

  it('stops when another run has removed them first', async () => {
    mockPrisma.aiMessageEmbedding.count.mockResolvedValue(MAX_REMOVED_IN_SAVE * 3);
    mockPrisma.aiMessageEmbedding.deleteMany.mockResolvedValue({ count: 0 });

    await clearMessageVectorsAhead(CHANGE);

    expect(mockPrisma.aiMessageEmbedding.deleteMany).toHaveBeenCalledTimes(1);
  });
});

describe('forgetMessageEmbeddingFailures', () => {
  it('clears the wait of every reply that failed, in every org', async () => {
    let scope: unknown;
    mockPrisma.aiMessage.updateMany.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return { count: 2 };
    });

    await forgetMessageEmbeddingFailures();

    expect(scope).toBe('system');
    expect(mockPrisma.aiMessage.updateMany).toHaveBeenCalledWith({
      where: { OR: [{ embeddingRetryAt: { not: null } }, { embeddingFailures: { not: 0 } }] },
      data: { embeddingRetryAt: null, embeddingFailures: 0 },
    });
  });

  it('does not fail a save that has gone through', async () => {
    mockPrisma.aiMessage.updateMany.mockRejectedValue(new Error('connection lost'));

    await expect(forgetMessageEmbeddingFailures()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { error: 'connection lost' });
  });
});
