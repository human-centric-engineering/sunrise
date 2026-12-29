/**
 * The models whose message vectors the message backfill still has to remove
 * (§132 t-1253, t-1256): every model a finished switch went from, not only the
 * latest one's. Messages are re-embedded slowly (25 per org per run), so an
 * install that changes model twice can still hold vectors of the first. The
 * model in use is never among them, though a switch may once have left it.
 */

import { prisma } from '@/lib/db/client';

export interface SwitchedOutModel {
  embeddingModel: string;
  embeddingDimension: number;
}

/** @param inUse the model the latest finished switch went to. */
export async function switchedOutModels(inUse: {
  toModelId: string;
  toDimensions: number;
}): Promise<SwitchedOutModel[]> {
  const finished = await prisma.aiEmbeddingSwitch.findMany({
    where: { state: 'done' },
    select: { fromModelId: true, fromDimensions: true },
    distinct: ['fromModelId', 'fromDimensions'],
  });
  return finished
    .filter((s) => s.fromModelId !== inUse.toModelId || s.fromDimensions !== inUse.toDimensions)
    .map((s) => ({ embeddingModel: s.fromModelId, embeddingDimension: s.fromDimensions }));
}
