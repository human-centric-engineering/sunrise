/**
 * A new embedding model picked on the settings while messages, and no
 * document, hold vectors (t-1256). `refusedEmbeddingModelChange` lets it
 * through; this has the messages re-embedded.
 *
 * Every message vector the new model did not make is removed in the save's own
 * transaction, whichever models made them, so a refused save removes nothing
 * and no old vector is searched after it. The `embeddingBackfill` job then
 * embeds those messages again. A reply being embedded with the old model as the
 * pick changes is not stored (`generateAndStoreEmbedding` checks the pick), so
 * the backfill takes that one up too.
 */

import { prisma } from '@/lib/db/client';
import {
  currentEmbeddingModel,
  resolveSwitchTarget,
} from '@/lib/orchestration/knowledge/embedding-switch/models';
import { runAsSystem } from '@/lib/tenancy/context';

/** The model a save changes to: the vectors it made are the ones to keep. */
export interface DirectEmbeddingChange {
  modelId: string;
  dimensions: number;
}

/**
 * The change this pick makes, or null when it makes none: the pick is the
 * one already saved or the model in use, or the save refuses the row. With message vectors stored,
 * refuses as a switch would (422) a model whose provider is not active or
 * whose width no search index serves: the messages could not be re-embedded.
 */
export async function planDirectEmbeddingChange(
  pickId: string | null | undefined
): Promise<DirectEmbeddingChange | null> {
  if (!pickId) return null;
  const stored = await prisma.aiOrchestrationSettings.findUnique({
    where: { slug: 'global' },
    select: { activeEmbeddingModelId: true },
  });
  // Saved again unchanged, whatever has become of the model since.
  if (stored?.activeEmbeddingModelId === pickId) return null;
  const [current, row] = await Promise.all([
    currentEmbeddingModel(),
    prisma.aiProviderModel.findUnique({
      where: { id: pickId },
      select: { modelId: true, providerSlug: true, dimensions: true },
    }),
  ]);
  if (!row || row.dimensions === null) return null;
  const { modelId, dimensions } = row;
  if (current?.modelId === modelId && current.dimensions === dimensions) return null;
  const message = await runAsSystem('embedding model picked: is any message vector stored', () =>
    prisma.aiMessageEmbedding.findFirst({ select: { id: true } })
  );
  if (message) await resolveSwitchTarget({ modelId, provider: row.providerSlug }, current);
  return { modelId, dimensions };
}

/**
 * Remove, in the save's transaction, every message vector the new model did not
 * make. Every org's, so the transaction must run under the system scope. Call it
 * after the pick is written: that write waits for a reply being stored with the
 * old model, so this sees it.
 */
export async function removeOtherModelsMessageVectors(
  tx: Pick<typeof prisma, 'aiMessageEmbedding'>,
  { modelId, dimensions }: DirectEmbeddingChange
): Promise<number> {
  const removed = await tx.aiMessageEmbedding.deleteMany({
    where: {
      // Null is named on its own: SQL's `<>` never matches it.
      OR: [
        { embeddingModel: null },
        { embeddingModel: { not: modelId } },
        { embeddingDimension: null },
        { embeddingDimension: { not: dimensions } },
      ],
    },
  });
  return removed.count;
}
