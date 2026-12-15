/**
 * "Vectors of another model exist and no switch is running" (§132 t-1253,
 * "Core: the guard asks about the model"): the state config health names.
 *
 * Search reads only rows of the model in use, so a mixed store never breaks a
 * query: rows of another model simply drop out of it. Nothing says so but
 * this. It answers true when a chunk or message vector of another model (or
 * width) is stored while no switch is running. Rows that record no model but
 * hold the width in use are search's (it reads them as the model in use) and
 * do not count. After a switch's cut-over, the message vectors of the old
 * model are the backfill's to remove, a batch at a time, so while the latest
 * switch is `done` only the chunks are asked about.
 *
 * Every org's vectors, so under the system scope. Presence only: a boolean.
 */

import { prisma } from '@/lib/db/client';
import { currentEmbeddingModel } from '@/lib/orchestration/knowledge/embedding-switch/models';
import { RUNNING_STATES } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { runAsSystem } from '@/lib/tenancy/context';

function ofAnotherModel(current: { modelId: string; dimensions: number }) {
  return {
    OR: [
      { embeddingModel: { not: current.modelId } },
      { embeddingModel: current.modelId, embeddingDimension: { not: current.dimensions } },
      { embeddingModel: null, embeddingDimension: { not: current.dimensions } },
    ],
  };
}

/** Whether vectors of a model other than the one in use are stored while no switch runs. */
export async function vectorsOfAnotherModelWithNoSwitch(): Promise<boolean> {
  return runAsSystem('embedding switch: are vectors of another model stored', async () => {
    const latest = await prisma.aiEmbeddingSwitch.findFirst({
      where: { state: { not: 'cancelled' } },
      orderBy: { startedAt: 'desc' },
      select: { state: true },
    });
    if (latest && RUNNING_STATES.some((s) => s === latest.state)) return false;
    const current = await currentEmbeddingModel();
    if (!current) return false;
    const where = ofAnotherModel(current);
    const chunk = await prisma.aiKnowledgeChunk.findFirst({ where, select: { id: true } });
    if (chunk) return true;
    if (latest?.state === 'done') return false;
    const message = await prisma.aiMessageEmbedding.findFirst({ where, select: { id: true } });
    return message !== null;
  });
}
