/**
 * Unit Tests: what a switch would cost, and whether any vector is stored
 * (§132 t-1252)
 *
 * Prisma is mocked; pricing is the real `calculateEmbeddingCost` (its table
 * names text-embedding-3-small at $0.02 a million tokens) with the registry's
 * DB hydration stubbed. Pins: every org's chunks are counted under the system
 * scope; the price is the new model's list price at four characters a token;
 * a local model is free; a model with no list price has no estimate (null),
 * not a zero.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  aiKnowledgeChunk: { findFirst: vi.fn() },
  aiMessageEmbedding: { findFirst: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));
vi.mock('@/lib/orchestration/llm/model-registry-db-hydrate', () => ({
  hydrateFromDb: vi.fn(async () => undefined),
}));

const mockModels = vi.hoisted(() => ({
  currentEmbeddingModel: vi.fn(),
  resolveSwitchTarget: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/models', () => mockModels);

import {
  countChunksToReembed,
  estimateEmbeddingSwitch,
  hasStoredChunkVectors,
  hasStoredVectors,
  priceReembedding,
} from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import type { EmbeddingSwitchTarget } from '@/lib/orchestration/knowledge/embedding-switch/models';
import { getTenantContext } from '@/lib/tenancy/context';

const TARGET: EmbeddingSwitchTarget = {
  modelId: 'text-embedding-3-small',
  provider: 'openai',
  dimensions: 768,
  providerModelId: 'pm_te3s',
  isLocal: false,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('countChunksToReembed', () => {
  it('counts every org’s chunks, orgs and characters under the system scope', async () => {
    let scope: unknown;
    mockPrisma.$queryRaw.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return [{ chunks: 12, orgs: 3, characters: 4000n }];
    });

    await expect(countChunksToReembed()).resolves.toEqual({
      chunks: 12,
      orgs: 3,
      characters: 4000,
    });
    expect(scope).toBe('system');
    const sql = (mockPrisma.$queryRaw.mock.calls[0][0] as string[]).join('?');
    expect(sql).toContain('count(DISTINCT COALESCE("orgId", \'\'))');
  });

  it('answers zeros for an empty answer', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);

    await expect(countChunksToReembed()).resolves.toEqual({ chunks: 0, orgs: 0, characters: 0 });
  });
});

describe('priceReembedding', () => {
  it('prices the text at the list price, four characters a token', async () => {
    // 4,000,000 characters → 1,000,000 tokens → $0.02.
    await expect(priceReembedding(TARGET, 4_000_000)).resolves.toEqual({
      estimatedCostUsd: 0.02,
      local: false,
    });
  });

  it('rounds tokens up', async () => {
    const priced = await priceReembedding(TARGET, 1);

    expect(priced.estimatedCostUsd).toBeCloseTo(0.02 / 1_000_000, 12);
  });

  it('answers a local model as free', async () => {
    await expect(priceReembedding({ ...TARGET, isLocal: true }, 4_000_000)).resolves.toEqual({
      estimatedCostUsd: 0,
      local: true,
    });
  });

  it('answers null, not zero, for a model with no list price', async () => {
    await expect(
      priceReembedding({ ...TARGET, modelId: 'nobody-prices-this-embed' }, 4_000_000)
    ).resolves.toEqual({ estimatedCostUsd: null, local: false });
  });
});

describe('estimateEmbeddingSwitch', () => {
  it('resolves the target against the model in use, then counts and prices', async () => {
    const current = { modelId: 'a', provider: 'p', dimensions: 1536, providerModelId: null };
    mockModels.currentEmbeddingModel.mockResolvedValue(current);
    mockModels.resolveSwitchTarget.mockResolvedValue(TARGET);
    mockPrisma.$queryRaw.mockResolvedValue([{ chunks: 5, orgs: 2, characters: 4_000_000n }]);

    await expect(estimateEmbeddingSwitch({ modelId: 'text-embedding-3-small' })).resolves.toEqual({
      chunks: 5,
      orgs: 2,
      estimatedCostUsd: 0.02,
      local: false,
    });
    expect(mockModels.resolveSwitchTarget).toHaveBeenCalledWith(
      { modelId: 'text-embedding-3-small' },
      current
    );
  });

  it('counts nothing when the target is refused', async () => {
    mockModels.currentEmbeddingModel.mockResolvedValue(null);
    mockModels.resolveSwitchTarget.mockRejectedValue(new Error('refused'));

    await expect(estimateEmbeddingSwitch({ modelId: 'x' })).rejects.toThrow('refused');
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('hasStoredChunkVectors', () => {
  it.each([
    [{ id: 'c' }, true],
    [null, false],
  ])('chunk %o → %s, whatever messages hold', async (chunk, expected) => {
    mockPrisma.aiKnowledgeChunk.findFirst.mockResolvedValue(chunk);

    await expect(hasStoredChunkVectors()).resolves.toBe(expected);
    expect(mockPrisma.aiMessageEmbedding.findFirst).not.toHaveBeenCalled();
  });
});

describe('hasStoredVectors', () => {
  it.each([
    [{ id: 'c' }, null, true],
    [null, { id: 'm' }, true],
    [null, null, false],
  ])('chunk %o, message %o → %s, read under the system scope', async (chunk, message, expected) => {
    const scopes: unknown[] = [];
    mockPrisma.aiKnowledgeChunk.findFirst.mockImplementation(async () => {
      scopes.push(getTenantContext()?.source);
      return chunk;
    });
    mockPrisma.aiMessageEmbedding.findFirst.mockResolvedValue(message);

    await expect(hasStoredVectors()).resolves.toBe(expected);
    expect(scopes).toEqual(['system']);
    expect(mockPrisma.aiKnowledgeChunk.findFirst).toHaveBeenCalledWith({
      where: { embeddingDimension: { not: null } },
      select: { id: true },
    });
  });
});
