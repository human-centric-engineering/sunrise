import { z } from 'zod';

import { API } from '@/lib/api/endpoints';
import { formatModelPin } from '@/lib/orchestration/llm/model-pin';

/** The model suggestions a detected provider carries (`GET /providers/detect`). */
export interface SuggestedDefaults {
  slug: string;
  suggestedDefaultChatModel: string | null;
  suggestedRoutingModel: string | null;
  suggestedReasoningModel: string | null;
  suggestedEmbeddingModel: string | null;
}

const settingsSchema = z.object({
  success: z.literal(true),
  data: z.object({
    defaultModelsStored: z.record(z.string(), z.string()).optional(),
    activeEmbeddingModelId: z.string().nullish(),
  }),
});

async function saveDefaults(defaultModels: Record<string, string>): Promise<void> {
  if (Object.keys(defaultModels).length === 0) return;
  await fetch(API.ADMIN.ORCHESTRATION.SETTINGS, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultModels }),
  });
}

/**
 * Save a newly configured provider's suggested models as defaults, for the
 * slots nobody has saved. Shared by the setup wizard and the detections banner.
 *
 * Reads `defaultModelsStored` (what was saved), not `defaultModels`, which
 * suggestions fill in, so its slots are never empty.
 *
 * The embeddings default is left out once an embedding model is picked: it
 * decides nothing then, and the API refuses it (t-1282). It is also saved in a
 * request of its own, so a refusal of it (vectors stored with no model picked,
 * or a pick made meanwhile) cannot take the other three with it.
 *
 * Never throws: an administrator can set the defaults by hand afterwards.
 */
export async function persistSuggestedDefaults(row: SuggestedDefaults): Promise<void> {
  try {
    const res = await fetch(API.ADMIN.ORCHESTRATION.SETTINGS, { credentials: 'include' });
    if (!res.ok) return;
    const parsed = settingsSchema.safeParse(await res.json());
    const stored = parsed.success ? (parsed.data.data.defaultModelsStored ?? {}) : {};
    const embeddingPicked = parsed.success && Boolean(parsed.data.data.activeEmbeddingModelId);

    // Model pins (§136 t-1068): each suggestion is this provider's model, so
    // the saved default names the provider. Embeddings name the id alone.
    const chatModels: Record<string, string> = {};
    if (row.suggestedDefaultChatModel && !stored.chat) {
      chatModels.chat = formatModelPin(row.slug, row.suggestedDefaultChatModel);
    }
    if (row.suggestedRoutingModel && !stored.routing) {
      chatModels.routing = formatModelPin(row.slug, row.suggestedRoutingModel);
    }
    if (row.suggestedReasoningModel && !stored.reasoning) {
      chatModels.reasoning = formatModelPin(row.slug, row.suggestedReasoningModel);
    }
    await saveDefaults(chatModels);

    if (row.suggestedEmbeddingModel && !stored.embeddings && !embeddingPicked) {
      await saveDefaults({ embeddings: row.suggestedEmbeddingModel });
    }
  } catch {
    // Non-blocking, as above.
  }
}
