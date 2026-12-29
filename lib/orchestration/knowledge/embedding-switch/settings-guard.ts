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
 *     to pin it. Picking another model is held by document vectors only
 *     (owner ruling 2026-12-29, t-1256): messages are never re-embedded by a
 *     switch, so there is nothing for one to do. Their old vectors go with the
 *     change ({@link removeMessageVectorsForNewPick}). Clearing the pick, and
 *     any change while a switch runs, are held by message vectors too: no new
 *     model is named to re-embed them with, or the switch is about to name it.
 *   - `defaultModels.embeddings`, which the fallback chain embeds with while
 *     nothing is picked. Held only then, by any vector (an admin picks a model
 *     instead); with a pick it changes nothing.
 *
 * With no vector stored, both change as before.
 */

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import {
  hasStoredChunkVectors,
  hasStoredVectors,
} from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import { currentEmbeddingModel } from '@/lib/orchestration/knowledge/embedding-switch/models';
import { RUNNING_STATES } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { getOrchestrationSettings } from '@/lib/orchestration/settings';
import { runAsSystem } from '@/lib/tenancy/context';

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
    if (
      !(await pickIsModelInUse(change.activeEmbeddingModelId)) &&
      (await vectorsHoldPick(change.activeEmbeddingModelId))
    ) {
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

/** Whether a stored vector holds this change of the pick; see the file header for which count. */
async function vectorsHoldPick(pickId: string | null): Promise<boolean> {
  if (pickId === null) return hasStoredVectors();
  const running = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: { in: [...RUNNING_STATES] } },
    select: { id: true },
  });
  return running ? hasStoredVectors() : hasStoredChunkVectors();
}

/**
 * Remove every message vector a new pick did not make, in every org, so the
 * message backfill re-embeds those messages with it. Left in place they would
 * stay out of conversation search for good (the backfill embeds only messages
 * with no vector, and `removeSwitchedOutMessageEmbeddings` follows a switch),
 * and one recording no model would be read as the new model's.
 *
 * Call it once {@link refusedEmbeddingModelChange} has let the save through,
 * and BEFORE saving: should the save then fail, the messages are re-embedded
 * with the model still in use, where a removal that failed after the save
 * would leave the old vectors behind. Does nothing for a save that does not
 * change the model. Returns how many it removed.
 */
export async function removeMessageVectorsForNewPick(
  pickId: string | null | undefined
): Promise<number> {
  if (!pickId) return 0;
  const [stored, row] = await Promise.all([
    prisma.aiOrchestrationSettings.findUnique({
      where: { slug: 'global' },
      select: { activeEmbeddingModelId: true },
    }),
    prisma.aiProviderModel.findUnique({
      where: { id: pickId },
      select: { modelId: true, dimensions: true },
    }),
  ]);
  // No such row, or one with no width: the save is refused, or the embedder
  // does not use it.
  if (stored?.activeEmbeddingModelId === pickId || !row || row.dimensions === null) return 0;
  if (await pickIsModelInUse(pickId)) return 0;
  const { modelId, dimensions } = row;
  const removed = await runAsSystem(
    'embedding model picked: remove other models’ message vectors',
    () =>
      prisma.aiMessageEmbedding.deleteMany({
        where: {
          // Null is named on its own: SQL's `<>` never matches it.
          OR: [
            { embeddingModel: null },
            { embeddingModel: { not: modelId } },
            { embeddingDimension: null },
            { embeddingDimension: { not: dimensions } },
          ],
        },
      })
  );
  if (removed.count > 0) {
    logger.info('Removed message embeddings of the model picked away from', {
      removed: removed.count,
      toModelId: modelId,
    });
  }
  return removed.count;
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
