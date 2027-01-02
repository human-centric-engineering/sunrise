/**
 * What a switch would cost, before it starts (§132 t-1252).
 *
 * Every chunk of every org is re-embedded, so the estimate counts them all
 * and prices their text at the new model's list price (ruling 7): about four
 * characters a token, the embedder's own rule for a provider that reports no
 * usage, rounded up. A local model is free. A model with no list price has no
 * estimate (`estimatedCostUsd: null`), not a zero: the screen says it is not
 * known rather than "free".
 */

import { prisma } from '@/lib/db/client';
import { calculateEmbeddingCost } from '@/lib/orchestration/llm/cost-tracker';
import { hydrateFromDb as hydrateModelRegistryFromDb } from '@/lib/orchestration/llm/model-registry-db-hydrate';
import {
  currentEmbeddingModel,
  resolveSwitchTarget,
  type EmbeddingSwitchTarget,
} from '@/lib/orchestration/knowledge/embedding-switch/models';
import type { EmbeddingSwitchEstimate } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { runAsSystem } from '@/lib/tenancy/context';

/** Characters per token, as the embedder estimates a provider's unreported usage. */
const CHARS_PER_TOKEN = 4;

/** Every chunk of every org, its text's length, and how many orgs (the no-org group counts as one). */
export async function countChunksToReembed(): Promise<{
  chunks: number;
  orgs: number;
  characters: number;
}> {
  const rows = await runAsSystem(
    'embedding switch: count every org’s chunks to re-embed',
    () =>
      prisma.$queryRaw<Array<{ chunks: number; orgs: number; characters: bigint }>>`
      SELECT count(*)::int AS chunks,
             count(DISTINCT COALESCE("orgId", ''))::int AS orgs,
             COALESCE(sum(length(content)), 0)::bigint AS characters
        FROM ai_knowledge_chunk
    `
  );
  const row = rows[0];
  return {
    chunks: row?.chunks ?? 0,
    orgs: row?.orgs ?? 0,
    characters: Number(row?.characters ?? 0n),
  };
}

/** Price re-embedding `characters` of text with `target`. */
export async function priceReembedding(
  target: EmbeddingSwitchTarget,
  characters: number
): Promise<{ estimatedCostUsd: number | null; local: boolean }> {
  // So a model an operator added to the matrix is priced by its row.
  await hydrateModelRegistryFromDb();
  const tokens = Math.ceil(characters / CHARS_PER_TOKEN);
  const cost = calculateEmbeddingCost(target.modelId, tokens);
  if (target.isLocal || cost.isLocal) return { estimatedCostUsd: 0, local: true };
  if (cost.unpriced) return { estimatedCostUsd: null, local: false };
  return { estimatedCostUsd: cost.totalCostUsd, local: false };
}

/**
 * `POST .../switch/estimate`: refused for a model a switch could not go to,
 * with the same refusals as a start.
 */
export async function estimateEmbeddingSwitch(request: {
  modelId: string;
  provider?: string;
}): Promise<EmbeddingSwitchEstimate> {
  const target = await resolveSwitchTarget(request, await currentEmbeddingModel());
  const counted = await countChunksToReembed();
  const priced = await priceReembedding(target, counted.characters);
  return { chunks: counted.chunks, orgs: counted.orgs, ...priced };
}

/** Whether any document chunk holds a vector, in any org. */
export async function hasStoredChunkVectors(): Promise<boolean> {
  const chunk = await runAsSystem('embedding switch: is any chunk vector stored, in any org', () =>
    prisma.aiKnowledgeChunk.findFirst({
      where: { embeddingDimension: { not: null } },
      select: { id: true },
    })
  );
  return chunk !== null;
}

/** Whether any vector is stored, in any org: a chunk's or a message's. */
export async function hasStoredVectors(): Promise<boolean> {
  if (await hasStoredChunkVectors()) return true;
  const message = await runAsSystem(
    'embedding switch: is any message vector stored, in any org',
    () => prisma.aiMessageEmbedding.findFirst({ select: { id: true } })
  );
  return message !== null;
}
