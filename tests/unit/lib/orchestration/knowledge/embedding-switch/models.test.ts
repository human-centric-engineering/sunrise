/**
 * Unit Tests: which model is in use, and which a switch may go to (§132 t-1252)
 *
 * Prisma is mocked; the catalog read (`isEmbeddingWidthSupported`) is scripted
 * per width, with the width refusal's own error class real. Pins each refusal
 * a start or an estimate gives, in the order they apply, and what the GET's
 * candidates say about every active embedding model.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  aiOrchestrationSettings: { findUnique: vi.fn() },
  aiProviderModel: { findUnique: vi.fn(), findMany: vi.fn() },
  aiProviderConfig: { findMany: vi.fn(), findFirst: vi.fn() },
  aiKnowledgeChunk: { groupBy: vi.fn() },
  aiMessageEmbedding: { groupBy: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const supported = vi.hoisted(() => new Set<number>([768, 1024, 1536]));
vi.mock('@/lib/orchestration/knowledge/embedding-dimensions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/knowledge/embedding-dimensions')>()),
  isEmbeddingWidthSupported: vi.fn(async (w: number) => supported.has(w)),
}));

import {
  currentEmbeddingModel,
  listSwitchCandidates,
  resolveSwitchTarget,
  type CurrentEmbeddingModel,
} from '@/lib/orchestration/knowledge/embedding-switch/models';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { getTenantContext } from '@/lib/tenancy/context';

function row(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'pm_nomic',
    modelId: 'nomic-embed-text',
    providerSlug: 'ollama',
    dimensions: 768,
    capabilities: ['embedding'],
    isActive: true,
    ...over,
  };
}

const CURRENT: CurrentEmbeddingModel = {
  modelId: 'text-embedding-3-small',
  provider: 'openai',
  dimensions: 1536,
  providerModelId: 'pm_te3s',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.aiMessageEmbedding.groupBy.mockResolvedValue([]);
  supported.clear();
  [768, 1024, 1536].forEach((w) => supported.add(w));
  mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({ isLocal: true });
  mockPrisma.aiProviderConfig.findMany.mockResolvedValue([
    { slug: 'ollama', isLocal: true },
    { slug: 'ollama-gpu', isLocal: true },
    { slug: 'openai', isLocal: false },
  ]);
});

describe('currentEmbeddingModel', () => {
  it('answers the picked model when it is an active embedding row', async () => {
    mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue({
      activeEmbeddingModelId: 'pm_te3s',
    });
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue(
      row({
        id: 'pm_te3s',
        modelId: 'text-embedding-3-small',
        providerSlug: 'openai',
        dimensions: 1536,
      })
    );

    await expect(currentEmbeddingModel()).resolves.toEqual(CURRENT);
    expect(mockPrisma.aiKnowledgeChunk.groupBy).not.toHaveBeenCalled();
  });

  it('reads the model most chunks record, under the system scope, when the pick is unusable', async () => {
    mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue({
      activeEmbeddingModelId: 'pm_x',
    });
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue(row({ isActive: false }));
    let scope: unknown = 'unset';
    mockPrisma.aiKnowledgeChunk.groupBy.mockImplementation(async () => {
      scope = getTenantContext()?.source;
      return [
        { embeddingModel: 'voyage-3', embeddingProvider: 'voyage', embeddingDimension: 1536 },
      ];
    });

    await expect(currentEmbeddingModel()).resolves.toEqual({
      modelId: 'voyage-3',
      provider: 'voyage',
      dimensions: 1536,
      providerModelId: null,
    });
    expect(scope).toBe('system');
    expect(mockPrisma.aiKnowledgeChunk.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ take: 1, orderBy: { _count: { embeddingModel: 'desc' } } })
    );
  });

  it('answers null with nothing picked and nothing embedded', async () => {
    mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.aiKnowledgeChunk.groupBy.mockResolvedValue([]);

    await expect(currentEmbeddingModel()).resolves.toBeNull();
    expect(mockPrisma.aiProviderModel.findUnique).not.toHaveBeenCalled();
  });

  it('reads the model most message vectors record when no chunk is embedded', async () => {
    mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue(null);
    mockPrisma.aiKnowledgeChunk.groupBy.mockResolvedValue([]);
    mockPrisma.aiMessageEmbedding.groupBy.mockResolvedValue([
      { embeddingModel: 'voyage-3', embeddingProvider: 'voyage', embeddingDimension: 1024 },
    ]);

    await expect(currentEmbeddingModel()).resolves.toEqual({
      modelId: 'voyage-3',
      provider: 'voyage',
      dimensions: 1024,
      providerModelId: null,
    });
  });

  it('names an unknown provider when the vectors record none', async () => {
    mockPrisma.aiOrchestrationSettings.findUnique.mockResolvedValue({
      activeEmbeddingModelId: null,
    });
    mockPrisma.aiKnowledgeChunk.groupBy.mockResolvedValue([
      { embeddingModel: 'm', embeddingProvider: null, embeddingDimension: 768 },
    ]);

    await expect(currentEmbeddingModel()).resolves.toMatchObject({ provider: 'unknown' });
  });
});

describe('listSwitchCandidates', () => {
  it('says of every active embedding model whether a switch can go to it, and why not', async () => {
    supported.delete(1024);
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([
      row({
        id: 'pm_te3s',
        modelId: 'text-embedding-3-small',
        providerSlug: 'openai',
        dimensions: 1536,
      }),
      row(),
      row({ id: 'pm_gone', modelId: 'gone-embed', providerSlug: 'retired' }),
      row({ id: 'pm_1024', modelId: 'wide', providerSlug: 'openai', dimensions: 1024 }),
      row({ id: 'pm_nodims', modelId: 'no-dims', dimensions: null }),
    ]);

    const candidates = await listSwitchCandidates(CURRENT);

    expect(candidates.map((c) => [c.modelId, c.selectable])).toEqual([
      ['text-embedding-3-small', false],
      ['nomic-embed-text', true],
      ['gone-embed', false],
      ['wide', false],
    ]);
    expect(candidates[0].whyNot).toBe('This is the model in use.');
    expect(candidates[1]).toEqual({
      modelId: 'nomic-embed-text',
      provider: 'ollama',
      dimensions: 768,
      selectable: true,
      whyNot: null,
    });
    expect(candidates[2].whyNot).toContain('"retired" is not an active provider');
    expect(candidates[3].whyNot).toMatch(/^Cannot switch to it: .*1024-dimension/);
  });

  it('treats every model as selectable when nothing is in use', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([row()]);

    const [only] = await listSwitchCandidates(null);

    expect(only.selectable).toBe(true);
  });
});

describe('resolveSwitchTarget', () => {
  async function refusal(request: { modelId: string; provider?: string }) {
    try {
      await resolveSwitchTarget(request, CURRENT);
    } catch (err) {
      if (err instanceof EmbeddingSwitchError) return err;
      throw err;
    }
    throw new Error('expected a refusal');
  }

  it('answers the model a switch goes to, with its row and whether it is local', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([row()]);

    await expect(resolveSwitchTarget({ modelId: 'nomic-embed-text' }, CURRENT)).resolves.toEqual({
      modelId: 'nomic-embed-text',
      provider: 'ollama',
      dimensions: 768,
      providerModelId: 'pm_nomic',
      isLocal: true,
    });
    expect(mockPrisma.aiProviderModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { modelId: 'nomic-embed-text' } })
    );
  });

  it('narrows to the provider named', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([row()]);

    await resolveSwitchTarget({ modelId: 'nomic-embed-text', provider: 'ollama' }, CURRENT);

    expect(mockPrisma.aiProviderModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { modelId: 'nomic-embed-text', providerSlug: 'ollama' } })
    );
  });

  it.each([
    ['no row', []],
    ['an inactive row', [row({ isActive: false })]],
    ['a chat-only row', [row({ capabilities: ['chat'] })]],
    ['a row with no width', [row({ dimensions: null })]],
  ])('refuses %s as not an active embedding model', async (_, rows) => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue(rows);

    const err = await refusal({ modelId: 'nomic-embed-text' });

    expect(err.code).toBe('MODEL_NOT_ACTIVE');
    expect(err.status).toBe(422);
    expect(err.message).toContain('is not an active embedding model');
  });

  it('refuses a model whose provider is not active', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([row()]);
    mockPrisma.aiProviderConfig.findFirst.mockResolvedValue(null);

    const err = await refusal({ modelId: 'nomic-embed-text' });

    expect(err.code).toBe('MODEL_NOT_ACTIVE');
    expect(err.message).toContain('its provider "ollama" is not an active provider');
  });

  it('asks for the provider when more than one offers the model', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([
      row(),
      row({ id: 'pm_2', providerSlug: 'ollama-gpu' }),
    ]);

    const err = await refusal({ modelId: 'nomic-embed-text' });

    expect(err.code).toBe('MODEL_AMBIGUOUS');
    expect(err.details).toEqual({
      modelId: 'nomic-embed-text',
      providers: ['ollama', 'ollama-gpu'],
    });
  });

  it('does not count a row whose provider is not active as another offer of the model', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([
      row(),
      row({ id: 'pm_old', providerSlug: 'retired' }),
    ]);

    await expect(
      resolveSwitchTarget({ modelId: 'nomic-embed-text' }, CURRENT)
    ).resolves.toMatchObject({ providerModelId: 'pm_nomic' });
  });

  it('refuses the model in use, by its row or by the same id at the same width', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([
      row({
        id: 'pm_other_row',
        modelId: 'text-embedding-3-small',
        providerSlug: 'azure',
        dimensions: 1536,
      }),
    ]);

    const err = await refusal({ modelId: 'text-embedding-3-small' });

    expect(err.code).toBe('MODEL_IN_USE');
    expect(err.message).toBe(
      '"text-embedding-3-small" is the model in use. A switch goes to another model.'
    );
  });

  it('lets the same id at another width through: it makes other vectors', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([
      row({
        id: 'pm_te3s_768',
        modelId: 'text-embedding-3-small',
        providerSlug: 'openai',
        dimensions: 768,
      }),
    ]);

    await expect(
      resolveSwitchTarget({ modelId: 'text-embedding-3-small' }, CURRENT)
    ).resolves.toMatchObject({ dimensions: 768 });
  });

  it('refuses a width no index serves, naming the width and the recipe', async () => {
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([row({ dimensions: 384 })]);

    const err = await refusal({ modelId: 'nomic-embed-text' });

    expect(err.code).toBe('EMBEDDING_WIDTH_NOT_INDEXED');
    expect(err.message).toMatch(
      /^Cannot switch to it: .*384-dimension.*Adding an index for another width/
    );
  });

  it('gives the in-use refusal before the width one', async () => {
    supported.delete(1536);
    mockPrisma.aiProviderModel.findMany.mockResolvedValue([
      row({ id: 'pm_te3s', modelId: 'text-embedding-3-small', dimensions: 1536 }),
    ]);

    expect((await refusal({ modelId: 'text-embedding-3-small' })).code).toBe('MODEL_IN_USE');
  });
});
