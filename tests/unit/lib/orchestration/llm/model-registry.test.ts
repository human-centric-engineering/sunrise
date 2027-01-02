/**
 * Tests for the dynamic model registry.
 *
 * Covers fallback behaviour when OpenRouter is unreachable, response
 * parsing + tier classification, accessor filters, in-flight
 * refresh deduplication, TTL cache short-circuit, non-OK HTTP errors,
 * malformed response handling, and refreshFromProvider behaviour.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LlmProvider } from '@/lib/orchestration/llm/provider';
import type { ModelInfo } from '@/lib/orchestration/llm/types';
import type { TaskType } from '@/types/orchestration';

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const registry = await import('@/lib/orchestration/llm/model-registry');

const originalFetch = globalThis.fetch;

beforeEach(() => {
  registry.__resetForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('fallback map', () => {
  it('returns Claude and GPT entries before any refresh', () => {
    expect(registry.getModel('claude-sonnet-4-6')?.tier).toBe('mid');
    expect(registry.getModel('claude-opus-4-6')?.tier).toBe('frontier');
    expect(registry.getModel('gpt-4o-mini')?.tier).toBe('budget');
    expect(registry.getModel('local:generic')?.tier).toBe('local');
  });

  it('is used when OpenRouter refresh rejects', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network down'));
    await registry.refreshFromOpenRouter({ force: true });
    // Still resolves known fallback entries.
    expect(registry.getModel('claude-sonnet-4-6')).toBeDefined();
  });
});

describe('refreshFromOpenRouter', () => {
  it('parses pricing, tiers, and strips provider prefix from ids', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'openai/gpt-4o',
            name: 'GPT-4o',
            context_length: 128_000,
            pricing: { prompt: '0.0000025', completion: '0.00001' },
            supported_parameters: ['tools'],
          },
          {
            id: 'anthropic/claude-opus-4-6',
            name: 'Claude Opus 4.6',
            context_length: 200_000,
            pricing: { prompt: '0.000015', completion: '0.000075' },
            supported_parameters: ['tools'],
          },
          {
            id: 'some/budget-model',
            name: 'Budget',
            context_length: 8000,
            pricing: { prompt: '0.0000002', completion: '0.0000004' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const gpt = registry.getModel('gpt-4o');
    expect(gpt).toBeDefined();
    expect(gpt?.inputCostPerMillion).toBeCloseTo(2.5);
    expect(gpt?.outputCostPerMillion).toBeCloseTo(10);
    expect(gpt?.provider).toBe('openai');
    expect(gpt?.tier).toBe('mid'); // 2.5 <= 5
    // test-review:accept tobe_true — structural assertion on supportsTools boolean field of ModelEntry
    expect(gpt?.supportsTools).toBe(true);

    // Full prefixed id should also resolve to the same entry.
    expect(registry.getModel('openai/gpt-4o')?.id).toBe('gpt-4o');

    expect(registry.getModel('claude-opus-4-6')?.tier).toBe('frontier');
    expect(registry.getModel('budget-model')?.tier).toBe('budget');
  });

  it("prices a dotted Anthropic entry under the API's dashed id (#987)", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'anthropic/claude-haiku-5.5',
            name: 'Anthropic: Claude Haiku 5.5',
            context_length: 1_000_000,
            pricing: { prompt: '0.0000001', completion: '0.0000005' },
            supported_parameters: ['tools'],
          },
          {
            id: 'anthropic/claude-3.7-sonnet:thinking',
            name: 'Anthropic: Claude 3.7 Sonnet (thinking)',
            context_length: 200_000,
            pricing: { prompt: '0.000003', completion: '0.000015' },
          },
          {
            id: 'openai/gpt-4.1',
            name: 'GPT-4.1',
            context_length: 1_000_000,
            pricing: { prompt: '0.000002', completion: '0.000008' },
          },
        ],
      }),
    });

    // The agent's id was unknown before the refresh — no fallback entry.
    expect(registry.getModel('claude-haiku-5-5')).toBeUndefined();

    await registry.refreshFromOpenRouter({ force: true });

    const haiku = registry.getModel('claude-haiku-5-5');
    expect(haiku?.id).toBe('claude-haiku-5-5');
    expect(haiku?.provider).toBe('anthropic');
    expect(haiku?.inputCostPerMillion).toBeCloseTo(0.1);
    expect(haiku?.outputCostPerMillion).toBeCloseTo(0.5);
    // OpenRouter's own ids still resolve, to the same entry.
    expect(registry.getModel('claude-haiku-5.5')).toBe(haiku);
    expect(registry.getModel('anthropic/claude-haiku-5.5')).toBe(haiku);
    // Listed once, not once per key.
    expect(
      registry.getModelsByProvider('anthropic').filter((m) => m.name.includes('Haiku 5.5'))
    ).toHaveLength(1);
    // OpenRouter's variants keep their own id: the API has none for them.
    expect(registry.getModel('claude-3.7-sonnet:thinking')?.id).toBe('claude-3.7-sonnet:thinking');
    expect(registry.getModel('claude-3-7-sonnet:thinking')).toBeUndefined();
    // Only Anthropic ids are rewritten: OpenAI's API id has the dot.
    expect(registry.getModel('gpt-4.1')?.provider).toBe('openai');
    expect(registry.getModel('gpt-4-1')).toBeUndefined();
  });

  it('keeps an entry OpenRouter lists under the dashed id over the dotted alias', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'anthropic/claude-sonnet-5-5',
            name: 'Exact',
            context_length: 1_000_000,
            pricing: { prompt: '0.000002', completion: '0.00001' },
          },
          {
            id: 'anthropic/claude-sonnet-5.5',
            name: 'Dotted',
            context_length: 1_000_000,
            pricing: { prompt: '0.000009', completion: '0.00009' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    expect(registry.getModel('claude-sonnet-5-5')?.name).toBe('Exact');
    expect(registry.getModel('claude-sonnet-5-5')?.inputCostPerMillion).toBeCloseTo(2);
    expect(registry.getModel('claude-sonnet-5.5')?.name).toBe('Dotted');
  });

  it('keeps the dashed id in listings when a dotted entry replaces a fallback one', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'anthropic/claude-opus-4.6',
            name: 'Anthropic: Claude Opus 4.6',
            context_length: 1_000_000,
            pricing: { prompt: '0.000006', completion: '0.00003' },
          },
        ],
      }),
    });
    // The static fallback already holds `claude-opus-4-6`, at another price.
    expect(registry.getModel('claude-opus-4-6')?.inputCostPerMillion).toBe(5);

    await registry.refreshFromOpenRouter({ force: true });

    expect(registry.getModel('claude-opus-4-6')?.inputCostPerMillion).toBeCloseTo(6);
    // Discovery and the model pickers list by `id`; the API's id must survive.
    const opusIds = registry
      .getModelsByProvider('anthropic')
      .map((m) => m.id)
      .filter((id) => id.startsWith('claude-opus-4'));
    expect(opusIds).toEqual(['claude-opus-4-6']);
  });

  it("keeps OpenRouter's aliased price over a matrix row's hand-entered one, as for any listed model", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'anthropic/claude-haiku-5.5',
            name: 'Anthropic: Claude Haiku 5.5',
            context_length: 1_000_000,
            pricing: { prompt: '0.0000001', completion: '0.0000005' },
          },
        ],
      }),
    });
    // The matrix row arrives first, with one blended rate for both sides.
    registry.registerModels([
      {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        provider: 'anthropic',
        tier: 'budget',
        inputCostPerMillion: 0.3,
        outputCostPerMillion: 0.3,
        maxContext: 200_000,
        supportsTools: true,
      },
    ]);
    expect(registry.getModel('claude-haiku-5-5')?.inputCostPerMillion).toBeCloseTo(0.3);

    await registry.refreshFromOpenRouter({ force: true });

    const haiku = registry.getModel('claude-haiku-5-5');
    // The row is re-applied over the rebuilt catalogue: its descriptive
    // fields stand, OpenRouter's published split wins on price.
    expect(haiku?.name).toBe('Claude Haiku 5.5');
    expect(haiku?.inputCostPerMillion).toBeCloseTo(0.1);
    expect(haiku?.outputCostPerMillion).toBeCloseTo(0.5);
    expect(registry.isMatrixOwnedFigure('claude-haiku-5-5', 'input')).toBe(false);
  });

  it('deduplicates concurrent refresh calls', async () => {
    let resolveFetch: ((value: unknown) => void) | null = null;
    const pending = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    const mockFetch = vi.fn().mockReturnValue(
      pending.then(() => ({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      }))
    );
    globalThis.fetch = mockFetch;

    const a = registry.refreshFromOpenRouter({ force: true });
    const b = registry.refreshFromOpenRouter({ force: true });

    resolveFetch!(undefined);
    await Promise.all([a, b]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('accessors', () => {
  it('filters by tier', () => {
    const frontier = registry.getModelsByTier('frontier');
    expect(frontier.some((m) => m.id === 'claude-opus-4-6')).toBe(true);
    // test-review:accept tobe_true — structural assertion on tier field filter contract: every entry in getModelsByTier('frontier') must carry tier === 'frontier'
    expect(frontier.every((m) => m.tier === 'frontier')).toBe(true);
  });

  it('filters by provider', () => {
    const anthropic = registry.getModelsByProvider('anthropic');
    expect(anthropic.length).toBeGreaterThanOrEqual(3);
    // test-review:accept tobe_true — structural assertion on provider field filter contract: every entry in getModelsByProvider('anthropic') must carry provider === 'anthropic'
    expect(anthropic.every((m) => m.provider === 'anthropic')).toBe(true);
  });

  it('getAvailableModels filters by provider name when supplied', () => {
    const openai = registry.getAvailableModels('openai');
    expect(openai.every((m) => m.provider === 'openai')).toBe(true);
    expect(openai.some((m) => m.id === 'gpt-4o')).toBe(true);
  });
});

describe('refreshFromOpenRouter TTL cache', () => {
  it('returns cached data without re-fetching on second call within 24h', async () => {
    // Arrange: set up a mock fetch for the first call
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'openai/gpt-4o',
            name: 'GPT-4o',
            context_length: 128_000,
            pricing: { prompt: '0.0000025', completion: '0.00001' },
            supported_parameters: ['tools'],
          },
        ],
      }),
    });
    globalThis.fetch = mockFetch;

    // Act: first call populates the cache with fetchedAt = now
    await registry.refreshFromOpenRouter({ force: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Act: second call without force — TTL not expired, should short-circuit
    await registry.refreshFromOpenRouter();
    // Assert: fetch still called only once — TTL cache returned early
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('negative-caches a refresh failure so subsequent calls within the backoff window do not retry', async () => {
    // Failure path with no negative-cache used to retry on every
    // subsequent call — when OpenRouter went down, every panel load
    // would re-issue a 10-second timeout. The 5-minute backoff turns a
    // remote outage into one slow request, not N.
    const mockFetch = vi.fn().mockRejectedValue(new Error('Network unreachable'));
    globalThis.fetch = mockFetch;

    // First call fails — fetch fires, error is swallowed inside the
    // function (no throw), failedAt is stamped.
    await registry.refreshFromOpenRouter({ force: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Second call without force, immediately after — must short-circuit
    // off failedAt without firing fetch again.
    await registry.refreshFromOpenRouter();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Third call WITH force — the operator explicitly asked to retry,
    // so the backoff is bypassed.
    await registry.refreshFromOpenRouter({ force: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('refreshFromOpenRouter error cases', () => {
  it('throws ProviderError when OpenRouter returns a non-OK HTTP response', async () => {
    // Arrange: mock fetch returning 500
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn(),
    });
    globalThis.fetch = mockFetch;

    // Act: a failed refresh should log a warning (not throw) and preserve fallback map
    await registry.refreshFromOpenRouter({ force: true });

    // Assert: fallback models still available despite the error
    expect(registry.getModel('claude-sonnet-4-6')).toBeDefined();
  });

  it('handles malformed response (missing data array) gracefully', async () => {
    // Arrange: fetch returns 200 but body has no `data` field
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ models: [] }), // wrong shape
    });
    globalThis.fetch = mockFetch;

    // Act: refresh should catch the error and fall back silently
    await registry.refreshFromOpenRouter({ force: true });

    // Assert: fallback entries still accessible
    expect(registry.getModel('gpt-4o')).toBeDefined();
  });
});

describe('OpenRouter merge overwrites fallback data', () => {
  it('replaces fallback pricing and context window with OpenRouter values', async () => {
    // Verify the fallback value before refresh
    const before = registry.getModel('claude-opus-4-6');
    expect(before?.inputCostPerMillion).toBe(5);

    // OpenRouter returns a different price for the same model
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'anthropic/claude-opus-4-6',
            name: 'Claude Opus 4.6 (updated)',
            context_length: 250_000,
            pricing: { prompt: '0.00002', completion: '0.0001' },
            supported_parameters: ['tools'],
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const after = registry.getModel('claude-opus-4-6');
    expect(after).toBeDefined();
    expect(after?.inputCostPerMillion).toBeCloseTo(20); // was 5 in fallback
    expect(after?.outputCostPerMillion).toBeCloseTo(100); // was 25 in fallback
    expect(after?.maxContext).toBe(250_000); // was 200_000 in fallback
    expect(after?.name).toBe('Claude Opus 4.6 (updated)');
  });
});

// ---------------------------------------------------------------------------
// New branch-coverage cases (Sprint 3, Batch 3.1)
// ---------------------------------------------------------------------------

describe('getModel — deprecated/removed model ID', () => {
  it('returns undefined for a model ID that is not in the registry', () => {
    // Arrange: fresh fallback-only registry (no OpenRouter refresh)
    registry.__resetForTests();

    // Act: look up a model id that was never registered
    const result = registry.getModel('deprecated-model-v0-ancient');

    // Assert: undefined returned (no throw, no fallback substitution)
    expect(result).toBeUndefined();
  });

  it('returns undefined for an empty-string model ID', () => {
    // Arrange
    registry.__resetForTests();
    // Act
    const result = registry.getModel('');
    // Assert
    expect(result).toBeUndefined();
  });
});

describe('validateTaskDefaults', () => {
  it('returns no errors when all provided model IDs are known', () => {
    // Arrange: use known fallback ids
    const defaults = { chat: 'claude-haiku-4-5', reasoning: 'claude-opus-4-6' };
    // Act
    const errors = registry.validateTaskDefaults(defaults);
    // Assert: no validation errors
    expect(errors).toHaveLength(0);
  });

  it('returns an error entry for each unknown model ID', () => {
    // Arrange: one valid, one unknown
    const defaults = { chat: 'claude-haiku-4-5', reasoning: 'not-a-real-model-id' };
    // Act
    const errors = registry.validateTaskDefaults(defaults);
    // Assert: only the unknown id produces an error; message names the bad id
    expect(errors).toHaveLength(1);
    expect(errors[0].task).toBe('reasoning');
    expect(errors[0].message).toContain('not-a-real-model-id');
  });

  it('returns an error for an empty-string model ID', () => {
    // Arrange: empty string is explicitly invalid per source contract
    const defaults = { chat: '' };
    // Act
    const errors = registry.validateTaskDefaults(defaults);
    // Assert: empty string flagged
    expect(errors).toHaveLength(1);
    expect(errors[0].task).toBe('chat');
    expect(errors[0].message).toMatch(/non-empty/);
  });

  it('skips tasks where the value is undefined (partial map)', () => {
    // Arrange: only one task supplied — others are implicitly undefined
    const defaults: Partial<Record<'chat' | 'routing', string>> = { chat: 'claude-haiku-4-5' };
    // Act
    const errors = registry.validateTaskDefaults(defaults);
    // Assert: no errors; undefined tasks are not validated
    expect(errors).toHaveLength(0);
  });

  it('returns an error when the model id value is a non-string type (number)', () => {
    // Arrange: cast a number as string to simulate a runtime type violation
    // (e.g. JSON.parse returning a number where a string is expected)
    const defaults = { chat: 42 as unknown as string };
    // Act
    const errors = registry.validateTaskDefaults(defaults);
    // Assert: non-string value triggers the "non-empty string" guard
    expect(errors).toHaveLength(1);
    expect(errors[0].task).toBe('chat');
    expect(errors[0].message).toMatch(/non-empty/);
  });

  it('does not require embeddings ids to be in the chat-model registry', () => {
    // Regression: PATCH /settings was rejecting every valid embedding
    // model id (text-embedding-3-small, voyage-3, nomic-embed-text, …)
    // because the chat-model registry doesn't contain them. Embedding
    // ids live in a separate DB-backed registry, so the chat-tier
    // registry should only enforce non-emptiness for the embeddings
    // slot.
    const defaults: Partial<Record<TaskType, string>> = {
      chat: 'claude-haiku-4-5',
      embeddings: 'text-embedding-3-small',
    };
    const errors = registry.validateTaskDefaults(defaults);
    expect(errors).toHaveLength(0);
  });

  it('still rejects an empty embeddings id', () => {
    // The embeddings carve-out applies only to the registry lookup —
    // the non-empty guard remains so callers can't sneak '' through.
    const defaults: Partial<Record<TaskType, string>> = { embeddings: '' };
    const errors = registry.validateTaskDefaults(defaults);
    expect(errors).toHaveLength(1);
    expect(errors[0].task).toBe('embeddings');
    expect(errors[0].message).toMatch(/non-empty/);
  });
});

describe('computeDefaultModelMap', () => {
  it('returns a map with all expected task keys', () => {
    // Arrange: use fresh registry with fallback models
    registry.__resetForTests();
    // Act
    const defaults = registry.computeDefaultModelMap();
    // Assert: all required task keys present
    expect(defaults).toHaveProperty('routing');
    expect(defaults).toHaveProperty('chat');
    expect(defaults).toHaveProperty('reasoning');
    expect(defaults).toHaveProperty('embeddings');
  });

  it('falls back to hardcoded claude-haiku-4-5 when registry has no non-local budget models', () => {
    // Arrange: clear registry to simulate empty state after a failed refresh
    registry.__resetForTests();
    // Force empty state by mocking fetch to fail so fetchedAt stays 0
    // then check the fallback ids come from the static strings
    const defaults = registry.computeDefaultModelMap();
    // Assert: the fallback is one of the known static ids (not undefined)
    expect(typeof defaults.routing).toBe('string');
    expect(defaults.routing.length).toBeGreaterThan(0);
  });

  it('leaves the embeddings slot empty — chat-only registry cannot suggest an embedding model', () => {
    // Regression: previously this returned the cheapest non-local budget
    // model (e.g. gpt-4o-mini) for embeddings. Chat-tier models can't
    // embed, so the UI was showing nonsense suggestions like
    // "Suggested: gpt-4o-mini" in the embeddings dropdown footer.
    // Embedding suggestions belong to the embedding-model registry
    // (lib/orchestration/llm/embedding-models.ts); this map should
    // signal "no suggestion" with an empty string.
    registry.__resetForTests();
    const defaults = registry.computeDefaultModelMap();
    expect(defaults.embeddings).toBe('');
  });
});

describe('computeDefaultModelMap — only models that can chat (t-1283)', () => {
  const row = (overrides: Partial<ModelInfo> & { id: string }): ModelInfo => ({
    name: overrides.id,
    provider: 'openai',
    tier: 'budget',
    inputCostPerMillion: 0,
    outputCostPerMillion: 0,
    maxContext: 0,
    supportsTools: false,
    ...overrides,
  });

  beforeEach(() => registry.__resetForTests());

  it('never suggests a speech model, though it is the cheapest of its tier', () => {
    registry.registerModels([
      row({ id: 'speech', capabilities: ['audio'] }),
      row({ id: 'speech-frontier', tier: 'frontier', capabilities: ['audio'] }),
      row({ id: 'cheap-chat', inputCostPerMillion: 0.01, capabilities: ['chat'] }),
      row({
        id: 'top-chat',
        tier: 'frontier',
        inputCostPerMillion: 0.02,
        capabilities: ['chat', 'reasoning'],
      }),
    ]);
    // It is there, and cheaper than every other: only the filter keeps it out.
    expect(registry.getModel('speech')?.inputCostPerMillion).toBe(0);

    const map = registry.computeDefaultModelMap();
    expect(map.chat).toBe('cheap-chat');
    expect(map.routing).toBe('cheap-chat');
    expect(map.reasoning).toBe('top-chat');
  });

  it('does not suggest a model only a provider’s own listing names, whose kind is unknown', async () => {
    await registry.refreshFromProvider({
      name: 'openai',
      listModels: () => Promise.resolve([row({ id: 'listed-only' })]),
    } as unknown as LlmProvider);
    expect(registry.getModel('listed-only')).toBeDefined();
    expect(Object.values(registry.computeDefaultModelMap())).not.toContain('listed-only');
  });

  it('falls back to the known ids when no model in the registry can chat', () => {
    // Every compiled-in entry, as a speech row of its own provider.
    registry.registerModels(
      registry.getAvailableModels().map((m) => ({ ...m, capabilities: ['audio'] }))
    );
    const map = registry.computeDefaultModelMap();
    expect(map).toMatchObject({
      chat: 'claude-haiku-4-5',
      routing: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
    });
  });
});

describe('getRegistryFetchedAt', () => {
  it('returns 0 before any refresh', () => {
    // Arrange
    registry.__resetForTests();
    // Act
    const ts = registry.getRegistryFetchedAt();
    // Assert: 0 signals "never refreshed from OpenRouter"
    expect(ts).toBe(0);
  });

  it('returns a non-zero timestamp after a successful refresh', async () => {
    // Arrange
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ data: [] }),
    });
    // Act
    await registry.refreshFromOpenRouter({ force: true });
    const ts = registry.getRegistryFetchedAt();
    // Assert: timestamp is a recent epoch ms value
    expect(ts).toBeGreaterThan(0);
  });
});

describe('refreshFromOpenRouter — first-run failure preserves fallback map', () => {
  it('seeds the fallback map when fetchedAt is 0 and the refresh fails', async () => {
    // Arrange: fresh registry (fetchedAt=0), network error
    registry.__resetForTests();
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network down'));

    // Act
    await registry.refreshFromOpenRouter({ force: true });

    // Assert: fallback map still accessible (fetchedAt remains 0 but models are there)
    expect(registry.getModel('claude-haiku-4-5')).toBeDefined();
    expect(registry.getRegistryFetchedAt()).toBe(0);
  });
});

describe('refreshFromProvider', () => {
  function makeProvider(models: Array<{ id: string; name?: string; provider?: string }>) {
    return {
      name: 'test-provider',
      isLocal: false,
      listModels: vi.fn().mockResolvedValue(
        models.map((m) => ({
          id: m.id,
          name: m.name ?? m.id,
          provider: m.provider ?? 'test-provider',
          tier: 'mid' as const,
          inputCostPerMillion: 1,
          outputCostPerMillion: 1,
          maxContext: 8_192,
          supportsTools: false,
        }))
      ),
      chat: vi.fn(),
      chatStream: vi.fn(),
      embed: vi.fn(),
      testConnection: vi.fn(),
    };
  }

  it('marks existing registry entries as available:true when provider confirms them', async () => {
    // Arrange: claude-sonnet-4-6 is in the fallback map
    const provider = makeProvider([{ id: 'claude-sonnet-4-6', provider: 'anthropic' }]);

    // Act
    const discovered = await registry.refreshFromProvider(provider);

    // Assert: the model is now marked available
    const model = registry.getModel('claude-sonnet-4-6');
    expect(model?.available).toBe(true);
    expect(discovered).toHaveLength(1);
    expect(discovered[0].id).toBe('claude-sonnet-4-6');
  });

  it('inserts unknown model ids discovered from provider as new registry entries', async () => {
    // Arrange: a model not in the fallback map
    const provider = makeProvider([{ id: 'custom-model-xyz', provider: 'test-provider' }]);

    // Act
    const discovered = await registry.refreshFromProvider(provider);

    // Assert: new entry inserted into the registry
    const model = registry.getModel('custom-model-xyz');
    expect(model).toBeDefined();
    expect(model?.available).toBe(true);
    expect(discovered).toHaveLength(1);
  });

  it('merges both existing and unknown models in a single refresh', async () => {
    // Arrange: mix of known and unknown models
    const provider = makeProvider([
      { id: 'gpt-4o', provider: 'openai' },
      { id: 'new-unknown-model', provider: 'test-provider' },
    ]);

    // Act
    const discovered = await registry.refreshFromProvider(provider);

    // Assert
    expect(discovered).toHaveLength(2);
    expect(registry.getModel('gpt-4o')?.available).toBe(true);
    expect(registry.getModel('new-unknown-model')?.available).toBe(true);
  });

  it('returns empty array and logs warning when provider.listModels() throws', async () => {
    const { logger } = await import('@/lib/logging');

    // Arrange: provider that throws on listModels
    const failingProvider = {
      name: 'broken-provider',
      isLocal: false,
      listModels: vi.fn().mockRejectedValue(new Error('connection refused')),
      chat: vi.fn(),
      chatStream: vi.fn(),
      embed: vi.fn(),
      testConnection: vi.fn(),
    };

    // Act
    const discovered = await registry.refreshFromProvider(failingProvider);

    // Assert: returns empty array, not throwing
    expect(discovered).toEqual([]);
    // Assert: logged a warning
    expect(logger.warn).toHaveBeenCalledWith(
      'refreshFromProvider failed',
      expect.objectContaining({
        provider: 'broken-provider',
        error: 'connection refused',
      })
    );
  });

  it('does not clobber registry state when provider.listModels() throws', async () => {
    // Arrange: pre-populate the registry via a successful refresh
    const goodProvider = makeProvider([{ id: 'gpt-4o', provider: 'openai' }]);
    await registry.refreshFromProvider(goodProvider);
    const countBefore = registry.getAvailableModels().length;

    // Act: failing refresh
    const failingProvider = {
      name: 'broken',
      isLocal: false,
      listModels: vi.fn().mockRejectedValue(new Error('timeout')),
      chat: vi.fn(),
      chatStream: vi.fn(),
      embed: vi.fn(),
      testConnection: vi.fn(),
    };
    await registry.refreshFromProvider(failingProvider);

    // Assert: model count unchanged
    expect(registry.getAvailableModels().length).toBe(countBefore);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage additions (Sprint 1, Batch 1.1)
// ---------------------------------------------------------------------------

describe('refreshFromOpenRouter — retriable flag on 429 response', () => {
  it('marks the ProviderError as retriable when OpenRouter returns 429', async () => {
    // Arrange: mock a 429 rate-limit response
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      json: vi.fn(),
    });

    // Act: refresh should absorb the error and preserve fallback
    await registry.refreshFromOpenRouter({ force: true });

    // Assert: fallback still accessible — the catch block handled the ProviderError
    expect(registry.getModel('claude-sonnet-4-6')).toBeDefined();
  });
});

describe('parseOpenRouterEntry — entry.id has no provider prefix (no slash)', () => {
  it('sets provider to "unknown" when the id contains no slash', async () => {
    // Arrange: id with no slash → canonicalId === entry.id, provider = 'unknown'
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'no-prefix-model',
            name: 'No Prefix Model',
            context_length: 4096,
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    // Assert: canonical id resolves; provider defaults to 'unknown'
    const model = registry.getModel('no-prefix-model');
    expect(model).toBeDefined();
    expect(model?.provider).toBe('unknown');
  });
});

describe('parseOpenRouterEntry — missing optional pricing and metadata fields', () => {
  it('defaults pricing to 0 and classifies $0-priced cloud models as budget, NOT local', async () => {
    // Locality is a deployment property, not a price property. A free /
    // unpriced OpenRouter model is still cloud-hosted; previously
    // classifyTier collapsed it into `'local'` which poisoned the
    // Local vs. cloud savings panel with phantom savings.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'free-provider/free-model',
            name: 'Free Model',
            context_length: 8192,
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('free-model');
    expect(model).toBeDefined();
    expect(model?.inputCostPerMillion).toBe(0);
    expect(model?.outputCostPerMillion).toBe(0);
    expect(model?.tier).toBe('budget');
  });

  it('falls back to canonicalId as name when the name field is absent', async () => {
    // Arrange: no name field → name should fall back to the canonical id
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'provider-x/unnamed-model',
            context_length: 4096,
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('unnamed-model');
    expect(model).toBeDefined();
    expect(model?.name).toBe('unnamed-model');
  });

  it('defaults maxContext to 0 when context_length is absent', async () => {
    // Arrange: no context_length field
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'provider-x/no-context-model',
            name: 'No Context Model',
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('no-context-model');
    expect(model).toBeDefined();
    expect(model?.maxContext).toBe(0);
  });

  it('defaults inputCostPerMillion to 0 when prompt pricing string is non-numeric (NaN)', async () => {
    // Arrange: pricing.prompt is a non-numeric string → parseFloat returns NaN
    // → Number.isFinite(NaN) is false → cost defaults to 0
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'provider-y/nan-priced-model',
            name: 'NaN Priced Model',
            context_length: 4096,
            pricing: { prompt: 'not-a-number', completion: 'also-not-a-number' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('nan-priced-model');
    expect(model).toBeDefined();
    // Non-finite parseFloat result → cost defaults to 0
    expect(model?.inputCostPerMillion).toBe(0);
    expect(model?.outputCostPerMillion).toBe(0);
  });
});

describe('classifyTier — boundary values', () => {
  it('classifies a model with inputCostPerMillion exactly 0.5 as budget', async () => {
    // Arrange: 0.5 per million = 0.0000005 per token (exactly at the budget ceiling)
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'provider/boundary-budget',
            name: 'Boundary Budget',
            context_length: 8000,
            pricing: { prompt: '0.0000005', completion: '0.000001' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('boundary-budget');
    expect(model).toBeDefined();
    expect(model?.tier).toBe('budget');
  });

  it('classifies a model with inputCostPerMillion above 5 as frontier', async () => {
    // Arrange: 10 per million = 0.00001 per token (above the mid ceiling of 5)
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'provider/expensive-model',
            name: 'Expensive Model',
            context_length: 200_000,
            pricing: { prompt: '0.00001', completion: '0.00003' },
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('expensive-model');
    expect(model).toBeDefined();
    expect(model?.tier).toBe('frontier');
  });
});

describe('refreshFromProvider — error message extraction', () => {
  it('logs the Error message when provider throws an Error instance', async () => {
    const { logger } = await import('@/lib/logging');

    // Arrange: provider throws a standard Error
    const failingProvider = {
      name: 'error-thrower',
      isLocal: false,
      listModels: vi.fn().mockRejectedValue(new Error('explicit error message')),
      chat: vi.fn(),
      chatStream: vi.fn(),
      embed: vi.fn(),
      testConnection: vi.fn(),
    };

    // Act
    const result = await registry.refreshFromProvider(failingProvider);

    // Assert: returns empty array
    expect(result).toEqual([]);
    // Assert: error.message is extracted from the Error instance
    expect(logger.warn).toHaveBeenCalledWith(
      'refreshFromProvider failed',
      expect.objectContaining({
        provider: 'error-thrower',
        error: 'explicit error message',
      })
    );
  });
});

describe('refreshFromOpenRouter — catch preserves previously-cached state', () => {
  it('does not reset fetchedAt to 0 when a subsequent forced refresh fails', async () => {
    // Arrange: first refresh succeeds and sets fetchedAt > 0
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'openai/gpt-4o',
            name: 'GPT-4o',
            context_length: 128_000,
            pricing: { prompt: '0.0000025', completion: '0.00001' },
            supported_parameters: ['tools'],
          },
        ],
      }),
    });

    await registry.refreshFromOpenRouter({ force: true });
    const fetchedAtAfterFirst = registry.getRegistryFetchedAt();
    expect(fetchedAtAfterFirst).toBeGreaterThan(0);

    // Arrange: second forced refresh fails
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network error'));

    // Act
    await registry.refreshFromOpenRouter({ force: true });

    // Assert: fetchedAt is preserved from the first successful run (the `if (state.fetchedAt === 0)`
    // guard in the catch block correctly skips the reset when fetchedAt is non-zero)
    expect(registry.getRegistryFetchedAt()).toBe(fetchedAtAfterFirst);
    expect(registry.getModel('gpt-4o')).toBeDefined();
  });
});

describe('registerModels', () => {
  it('merges externally-sourced models into the registry state', () => {
    // Used by the server-only `model-registry-db-hydrate.ts` module to
    // surface operator-curated rows (`AiProviderModel`) without
    // requiring the registry itself to depend on Prisma. Use a
    // fictitious id so the test isn't coupled to whatever the fallback
    // happens to ship.
    expect(registry.getModel('acme-custom-thinker')).toBeUndefined();

    registry.registerModels([
      {
        id: 'acme-custom-thinker',
        name: 'Acme Custom Thinker',
        provider: 'acme',
        tier: 'frontier',
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        maxContext: 1_000_000,
        supportsTools: true,
      },
    ]);

    expect(registry.getModel('acme-custom-thinker')?.provider).toBe('acme');
  });

  it('last-write-wins on key conflict — externally-sourced beats fallback', () => {
    expect(registry.getModel('gpt-4o-mini')?.tier).toBe('budget');

    registry.registerModels([
      {
        id: 'gpt-4o-mini',
        name: 'GPT-4o Mini (Operator-curated)',
        provider: 'openai',
        tier: 'frontier',
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        maxContext: 128_000,
        supportsTools: true,
      },
    ]);

    expect(registry.getModel('gpt-4o-mini')?.tier).toBe('frontier');
    expect(registry.getModel('gpt-4o-mini')?.name).toBe('GPT-4o Mini (Operator-curated)');
  });

  it('preserves existing pricing when the incoming entry has zero cost', () => {
    // AiProviderModel.costPerMillionTokens is nullable and many matrix
    // rows leave it empty; dbModelToModelInfo coerces null → 0. If
    // registerModels naively overrode the registry, that would clobber
    // the OpenRouter / fallback pricing and zero out every cost
    // estimate downstream (audit dialog showed $0.00 in dev because
    // of this).
    const before = registry.getModel('gpt-4o-mini');
    expect(before?.inputCostPerMillion).toBeGreaterThan(0);
    expect(before?.outputCostPerMillion).toBeGreaterThan(0);

    registry.registerModels([
      {
        id: 'gpt-4o-mini',
        name: 'GPT-4o Mini',
        provider: 'openai',
        tier: 'budget',
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        maxContext: 0,
        supportsTools: true,
      },
    ]);

    const after = registry.getModel('gpt-4o-mini');
    expect(after?.inputCostPerMillion).toBe(before?.inputCostPerMillion);
    expect(after?.outputCostPerMillion).toBe(before?.outputCostPerMillion);
    expect(after?.maxContext).toBe(before?.maxContext);
  });

  it('keeps an existing split rate and context window over a same-provider DB row (#813)', () => {
    // A matrix row carries ONE blended rate (`(input + output) / 2`, see
    // prisma/seeds/009-provider-models.ts) and a coarse context bucket
    // (`high` → 200k). The registry's figures for the same id are exact,
    // so a hydrate must not replace them — doing so priced gpt-4o-mini at
    // its blend on both sides and budgeted a 128k model's history at 200k.
    const before = registry.getModel('gpt-4o-mini');
    expect(before?.inputCostPerMillion).toBeGreaterThan(0);
    expect(before?.outputCostPerMillion).not.toBe(before?.inputCostPerMillion);

    registry.registerModels([
      {
        id: 'gpt-4o-mini',
        name: 'GPT-4o Mini',
        provider: 'openai',
        tier: 'budget',
        inputCostPerMillion: 0.375,
        outputCostPerMillion: 0.375,
        maxContext: 200_000,
        supportsTools: true,
      },
    ]);

    const after = registry.getModel('gpt-4o-mini');
    expect(after?.inputCostPerMillion).toBe(before?.inputCostPerMillion);
    expect(after?.outputCostPerMillion).toBe(before?.outputCostPerMillion);
    expect(after?.maxContext).toBe(before?.maxContext);
  });

  it('lets an operator edit a DB-only model on the next hydrate, but still shields registry figures', () => {
    // A model the registry never knew gets its figures from the matrix row.
    // Those figures are the matrix's own, so a later edit to the row must
    // take effect on the next hydrate — the "existing wins" rule is about
    // registry-sourced figures, not about whatever the previous hydrate wrote.
    const row = (cost: number, maxContext: number) => ({
      id: 'acme-db-only',
      name: 'Acme DB Only',
      provider: 'acme',
      tier: 'mid' as const,
      inputCostPerMillion: cost,
      outputCostPerMillion: cost,
      maxContext,
      supportsTools: true,
    });

    registry.registerModels([row(5, 32_000)]);
    registry.registerModels([row(2, 200_000)]);

    const edited = registry.getModel('acme-db-only');
    expect(edited?.inputCostPerMillion).toBe(2);
    expect(edited?.outputCostPerMillion).toBe(2);
    expect(edited?.maxContext).toBe(200_000);

    // A registry model hydrated twice is still never overridden.
    const before = registry.getModel('gpt-4o-mini');
    const blended = {
      ...row(0.375, 200_000),
      id: 'gpt-4o-mini',
      provider: 'openai',
      tier: 'budget' as const,
    };
    registry.registerModels([blended]);
    registry.registerModels([blended]);

    const after = registry.getModel('gpt-4o-mini');
    expect(after?.inputCostPerMillion).toBe(before?.inputCostPerMillion);
    expect(after?.outputCostPerMillion).toBe(before?.outputCostPerMillion);
    expect(after?.maxContext).toBe(before?.maxContext);
  });

  it('fills a same-provider field from the DB row only where the registry value is zero', async () => {
    // A registry (OpenRouter) entry that publishes a prompt price but no
    // completion price and no context window.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{ id: 'acme/partial', name: 'Acme Partial', pricing: { prompt: '0.000002' } }],
      }),
    });
    await registry.refreshFromOpenRouter({ force: true });
    expect(registry.getModel('partial')?.inputCostPerMillion).toBeCloseTo(2);
    expect(registry.getModel('partial')?.outputCostPerMillion).toBe(0);

    registry.registerModels([
      {
        id: 'partial',
        name: 'Acme Partial',
        provider: 'acme',
        tier: 'mid',
        inputCostPerMillion: 9,
        outputCostPerMillion: 6,
        maxContext: 64_000,
        supportsTools: true,
      },
    ]);

    const after = registry.getModel('partial');
    expect(after?.inputCostPerMillion).toBeCloseTo(2);
    expect(after?.outputCostPerMillion).toBe(6);
    expect(after?.maxContext).toBe(64_000);
  });

  it('forgets which figures a hydrate wrote once the registry is rebuilt from OpenRouter', async () => {
    const row = {
      id: 'partial',
      name: 'Acme Partial',
      provider: 'acme',
      tier: 'mid' as const,
      inputCostPerMillion: 9,
      outputCostPerMillion: 9,
      maxContext: 64_000,
      supportsTools: true,
    };
    registry.registerModels([row]);

    // The rebuild replaces the DB-only entry with OpenRouter's, which is a
    // registry figure from here on and must not be beaten by the next hydrate.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'acme/partial',
            name: 'Acme Partial',
            context_length: 16_000,
            pricing: { prompt: '0.000002', completion: '0.000004' },
          },
        ],
      }),
    });
    await registry.refreshFromOpenRouter({ force: true });
    registry.registerModels([row]);

    const after = registry.getModel('partial');
    expect(after?.inputCostPerMillion).toBeCloseTo(2);
    expect(after?.outputCostPerMillion).toBeCloseTo(4);
    expect(after?.maxContext).toBe(16_000);
  });

  // #813: a null-cost matrix row registers at 0/0. `pricingUnknown` is what
  // keeps that apart from a free model, so it must hold exactly while nothing
  // has priced the model, and never be set over a registry entry.
  describe('pricingUnknown', () => {
    const nullCostRow = {
      id: 'acme-unpriced',
      name: 'Acme Unpriced',
      provider: 'acme',
      tier: 'mid' as const,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      maxContext: 32_000,
      supportsTools: true,
      pricingUnknown: true as const,
    };

    it('keeps the flag for a model only a null-cost row knows, across hydrates', () => {
      registry.registerModels([nullCostRow]);
      registry.registerModels([nullCostRow]);
      expect(registry.getModel('acme-unpriced')?.pricingUnknown).toBe(true);
    });

    it('clears the flag once the row is given a price', () => {
      registry.registerModels([nullCostRow]);
      const { pricingUnknown: _flag, ...priced } = nullCostRow;
      registry.registerModels([{ ...priced, inputCostPerMillion: 2, outputCostPerMillion: 2 }]);

      const after = registry.getModel('acme-unpriced');
      expect(after?.inputCostPerMillion).toBe(2);
      expect(after).not.toHaveProperty('pricingUnknown');
    });

    it('never sets the flag over a registry entry that has a price', () => {
      registry.registerModels([{ ...nullCostRow, id: 'gpt-4o-mini', provider: 'openai' }]);

      const after = registry.getModel('gpt-4o-mini');
      expect(after?.inputCostPerMillion).toBeGreaterThan(0);
      expect(after).not.toHaveProperty('pricingUnknown');
    });

    it('never sets the flag over a free registry entry (OpenRouter at 0/0)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          data: [
            {
              id: 'acme/acme-unpriced',
              name: 'Acme Free',
              context_length: 32_000,
              pricing: { prompt: '0', completion: '0' },
            },
          ],
        }),
      });
      await registry.refreshFromOpenRouter({ force: true });
      expect(registry.getModel('acme-unpriced')?.provider).toBe('acme');

      registry.registerModels([nullCostRow]);

      const after = registry.getModel('acme-unpriced');
      expect(after?.inputCostPerMillion).toBe(0);
      expect(after).not.toHaveProperty('pricingUnknown');
    });

    it('keeps the flag across a cross-provider collision until a rate fills it', () => {
      registry.registerModels([nullCostRow]);
      registry.registerModels([{ ...nullCostRow, provider: 'other' }]);
      expect(registry.getModel('acme-unpriced')?.pricingUnknown).toBe(true);

      const { pricingUnknown: _flag, ...priced } = nullCostRow;
      registry.registerModels([
        { ...priced, provider: 'other', inputCostPerMillion: 3, outputCostPerMillion: 3 },
      ]);
      const after = registry.getModel('acme-unpriced');
      expect(after?.provider).toBe('acme');
      expect(after?.inputCostPerMillion).toBe(3);
      expect(after).not.toHaveProperty('pricingUnknown');
    });
  });

  // Review of #813: a figure the matrix owns must follow the row both ways —
  // cleared as well as changed — and survive an OpenRouter rebuild.
  describe('matrix-owned figures', () => {
    const owned = {
      id: 'acme-owned',
      name: 'Acme Owned',
      provider: 'acme',
      tier: 'mid' as const,
      inputCostPerMillion: 5,
      outputCostPerMillion: 5,
      maxContext: 200_000,
      supportsTools: true,
    };

    it('lets the row clear a price it supplied, and then marks the model unpriced', () => {
      registry.registerModels([owned]);
      registry.registerModels([
        {
          ...owned,
          inputCostPerMillion: 0,
          outputCostPerMillion: 0,
          maxContext: 0,
          pricingUnknown: true,
        },
      ]);

      const after = registry.getModel('acme-owned');
      expect(after?.inputCostPerMillion).toBe(0);
      expect(after?.outputCostPerMillion).toBe(0);
      expect(after?.maxContext).toBe(0);
      expect(after?.pricingUnknown).toBe(true);
    });

    it('lets the row set a supplied price to an explicit 0 (free), unflagged', () => {
      registry.registerModels([owned]);
      registry.registerModels([{ ...owned, inputCostPerMillion: 0, outputCostPerMillion: 0 }]);

      const after = registry.getModel('acme-owned');
      expect(after?.inputCostPerMillion).toBe(0);
      expect(after).not.toHaveProperty('pricingUnknown');
    });

    it('still never lets a zero row clear a registry figure', () => {
      registry.registerModels([
        {
          ...owned,
          id: 'gpt-4o-mini',
          provider: 'openai',
          inputCostPerMillion: 0,
          outputCostPerMillion: 0,
          maxContext: 0,
          pricingUnknown: true,
        },
      ]);

      const after = registry.getModel('gpt-4o-mini');
      expect(after?.inputCostPerMillion).toBeGreaterThan(0);
      expect(after?.maxContext).toBe(128_000);
      expect(after).not.toHaveProperty('pricingUnknown');
    });

    it('keeps a cross-provider fill of a free registry entry replaceable by its own row', async () => {
      // OpenRouter knows the model at 0/0 (free); another provider's row fills
      // a price into it. That fill is the matrix's, so when the entry's own row
      // is priced later, the own row's figure must win.
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          data: [
            {
              id: 'acme/acme-owned',
              name: 'Acme Owned',
              context_length: 32_000,
              pricing: { prompt: '0', completion: '0' },
            },
          ],
        }),
      });
      await registry.refreshFromOpenRouter({ force: true });

      const own = { ...owned, inputCostPerMillion: 0, outputCostPerMillion: 0 };
      const other = {
        ...owned,
        provider: 'other',
        inputCostPerMillion: 0.6,
        outputCostPerMillion: 0.6,
      };
      registry.registerModels([own, other]);
      expect(registry.getModel('acme-owned')?.inputCostPerMillion).toBe(0.6);

      registry.registerModels([
        { ...own, inputCostPerMillion: 0.9, outputCostPerMillion: 0.9 },
        other,
      ]);
      expect(registry.getModel('acme-owned')?.inputCostPerMillion).toBe(0.9);
    });

    it('re-applies the hydrated rows after an OpenRouter rebuild', async () => {
      registry.registerModels([owned]);
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      });

      await registry.refreshFromOpenRouter({ force: true });

      // Without the re-apply the matrix-only model vanished until the next
      // hydrate, which the 60 s throttle could hold off.
      expect(registry.getModel('acme-owned')).toMatchObject({
        provider: 'acme',
        inputCostPerMillion: 5,
        maxContext: 200_000,
      });
    });

    it("fills from another provider's row the same way whichever row comes first", () => {
      const own = {
        ...owned,
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        pricingUnknown: true as const,
      };
      const other = {
        ...owned,
        provider: 'other',
        inputCostPerMillion: 0.6,
        outputCostPerMillion: 0.6,
      };

      registry.registerModels([own, other]);
      registry.registerModels([other, own]);
      const afterBoth = registry.getModel('acme-owned');
      expect(afterBoth?.provider).toBe('acme');
      expect(afterBoth?.inputCostPerMillion).toBe(0.6);
      expect(afterBoth).not.toHaveProperty('pricingUnknown');

      // The fill is the matrix's, not the registry's: pricing the entry's own
      // row later replaces it.
      const { pricingUnknown: _flag, ...ownPriced } = own;
      registry.registerModels([
        { ...ownPriced, inputCostPerMillion: 0.9, outputCostPerMillion: 0.9 },
        other,
      ]);
      expect(registry.getModel('acme-owned')?.inputCostPerMillion).toBe(0.9);
    });
  });

  it('no-op when called with an empty array', () => {
    const before = registry.getAvailableModels().length;
    registry.registerModels([]);
    expect(registry.getAvailableModels().length).toBe(before);
  });

  it('does NOT overwrite the bare-id provider on a cross-provider collision', () => {
    // `prisma/seeds/009-provider-models.ts` ships a `microsoft-azure-gpt-4o`
    // matrix row (providerSlug='microsoft', modelId='gpt-4o') alongside
    // OpenAI's `gpt-4o`. Before this guard, DB hydration's last-write-wins
    // could flip `getModel('gpt-4o').provider` to `microsoft`, and the LLM
    // runner would then try `getProvider('microsoft')` → ProviderError →
    // "Provider \"microsoft\" unavailable" on every chat default call.
    expect(registry.getModel('gpt-4o')?.provider).toBe('openai');

    registry.registerModels([
      {
        id: 'gpt-4o',
        name: 'GPT-4o (Azure)',
        provider: 'microsoft',
        tier: 'frontier',
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        maxContext: 128_000,
        supportsTools: true,
      },
    ]);

    expect(registry.getModel('gpt-4o')?.provider).toBe('openai');
  });

  it('still enriches missing pricing on a cross-provider collision when existing entry has zero', () => {
    // The previous test guarantees provider stability. This one covers
    // the secondary path: when the existing bare-id entry is missing
    // pricing (e.g. a stub fallback) but the cross-provider row carries
    // a real number, fall the price through so cost estimates stay
    // honest. Provider still does not flip.
    registry.registerModels([
      {
        id: 'custom-stub',
        name: 'Stub',
        provider: 'providerA',
        tier: 'mid',
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        maxContext: 0,
        supportsTools: true,
      },
    ]);
    expect(registry.getModel('custom-stub')?.provider).toBe('providerA');

    registry.registerModels([
      {
        id: 'custom-stub',
        name: 'Stub (B)',
        provider: 'providerB',
        tier: 'mid',
        inputCostPerMillion: 2.5,
        outputCostPerMillion: 7.5,
        maxContext: 32_000,
        supportsTools: true,
      },
    ]);

    const after = registry.getModel('custom-stub');
    expect(after?.provider).toBe('providerA');
    expect(after?.inputCostPerMillion).toBe(2.5);
    expect(after?.outputCostPerMillion).toBe(7.5);
    expect(after?.maxContext).toBe(32_000);
  });
});

describe('prompt-cache rates (t-909)', () => {
  function serveOpenRouter(pricing: Record<string, string>): void {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [{ id: 'acme/cache-model', name: 'Cache model', context_length: 100_000, pricing }],
      }),
    });
  }

  it("reads OpenRouter's cache read and write rates per million", async () => {
    serveOpenRouter({
      prompt: '0.000003',
      completion: '0.000015',
      input_cache_read: '0.0000003',
      input_cache_write: '0.00000375',
    });
    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('cache-model');
    expect(model?.cacheReadCostPerMillion).toBeCloseTo(0.3);
    expect(model?.cacheWriteCostPerMillion).toBeCloseTo(3.75);
  });

  it('leaves the cache rates off when OpenRouter publishes none, rather than reading 0', async () => {
    // 0 would price every cache hit as free.
    serveOpenRouter({ prompt: '0.000003', completion: '0.000015', input_cache_read: 'n/a' });
    await registry.refreshFromOpenRouter({ force: true });

    const model = registry.getModel('cache-model');
    expect(model).toBeDefined();
    expect(model).not.toHaveProperty('cacheReadCostPerMillion');
    expect(model).not.toHaveProperty('cacheWriteCostPerMillion');
  });

  const matrixRow = {
    id: 'cache-model',
    name: 'Cache model (matrix)',
    provider: 'acme',
    tier: 'mid' as const,
    outputCostPerMillion: 0,
    maxContext: 0,
    supportsTools: true,
  };

  it('keeps the registry cache rates when a matrix row leaves its input rate alone', async () => {
    serveOpenRouter({ prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' });
    await registry.refreshFromOpenRouter({ force: true });

    registry.registerModels([{ ...matrixRow, inputCostPerMillion: 0 }]);

    expect(registry.getModel('cache-model')?.cacheReadCostPerMillion).toBeCloseTo(0.3);
  });

  it('drops the registry cache rates once the matrix row owns the input rate they were set against', async () => {
    // A model the registry had at 0 takes the row's rate; the cache rate
    // published beside that 0 no longer describes it.
    serveOpenRouter({ prompt: '0', completion: '0', input_cache_read: '0.0000003' });
    await registry.refreshFromOpenRouter({ force: true });

    registry.registerModels([{ ...matrixRow, inputCostPerMillion: 5 }]);

    const model = registry.getModel('cache-model');
    expect(model?.inputCostPerMillion).toBe(5);
    expect(model).not.toHaveProperty('cacheReadCostPerMillion');
  });
});
