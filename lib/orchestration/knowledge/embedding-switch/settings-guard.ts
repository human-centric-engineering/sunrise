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
 *     switch, so there is nothing for one to do; the save removes their
 *     vectors and the backfill embeds them again (`direct-change.ts`). A
 *     document the last switch left to embed counts as well as a stored
 *     vector: only that switch's own record would get it embedded. Clearing the
 *     pick, and any change while a switch runs, are held by message vectors
 *     too: no new model is named to re-embed them with, or the switch is about
 *     to name it.
 *   - `defaultModels.embeddings`, which the fallback chain embeds with while
 *     nothing is picked. Held only then, by any vector (an admin picks a model
 *     instead); with a pick it changes nothing.
 *
 * With no vector stored, both change as before.
 *
 * A third refusal is the settings endpoint's alone
 * (`embeddingsDefaultHasNoEffect`, t-1282): the legacy slot sent while a model
 * is picked. Nothing would change, so the save must not answer that it did. The
 * backup import does not ask it: a bundle carries the slot as it was stored.
 */

import { prisma } from '@/lib/db/client';
import {
  hasStoredChunkVectors,
  hasStoredVectors,
} from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import { currentEmbeddingModel } from '@/lib/orchestration/knowledge/embedding-switch/models';
import { RUNNING_STATES } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { getOrchestrationSettings, parseStoredDefaults } from '@/lib/orchestration/settings';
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

/**
 * Whether this save sets `defaultModels.embeddings` to a model that would not
 * be used: one is picked (after this save), and it is another. Sending the
 * value already stored is not a change, and naming the picked model is true,
 * so both go ahead.
 */
export async function embeddingsDefaultHasNoEffect(
  change: EmbeddingSettingsChange
): Promise<boolean> {
  if (change.defaultEmbeddingsModel === undefined) return false;
  const stored = await prisma.aiOrchestrationSettings.findUnique({
    where: { slug: 'global' },
    select: { activeEmbeddingModelId: true, defaultModels: true },
  });
  const pickAfter =
    change.activeEmbeddingModelId === undefined
      ? (stored?.activeEmbeddingModelId ?? null)
      : change.activeEmbeddingModelId;
  if (pickAfter === null) return false;
  if (parseStoredDefaults(stored?.defaultModels).embeddings === change.defaultEmbeddingsModel) {
    return false;
  }
  const picked = await prisma.aiProviderModel.findUnique({
    where: { id: pickAfter },
    select: { modelId: true },
  });
  return picked?.modelId !== change.defaultEmbeddingsModel;
}

/** Whether a stored vector holds this change of the pick; see the file header for which count. */
async function vectorsHoldPick(pickId: string | null): Promise<boolean> {
  if (pickId === null) return hasStoredVectors();
  const running = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: { in: [...RUNNING_STATES] } },
    select: { id: true },
  });
  if (running) return hasStoredVectors();
  if (await hasStoredChunkVectors()) return true;
  // With no model in use no switch can start, so holding the pick would leave
  // no way to choose a model at all.
  return (await currentEmbeddingModel()) !== null && (await lastSwitchLeftDocuments());
}

/** Whether the latest switch (cancelled ones aside) still has documents to embed, in any org. */
async function lastSwitchLeftDocuments(): Promise<boolean> {
  return runAsSystem('embedding model picked: did the last switch leave documents', async () => {
    const latest = await prisma.aiEmbeddingSwitch.findFirst({
      where: { state: { not: 'cancelled' } },
      orderBy: { startedAt: 'desc' },
      select: { failures: { select: { id: true }, take: 1 } },
    });
    return latest !== null && latest.failures.length > 0;
  });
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
