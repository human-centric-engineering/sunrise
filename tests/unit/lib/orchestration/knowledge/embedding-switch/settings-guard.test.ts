/**
 * Unit Tests: what a settings save may change about the embedding model
 * while vectors are stored (§132 t-1252)
 *
 * Prisma, the stored-vector read, the model in use and the settings read are
 * mocked. Pins: a different pick is refused while document vectors are stored,
 * or the last switch left documents to embed, unless it is the model already in
 * use; message vectors alone hold it only while a switch runs (t-1256); the same pick is no change; clearing the pick,
 * and with nothing picked the legacy embeddings slot, are held by any vector;
 * with a pick the slot is not; with nothing stored everything goes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  aiOrchestrationSettings: { findUnique: vi.fn() },
  aiProviderModel: { findUnique: vi.fn() },
  aiEmbeddingSwitch: { findFirst: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mocks = vi.hoisted(() => ({
  hasStoredChunkVectors: vi.fn(),
  hasStoredVectors: vi.fn(),
  currentEmbeddingModel: vi.fn(),
  getOrchestrationSettings: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/estimate', () => ({
  hasStoredChunkVectors: mocks.hasStoredChunkVectors,
  hasStoredVectors: mocks.hasStoredVectors,
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => ({
  currentEmbeddingModel: mocks.currentEmbeddingModel,
}));
vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: mocks.getOrchestrationSettings,
}));

import { refusedEmbeddingModelChange } from '@/lib/orchestration/knowledge/embedding-switch/settings-guard';

function storedPick(id: string | null) {
  mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue({ activeEmbeddingModelId: id });
}

beforeEach(() => {
  vi.clearAllMocks();
  storedPick('pm_old');
  mocks.hasStoredChunkVectors.mockResolvedValue(true);
  mocks.hasStoredVectors.mockResolvedValue(true);
  mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);
  mocks.currentEmbeddingModel.mockResolvedValue({
    modelId: 'text-embedding-3-small',
    provider: 'openai',
    dimensions: 1536,
    providerModelId: 'pm_old',
  });
  mockPrisma.aiProviderModel.findUnique.mockResolvedValue({ modelId: 'nomic', dimensions: 768 });
  mocks.getOrchestrationSettings.mockResolvedValue({
    defaultModels: { embeddings: 'text-embedding-3-small' },
  });
});

describe('refusedEmbeddingModelChange', () => {
  it('reads nothing for a save that does not touch the model', async () => {
    await expect(refusedEmbeddingModelChange({})).resolves.toBeNull();
    expect(mockPrisma.aiOrchestrationSettings.findUnique).not.toHaveBeenCalled();
  });

  it('refuses another pick while vectors are stored', async () => {
    await expect(refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })).resolves.toBe(
      'activeEmbeddingModelId'
    );
  });

  it('refuses clearing the pick while vectors are stored', async () => {
    await expect(refusedEmbeddingModelChange({ activeEmbeddingModelId: null })).resolves.toBe(
      'activeEmbeddingModelId'
    );
  });

  it('lets another pick through when only messages hold vectors (t-1256)', async () => {
    storedPick(null);
    mocks.currentEmbeddingModel.mockResolvedValue(null);
    mocks.hasStoredChunkVectors.mockResolvedValue(false);

    await expect(
      refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })
    ).resolves.toBeNull();
  });

  it('refuses another pick while the last switch has documents left to embed', async () => {
    mocks.hasStoredChunkVectors.mockResolvedValue(false);
    mockPrisma.aiEmbeddingSwitch.findFirst.mockImplementation(
      async ({ where }: { where: { state: object } }) =>
        'not' in where.state ? { failures: [{ id: 'f1' }] } : null
    );

    await expect(refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })).resolves.toBe(
      'activeEmbeddingModelId'
    );
    expect(mockPrisma.aiEmbeddingSwitch.findFirst).toHaveBeenLastCalledWith({
      where: { state: { not: 'cancelled' } },
      orderBy: { startedAt: 'desc' },
      select: { failures: { select: { id: true }, take: 1 } },
    });
  });

  it('lets a pick through with no model in use, whatever the last switch left: none can start', async () => {
    storedPick(null);
    mocks.currentEmbeddingModel.mockResolvedValue(null);
    mocks.hasStoredChunkVectors.mockResolvedValue(false);
    mockPrisma.aiEmbeddingSwitch.findFirst.mockImplementation(
      async ({ where }: { where: { state: object } }) =>
        'not' in where.state ? { failures: [{ id: 'f1' }] } : null
    );

    await expect(
      refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })
    ).resolves.toBeNull();
  });

  it('lets another pick through after a switch that left nothing', async () => {
    mocks.hasStoredChunkVectors.mockResolvedValue(false);
    mockPrisma.aiEmbeddingSwitch.findFirst.mockImplementation(
      async ({ where }: { where: { state: object } }) =>
        'not' in where.state ? { failures: [] } : null
    );

    await expect(
      refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })
    ).resolves.toBeNull();
  });

  it('refuses another pick over message vectors while a switch is running', async () => {
    mocks.hasStoredChunkVectors.mockResolvedValue(false);
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue({ id: 'sw_1' });

    await expect(refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })).resolves.toBe(
      'activeEmbeddingModelId'
    );
    expect(mockPrisma.aiEmbeddingSwitch.findFirst).toHaveBeenCalledWith({
      where: { state: { in: ['embedding', 'ready', 'switching'] } },
      select: { id: true },
    });
  });

  it('refuses clearing the pick over message vectors alone', async () => {
    mocks.hasStoredChunkVectors.mockResolvedValue(false);

    await expect(refusedEmbeddingModelChange({ activeEmbeddingModelId: null })).resolves.toBe(
      'activeEmbeddingModelId'
    );
  });

  it('lets another pick through with nothing stored', async () => {
    mocks.hasStoredChunkVectors.mockResolvedValue(false);
    mocks.hasStoredVectors.mockResolvedValue(false);

    await expect(
      refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_new' })
    ).resolves.toBeNull();
  });

  it('treats the same pick as no change, and asks about no vectors', async () => {
    await expect(
      refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_old' })
    ).resolves.toBeNull();
    expect(mocks.hasStoredChunkVectors).not.toHaveBeenCalled();
    expect(mocks.hasStoredVectors).not.toHaveBeenCalled();
  });

  it('lets an install on the fallback chain pin the model it already embeds with', async () => {
    storedPick(null);
    mocks.currentEmbeddingModel.mockResolvedValue({
      modelId: 'text-embedding-3-small',
      provider: 'openai-compatible',
      dimensions: 1536,
      providerModelId: null,
    });
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue({
      modelId: 'text-embedding-3-small',
      dimensions: 1536,
    });

    await expect(
      refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_te3s' })
    ).resolves.toBeNull();
  });

  it('refuses a pick of an unknown row while vectors are stored', async () => {
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue(null);

    await expect(refusedEmbeddingModelChange({ activeEmbeddingModelId: 'pm_x' })).resolves.toBe(
      'activeEmbeddingModelId'
    );
  });

  describe('the legacy embeddings slot', () => {
    it('is held while nothing is picked and vectors are stored', async () => {
      storedPick(null);

      await expect(
        refusedEmbeddingModelChange({ defaultEmbeddingsModel: 'text-embedding-3-large' })
      ).resolves.toBe('defaultModels.embeddings');
    });

    it('is no change when it names the model already in effect', async () => {
      storedPick(null);

      await expect(
        refusedEmbeddingModelChange({ defaultEmbeddingsModel: 'text-embedding-3-small' })
      ).resolves.toBeNull();
      expect(mocks.hasStoredVectors).not.toHaveBeenCalled();
    });

    it('is not held while a model is picked: it changes nothing then', async () => {
      await expect(
        refusedEmbeddingModelChange({ defaultEmbeddingsModel: 'text-embedding-3-large' })
      ).resolves.toBeNull();
      expect(mocks.getOrchestrationSettings).not.toHaveBeenCalled();
    });

    it('is not held when the same save picks a model', async () => {
      storedPick(null);
      mocks.hasStoredChunkVectors.mockResolvedValue(false);

      await expect(
        refusedEmbeddingModelChange({
          activeEmbeddingModelId: 'pm_new',
          defaultEmbeddingsModel: 'text-embedding-3-large',
        })
      ).resolves.toBeNull();
      expect(mocks.getOrchestrationSettings).not.toHaveBeenCalled();
    });

    it('changes with nothing stored', async () => {
      storedPick(null);
      mocks.hasStoredVectors.mockResolvedValue(false);

      await expect(
        refusedEmbeddingModelChange({ defaultEmbeddingsModel: 'text-embedding-3-large' })
      ).resolves.toBeNull();
    });
  });
});
