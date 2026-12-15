/**
 * The settings endpoint's refusal of a direct change of the embedding model
 * while vectors are stored (§132 t-1252, "Core: the switch").
 *
 * Changed in settings, the model in use moves at once and every stored vector
 * of the old model drops out of search until it is re-embedded. With vectors
 * stored, that change goes through the switch instead. Two settings change the
 * model in use:
 *
 *   - `activeEmbeddingModelId`, the pick. Sending the same id again is not a
 *     change, and nor is picking the model already in use (an install on the
 *     fallback chain pinning the model it embeds with): the switch refuses
 *     that one as the model in use, so refusing it here too would leave no way
 *     to pin it.
 *   - `defaultModels.embeddings`, which the fallback chain embeds with while
 *     nothing is picked. Held only then; with a pick it changes nothing.
 *
 * With no vector stored, both change as before.
 */

import { prisma } from '@/lib/db/client';
import { hasStoredVectors } from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import { currentEmbeddingModel } from '@/lib/orchestration/knowledge/embedding-switch/models';
import { getOrchestrationSettings } from '@/lib/orchestration/settings';

/** What a settings save would change about the embedding model. */
export interface EmbeddingSettingsChange {
  activeEmbeddingModelId?: string | null;
  defaultEmbeddingsModel?: string;
}

/**
 * The field a save may not change while vectors are stored, or null when the
 * save may go ahead. At most two reads when the save does not touch the model.
 */
export async function refusedEmbeddingModelChange(
  change: EmbeddingSettingsChange
): Promise<'activeEmbeddingModelId' | 'defaultModels.embeddings' | null> {
  if (change.activeEmbeddingModelId === undefined && change.defaultEmbeddingsModel === undefined) {
    return null;
  }
  const stored = await prisma.aiOrchestrationSettings.findUnique({
    where: { slug: 'global' },
    select: { activeEmbeddingModelId: true },
  });
  const storedPick = stored?.activeEmbeddingModelId ?? null;

  if (change.activeEmbeddingModelId !== undefined && change.activeEmbeddingModelId !== storedPick) {
    if (!(await pickIsModelInUse(change.activeEmbeddingModelId)) && (await hasStoredVectors())) {
      return 'activeEmbeddingModelId';
    }
  }

  // The legacy slot decides the model only while nothing is picked, after
  // this save as before it.
  const pickAfter =
    change.activeEmbeddingModelId === undefined ? storedPick : change.activeEmbeddingModelId;
  if (change.defaultEmbeddingsModel !== undefined && pickAfter === null && storedPick === null) {
    const settings = await getOrchestrationSettings();
    if (
      settings.defaultModels.embeddings !== change.defaultEmbeddingsModel &&
      (await hasStoredVectors())
    ) {
      return 'defaultModels.embeddings';
    }
  }
  return null;
}

/** Whether picking this row would leave the model in use as it is: the same id at the same width. */
async function pickIsModelInUse(pickId: string | null): Promise<boolean> {
  if (pickId === null) return false;
  const [row, current] = await Promise.all([
    prisma.aiProviderModel.findUnique({
      where: { id: pickId },
      select: { modelId: true, dimensions: true },
    }),
    currentEmbeddingModel(),
  ]);
  return (
    !!row && !!current && row.modelId === current.modelId && row.dimensions === current.dimensions
  );
}
