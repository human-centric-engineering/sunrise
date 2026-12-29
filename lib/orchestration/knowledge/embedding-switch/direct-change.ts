/**
 * A new pick saved on the settings while messages, and no document, hold
 * vectors (t-1256). `refusedEmbeddingModelChange` lets it through; this records
 * it as a switch that is already `done`, with no chunk to move.
 *
 * That record is what gets the old message vectors re-made: the
 * `embeddingBackfill` job removes the vectors of a finished switch's old model,
 * a batch at a time, and embeds those messages again. It keeps doing so, which
 * also catches a reply that was being embedded with the old model as the pick
 * changed. The settings card shows the same "after" notice as for any switch.
 *
 * Plan it before the save, so a model that cannot be used is refused before
 * anything changes, and record it in the save's own transaction, so a refused
 * save leaves no record.
 */

import { prisma } from '@/lib/db/client';
import {
  currentEmbeddingModel,
  resolveSwitchTarget,
  type CurrentEmbeddingModel,
  type EmbeddingSwitchTarget,
} from '@/lib/orchestration/knowledge/embedding-switch/models';
import { lockAgainstRunningSwitch } from '@/lib/orchestration/knowledge/embedding-switch/start';
import type { EmbeddingModelRef } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { runAsSystem } from '@/lib/tenancy/context';

/** `fromModelId` when the stored message vectors do not say which model made them. */
export const UNRECORDED_MODEL_ID = 'unrecorded';

export interface DirectEmbeddingChange {
  from: EmbeddingModelRef;
  target: EmbeddingSwitchTarget;
}

/**
 * What a save of this pick has to record, or null when nothing: the pick is
 * not a change of the model in use, or no message holds a vector. Refuses, as
 * a switch would, a model whose provider is not active or whose width no
 * search index serves (422): its vectors could not be made or searched.
 */
export async function planDirectEmbeddingChange(
  pickId: string | null | undefined
): Promise<DirectEmbeddingChange | null> {
  if (!pickId) return null;
  const [current, row] = await Promise.all([
    currentEmbeddingModel(),
    prisma.aiProviderModel.findUnique({
      where: { id: pickId },
      select: { modelId: true, providerSlug: true, dimensions: true },
    }),
  ]);
  if (!row || sameModel(current, row)) return null;
  const message = await runAsSystem('embedding model picked: is any message vector stored', () =>
    prisma.aiMessageEmbedding.findFirst({ select: { embeddingDimension: true } })
  );
  if (!message) return null;
  return {
    from: current ?? {
      modelId: UNRECORDED_MODEL_ID,
      provider: 'unknown',
      dimensions: message.embeddingDimension ?? 0,
    },
    target: await resolveSwitchTarget(
      { modelId: row.modelId, provider: row.providerSlug },
      current
    ),
  };
}

function sameModel(
  current: CurrentEmbeddingModel | null,
  row: { modelId: string; dimensions: number | null }
): boolean {
  return current?.modelId === row.modelId && current.dimensions === row.dimensions;
}

/** Record the change in the save's transaction. Refused (409) if a switch has started meanwhile. */
export async function recordDirectEmbeddingChange(
  tx: Pick<typeof prisma, '$executeRaw' | 'aiEmbeddingSwitch'>,
  { from, target }: DirectEmbeddingChange,
  actor: { userId: string | null }
): Promise<void> {
  await lockAgainstRunningSwitch(tx);
  const now = new Date();
  await tx.aiEmbeddingSwitch.create({
    data: {
      state: 'done',
      fromModelId: from.modelId,
      fromProvider: from.provider,
      fromDimensions: from.dimensions,
      toModelId: target.modelId,
      toProvider: target.provider,
      toDimensions: target.dimensions,
      toProviderModelId: target.providerModelId,
      estimatedChunks: 0,
      estimatedOrgs: 0,
      estimatedCostUsd: 0,
      local: target.isLocal,
      startedById: actor.userId,
      readyAt: now,
      switchedAt: now,
    },
  });
}
