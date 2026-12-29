/**
 * A new embedding model picked on the settings while messages, and no
 * document, hold vectors (t-1256). `refusedEmbeddingModelChange` lets it
 * through; this has the messages re-embedded.
 *
 * Every message vector the new model did not make is removed in the save's own
 * transaction, whichever models made them, so no old vector is searched after
 * it and a refused save removes nothing (or, on an install with thousands of
 * them, leaves some to be embedded again: `clearMessageVectorsAhead`). The `embeddingBackfill` job then
 * embeds those messages again. A reply being embedded with the old model as the
 * pick changes is not stored (`generateAndStoreEmbedding` checks the pick), so
 * the backfill takes that one up too.
 */

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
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

/** The vectors the new model did not make. Null is named on its own: SQL's `<>` never matches it. */
function madeByAnotherModel({ modelId, dimensions }: DirectEmbeddingChange) {
  return {
    OR: [
      { embeddingModel: null },
      { embeddingModel: { not: modelId } },
      { embeddingDimension: null },
      { embeddingDimension: { not: dimensions } },
    ],
  };
}

/** The most vectors the save's own transaction removes; about a second's work. */
export const MAX_REMOVED_IN_SAVE = 5_000;

/**
 * Before the save: with more than {@link MAX_REMOVED_IN_SAVE} vectors to
 * remove, take them down to that, a batch at a time. Removing them all in the
 * save would outlast its transaction on a large install (200,000 took 40 s),
 * with every reply being stored waiting on it. Cut short, the model is
 * unchanged and saving again carries on from here; the backfill meanwhile
 * re-embeds with the old one.
 */
export async function clearMessageVectorsAhead(change: DirectEmbeddingChange): Promise<void> {
  const where = madeByAnotherModel(change);
  await runAsSystem(
    'embedding model picked: clear most message vectors, in every org',
    async () => {
      let left = await prisma.aiMessageEmbedding.count({ where });
      while (left > MAX_REMOVED_IN_SAVE) {
        const { count } = await prisma.aiMessageEmbedding.deleteMany({
          where,
          limit: MAX_REMOVED_IN_SAVE,
        });
        if (count === 0) return;
        left -= count;
      }
    }
  );
}

/**
 * Remove, in the save's transaction, every message vector the new model did not
 * make. Every org's, so the transaction must run under the system scope. Call it
 * after the pick is written: that write waits for a reply being stored with the
 * old model, so this sees it.
 */
export async function removeOtherModelsMessageVectors(
  tx: Pick<typeof prisma, 'aiMessageEmbedding'>,
  change: DirectEmbeddingChange
): Promise<number> {
  const removed = await tx.aiMessageEmbedding.deleteMany({ where: madeByAnotherModel(change) });
  return removed.count;
}

/**
 * After the save: let the backfill try every reply at once, whatever wait it
 * earned failing under the old model (up to a week, t-1016), as
 * `embeddings:reset` does. Best effort: the model has changed either way.
 */
export async function forgetMessageEmbeddingFailures(): Promise<void> {
  try {
    await runAsSystem('embedding model picked: retry every org’s failed replies now', () =>
      prisma.aiMessage.updateMany({
        where: { OR: [{ embeddingRetryAt: { not: null } }, { embeddingFailures: { not: 0 } }] },
        data: { embeddingRetryAt: null, embeddingFailures: 0 },
      })
    );
  } catch (err) {
    logger.warn('Replies that failed to embed keep their wait after the model change', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
