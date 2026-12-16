/**
 * Unit Tests: embedding with the switch's new model (§132 t-1252)
 *
 * Prisma and the provider manager are mocked. Pins: the call goes through
 * the provider manager for the model's provider row, as an explicit pick for
 * the `embeddings` task; the width is asked for where the vendor takes it;
 * the answer says whether the call was local and on the org's own key; and
 * each way the provider cannot embed is refused before or after the call.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  aiProviderConfig: { findFirst: vi.fn() },
  aiProviderModel: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockManager = vi.hoisted(() => ({ getProvider: vi.fn(), usesOrgOwnKey: vi.fn() }));
vi.mock('@/lib/orchestration/llm/provider-manager', () => mockManager);

import {
  callSwitchModel,
  embedWithSwitchModel,
} from '@/lib/orchestration/knowledge/embedding-switch/embed';
import { ProviderError } from '@/lib/orchestration/llm/provider';
import { currentPrivacyScope } from '@/lib/orchestration/privacy/scope';

const MODEL = {
  modelId: 'nomic-embed-text',
  provider: 'ollama',
  dimensions: 768,
  providerModelId: 'pm_nomic',
};

const embedMany = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({
    slug: 'ollama',
    providerType: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    isLocal: true,
  });
  mockPrisma.aiProviderModel.findUnique.mockResolvedValue({ schemaCompatible: false });
  embedMany.mockImplementation(async (texts: string[]) => ({
    embeddings: texts.map(() => [0.1, 0.2]),
    inputTokens: 7,
  }));
  mockManager.getProvider.mockResolvedValue({ embedMany });
  mockManager.usesOrgOwnKey.mockReturnValue(false);
});

describe('embedWithSwitchModel', () => {
  it('embeds through the provider row of the new model, as an explicit pick, in the operator’s privacy scope', async () => {
    let scope: string | undefined;
    embedMany.mockImplementation(async (texts: string[]) => {
      scope = currentPrivacyScope()?.scopeId;
      return { embeddings: texts.map(() => [1]), inputTokens: 7 };
    });

    const result = await embedWithSwitchModel(['a', 'b'], MODEL);

    expect(mockManager.getProvider).toHaveBeenCalledWith('ollama', {
      task: 'embeddings',
      source: 'explicit',
      primarySlug: null,
    });
    expect(embedMany).toHaveBeenCalledWith(['a', 'b'], { model: 'nomic-embed-text' });
    expect(scope).toContain('knowledge-embedding-switch');
    expect(result).toEqual({
      embeddings: [[1], [1]],
      inputTokens: 7,
      ownKey: false,
      isLocal: true,
      providerType: 'openai-compatible',
    });
  });

  it('asks for the width from a schema-compatible model, and says when the org’s own key was used', async () => {
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue({ schemaCompatible: true });
    mockManager.usesOrgOwnKey.mockReturnValue(true);

    const result = await embedWithSwitchModel(['a'], MODEL);

    expect(embedMany).toHaveBeenCalledWith(['a'], { model: 'nomic-embed-text', dimensions: 768 });
    expect(result.ownKey).toBe(true);
  });

  it('asks Voyage for the width, with no base URL needed', async () => {
    mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({
      slug: 'voyage',
      providerType: 'voyage',
      baseUrl: null,
      isLocal: false,
    });

    await embedWithSwitchModel(['a'], { ...MODEL, provider: 'voyage' });

    expect(embedMany).toHaveBeenCalledWith(['a'], { model: 'nomic-embed-text', dimensions: 768 });
  });

  it('estimates the tokens at four characters each, rounded up, when the provider reports none', async () => {
    embedMany.mockResolvedValue({ embeddings: [[1]], inputTokens: undefined });

    expect((await embedWithSwitchModel(['abcde'], MODEL)).inputTokens).toBe(2);
  });

  it('refuses a provider that is not active, before any call', async () => {
    mockPrisma.aiProviderConfig.findFirst.mockResolvedValue(null);

    await expect(embedWithSwitchModel(['a'], MODEL)).rejects.toThrow(
      'The provider "ollama" of "nomic-embed-text" is not an active provider.'
    );
    expect(mockManager.getProvider).not.toHaveBeenCalled();
  });

  it('refuses a provider with no base URL, before any call', async () => {
    mockPrisma.aiProviderConfig.findFirst.mockResolvedValue({
      slug: 'ollama',
      providerType: 'openai-compatible',
      baseUrl: null,
      isLocal: true,
    });

    await expect(embedWithSwitchModel(['a'], MODEL)).rejects.toThrow('has no base URL');
    expect(mockManager.getProvider).not.toHaveBeenCalled();
  });

  it('refuses a provider that cannot embed a batch', async () => {
    mockManager.getProvider.mockResolvedValue({});

    const err = await embedWithSwitchModel(['a'], MODEL).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('embedding_unsupported');
  });

  it('hands an answer of the wrong length back for the job to check after logging its cost', async () => {
    embedMany.mockResolvedValue({ embeddings: [[1]], inputTokens: 1 });

    await expect(embedWithSwitchModel(['a', 'b'], MODEL)).resolves.toMatchObject({
      embeddings: [[1]],
    });
  });
});

describe('callSwitchModel', () => {
  it.each(['query', 'document'] as const)(
    'passes inputType %s to the provider, with the model',
    async (inputType) => {
      await callSwitchModel(['a'], MODEL, inputType);

      expect(embedMany).toHaveBeenCalledWith(['a'], {
        model: 'nomic-embed-text',
        inputType,
      });
    }
  );

  it('sends no inputType when none is given, and the width with it where the vendor takes it', async () => {
    mockPrisma.aiProviderModel.findUnique.mockResolvedValue({ schemaCompatible: true });

    await callSwitchModel(['a'], MODEL);
    await callSwitchModel(['b'], MODEL, 'query');

    expect(embedMany).toHaveBeenNthCalledWith(1, ['a'], {
      model: 'nomic-embed-text',
      dimensions: 768,
    });
    expect(embedMany).toHaveBeenNthCalledWith(2, ['b'], {
      model: 'nomic-embed-text',
      dimensions: 768,
      inputType: 'query',
    });
  });

  it('runs in the caller’s privacy scope, not the operator’s', async () => {
    let scope: unknown = 'unset';
    embedMany.mockImplementation(async (texts: string[]) => {
      scope = currentPrivacyScope();
      return { embeddings: texts.map(() => [1]), inputTokens: 1 };
    });

    await callSwitchModel(['a'], MODEL, 'query');

    expect(scope).toBeUndefined();
    // The switch's own call enters the operator-content scope around the same call.
    await embedWithSwitchModel(['a'], MODEL);
    expect((scope as { scopeId: string }).scopeId).toContain('knowledge-embedding-switch');
  });

  it('answers the same shape as the switch’s call', async () => {
    mockManager.usesOrgOwnKey.mockReturnValue(true);

    await expect(callSwitchModel(['abcde'], MODEL, 'query')).resolves.toEqual({
      embeddings: [[0.1, 0.2]],
      inputTokens: 7,
      ownKey: true,
      isLocal: true,
      providerType: 'openai-compatible',
    });
  });

  it('refuses a provider that is not active, before any call', async () => {
    mockPrisma.aiProviderConfig.findFirst.mockResolvedValue(null);

    await expect(callSwitchModel(['a'], MODEL, 'query')).rejects.toThrow('not an active provider');
    expect(mockManager.getProvider).not.toHaveBeenCalled();
  });
});
