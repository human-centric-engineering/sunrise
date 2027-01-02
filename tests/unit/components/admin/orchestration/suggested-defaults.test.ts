/**
 * Unit tests: saving a new provider's suggested defaults (t-1282)
 *
 * `fetch` is faked as the settings endpoint behaves: it refuses a PATCH that
 * carries an embeddings default while `refuseEmbeddings` is set, whole.
 * Pins: the three chat defaults are saved whatever becomes of the embeddings
 * one; embeddings are not sent once a model is picked; saved slots are kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { persistSuggestedDefaults } from '@/components/admin/orchestration/suggested-defaults';

const ROW = {
  slug: 'openai',
  suggestedDefaultChatModel: 'gpt-4o',
  suggestedRoutingModel: 'gpt-4o-mini',
  suggestedReasoningModel: 'o1',
  suggestedEmbeddingModel: 'text-embedding-3-small',
};
const CHAT_DEFAULTS = {
  chat: 'openai::gpt-4o',
  routing: 'openai::gpt-4o-mini',
  reasoning: 'openai::o1',
};

/** Fake settings endpoint; answers what it saved, and every slot it was sent. */
function settingsApi(
  settings: {
    defaultModelsStored?: Record<string, string>;
    activeEmbeddingModelId?: string | null;
  },
  { refuseEmbeddings = false, readOk = true } = {}
) {
  const saved: Record<string, string> = {};
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: { method?: string; body: string }) => {
      if (init?.method !== 'PATCH') {
        return { ok: readOk, json: async () => ({ success: true, data: settings }) };
      }
      const body = JSON.parse(init.body) as { defaultModels: Record<string, string> };
      sent.push(...Object.keys(body.defaultModels));
      if (refuseEmbeddings && 'embeddings' in body.defaultModels) return { ok: false };
      Object.assign(saved, body.defaultModels);
      return { ok: true };
    })
  );
  return { saved, sent };
}

afterEach(() => vi.unstubAllGlobals());

describe('persistSuggestedDefaults', () => {
  it('saves all four on a fresh install', async () => {
    const { saved } = settingsApi({ defaultModelsStored: {}, activeEmbeddingModelId: null });
    await persistSuggestedDefaults(ROW);
    expect(saved).toEqual({ ...CHAT_DEFAULTS, embeddings: 'text-embedding-3-small' });
  });

  it('leaves embeddings out once a model is picked, and saves the other three', async () => {
    const { saved, sent } = settingsApi(
      { defaultModelsStored: {}, activeEmbeddingModelId: 'pm_1' },
      { refuseEmbeddings: true }
    );
    await persistSuggestedDefaults(ROW);
    expect(saved).toEqual(CHAT_DEFAULTS);
    expect(sent).not.toContain('embeddings');
  });

  it('keeps the other three when the embeddings default is refused', async () => {
    const { saved, sent } = settingsApi({ defaultModelsStored: {} }, { refuseEmbeddings: true });
    await persistSuggestedDefaults(ROW);
    expect(sent).toContain('embeddings');
    expect(saved).toEqual(CHAT_DEFAULTS);
  });

  it('never sends a slot that is saved, and nothing when all are', async () => {
    const some = settingsApi({ defaultModelsStored: { chat: 'x', embeddings: 'y' } });
    await persistSuggestedDefaults(ROW);
    expect(some.sent.sort()).toEqual(['reasoning', 'routing']);

    const all = settingsApi({ defaultModelsStored: { ...CHAT_DEFAULTS, embeddings: 'y' } });
    await persistSuggestedDefaults(ROW);
    expect(all.sent).toEqual([]);
  });

  it('saves nothing when the settings cannot be read, and never throws', async () => {
    const { sent } = settingsApi({}, { readOk: false });
    await persistSuggestedDefaults(ROW);
    expect(sent).toEqual([]);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(persistSuggestedDefaults(ROW)).resolves.toBeUndefined();
  });
});
