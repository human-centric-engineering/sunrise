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
  aiMessageEmbedding: { findFirst: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockModels = vi.hoisted(() => ({
  currentEmbeddingModel: vi.fn(),
  resolveSwitchTarget: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => mockModels);

import {
  planDirectEmbeddingChange,
  removeOtherModelsMessageVectors,
} from '@/lib/orchestration/knowledge/embedding-switch/direct-change';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { prisma } from '@/lib/db/client';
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
