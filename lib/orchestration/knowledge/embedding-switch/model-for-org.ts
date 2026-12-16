/**
 * Which embedding model an org's search uses, and the query embedding for it
 * (§132 t-1253, "Core: the switch": Switch).
 *
 * Outside a cut-over every org searches with the model in use, as before: the
 * embedder's own choice (`embedText`). While a switch is `switching`, the
 * cut-over moves the orgs one at a time, each in its own transaction, so an
 * org already moved holds vectors of the new model and one not yet moved holds
 * the old. This answers which, per org:
 *
 *   - knowledge search: an org whose progress row reads `switched` searches
 *     with the switch's new model; any other, with the model in use (still the
 *     old one: the install's active model changes only once every org has
 *     moved).
 *   - conversation search: always the model in use. Messages are not moved by
 *     the cut-over (ruling 4); their old vectors are removed after it and the
 *     message backfill re-embeds them with the model then in use.
 *
 * The org is the tenant context's (`orgIdForCall()`). A call with no org (the
 * system scope at `multi`) reads the install org's answer: the cut-over moves
 * the install org and the documents of no org in one transaction, so at
 * `single` (where a search reads both) no search is ever empty or mixed.
 *
 * At rest (no switch `switching`) the answer costs one indexed read.
 */

import { prisma } from '@/lib/db/client';
import type { EmbeddingVectorStore } from '@/lib/orchestration/knowledge/embedding-dimensions';
import {
  callSwitchModel,
  type SwitchEmbeddingModel,
} from '@/lib/orchestration/knowledge/embedding-switch/embed';
import { ORG_SWITCHED_STATE } from '@/lib/orchestration/knowledge/embedding-switch/types';
import {
  embedText,
  type EmbeddingAttribution,
  type EmbedTextResult,
} from '@/lib/orchestration/knowledge/embedder';
import { calculateEmbeddingCost, logCost } from '@/lib/orchestration/llm/cost-tracker';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { orgIdForCall } from '@/lib/tenancy/context';
import { CostOperation } from '@/types/orchestration';

/** The model an org searches with: the one in use, or the new model of a switch that moved it. */
export type EmbeddingModelForOrg =
  { kind: 'in-use' } | { kind: 'switched'; switchId: string; model: SwitchEmbeddingModel };

/**
 * Which model `orgId`'s search of `store` uses now. `orgId` defaults to the
 * tenant context's org; null reads the install org's answer.
 */
export async function embeddingModelForOrg(
  store: EmbeddingVectorStore = 'knowledge',
  orgId: string | null = orgIdForCall()
): Promise<EmbeddingModelForOrg> {
  if (store === 'message') return { kind: 'in-use' };
  const run = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: 'switching' },
    select: {
      id: true,
      toModelId: true,
      toProvider: true,
      toDimensions: true,
      toProviderModelId: true,
    },
  });
  if (!run) return { kind: 'in-use' };
  const moved = await prisma.aiEmbeddingSwitchOrg.findFirst({
    where: { switchId: run.id, orgId: orgId ?? INSTALL_ORG_ID, state: ORG_SWITCHED_STATE },
    select: { id: true },
  });
  if (!moved) return { kind: 'in-use' };
  return {
    kind: 'switched',
    switchId: run.id,
    model: {
      modelId: run.toModelId,
      provider: run.toProvider,
      dimensions: run.toDimensions,
      providerModelId: run.toProviderModelId,
    },
  };
}

/**
 * Embed a search query with the model {@link embeddingModelForOrg} answered
 * for the org (passed in, so a search that admits the model first reads it
 * once). Outside a cut-over, and for an org not yet moved, exactly `embedText`. For
 * an org already moved, the switch's new model through its provider row, in
 * the caller's privacy scope, with the call's cost logged as `embedText` logs
 * a query's: the caller's attribution, in the caller's org.
 */
export async function embedQueryForOrg(
  text: string,
  answer: EmbeddingModelForOrg,
  attribution?: EmbeddingAttribution
): Promise<EmbedTextResult> {
  if (answer.kind === 'in-use') return embedText(text, 'query', attribution);

  const { model } = answer;
  const result = await callSwitchModel([text], model, 'query');
  const cost = calculateEmbeddingCost(model.modelId, result.inputTokens);
  // Best effort, as `embedText`'s: an accounting write never fails a search.
  // The spreads are written out for the cost-log FK guard, as there.
  void logCost({
    ...(attribution?.agentId ? { agentId: attribution.agentId } : {}),
    ...(attribution?.conversationId ? { conversationId: attribution.conversationId } : {}),
    ...(attribution?.workflowExecutionId
      ? { workflowExecutionId: attribution.workflowExecutionId }
      : {}),
    ...(attribution?.userId ? { userId: attribution.userId } : {}),
    ...(attribution?.metadata ? { metadata: attribution.metadata } : {}),
    model: model.modelId,
    provider: result.providerType,
    ownKey: result.ownKey,
    inputTokens: result.inputTokens,
    outputTokens: 0,
    operation: CostOperation.EMBEDDING,
    isLocal: result.isLocal || cost.isLocal,
  });
  const embedding = result.embeddings[0];
  if (result.embeddings.length !== 1 || !embedding) {
    throw new Error(
      `The embedding model "${model.modelId}" answered ${result.embeddings.length} vectors for one query`
    );
  }
  return {
    embedding,
    model: model.modelId,
    provider: result.providerType,
    // The model's width; the search's guard checks the vector against it.
    dimensions: model.dimensions,
    inputTokens: result.inputTokens,
    costUsd: result.isLocal || cost.isLocal ? 0 : cost.totalCostUsd,
    ownKey: result.ownKey,
  };
}
