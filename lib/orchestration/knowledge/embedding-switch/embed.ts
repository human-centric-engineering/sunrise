/**
 * Embed chunk texts with the switch's NEW model (§132 t-1252).
 *
 * The embedder (`embedder.ts`) always embeds with the model in use, which is
 * the point of it: until the cut-over, every upload and search keeps using the
 * old model. The switch needs the other one, by its `AiProviderModel` row, so
 * it asks the provider manager for that row's provider directly, as the
 * embedder's explicit-pick path does: the same Proxy, so the same call-time
 * gates (the org's approved providers, the spend caps, the privacy stage), the
 * same key resolution and SSRF check. It logs no cost: the caller does, once
 * it knows who pays.
 */

import { prisma } from '@/lib/db/client';
import { ProviderError } from '@/lib/orchestration/llm/provider';
import { getProvider, usesOrgOwnKey } from '@/lib/orchestration/llm/provider-manager';
import { operatorContentScope, runInPrivacyScope } from '@/lib/orchestration/privacy/scope';

/** The model a switch re-embeds with, as its run records it. */
export interface SwitchEmbeddingModel {
  modelId: string;
  /** `AiProviderConfig.slug`. */
  provider: string;
  dimensions: number;
  /** `AiProviderModel.id`. */
  providerModelId: string;
}

/** What one embed call made, and what the cost row needs to know about it. */
export interface SwitchEmbedResult {
  embeddings: number[][];
  inputTokens: number;
  /** The call went out on the org's own key (§137). */
  ownKey: boolean;
  /** The provider is local: the call costs nothing. */
  isLocal: boolean;
  /** `AiProviderConfig.providerType`, recorded on the vectors and the cost row as the embedder records it. */
  providerType: string;
}

/** The embed call the re-embedding job makes. A test or a smoke passes its own. */
export type EmbedForSwitch = (
  texts: string[],
  model: SwitchEmbeddingModel
) => Promise<SwitchEmbedResult>;

/** About four characters a token, rounded up: the embedder's rule when a provider reports no usage. */
function estimateTokens(texts: string[]): number {
  return Math.ceil(texts.reduce((sum, text) => sum + text.length, 0) / 4);
}

/**
 * Embed `texts` with the switch's model, through its provider row. Throws when
 * the provider is gone or cannot embed.
 */
export const embedWithSwitchModel: EmbedForSwitch = (texts, model) =>
  // Knowledge is the operator's content, as for every other knowledge embedding.
  runInPrivacyScope(operatorContentScope('knowledge-embedding-switch'), () =>
    callSwitchModel(texts, model)
  );

/**
 * The call itself, in the CALLER's privacy scope: the switch's re-embedding
 * wraps it in the operator-content scope above; a search query embedded with
 * the new model during the cut-over (`model-for-org.ts`, t-1253) runs it in the
 * turn's scope, as `embedText` does, so the query is classified as the user's.
 */
export async function callSwitchModel(
  texts: string[],
  model: SwitchEmbeddingModel,
  inputType?: 'document' | 'query'
): Promise<SwitchEmbedResult> {
  const [config, row] = await Promise.all([
    prisma.aiProviderConfig.findFirst({
      where: { slug: model.provider, isActive: true },
      select: { slug: true, providerType: true, baseUrl: true, isLocal: true },
    }),
    prisma.aiProviderModel.findUnique({
      where: { id: model.providerModelId },
      select: { schemaCompatible: true },
    }),
  ]);
  if (!config) {
    throw new ProviderError(
      `The provider "${model.provider}" of "${model.modelId}" is not an active provider.`,
      { code: 'embedding_provider_inactive', retriable: false }
    );
  }
  if (!config.baseUrl && config.providerType !== 'voyage') {
    throw new ProviderError(`The provider "${config.slug}" has no base URL.`, {
      code: 'embedding_provider_no_base_url',
      retriable: false,
    });
  }

  const llm = await getProvider(config.slug, {
    task: 'embeddings',
    source: 'explicit',
    primarySlug: null,
  });
  if (!llm.embedMany) {
    throw new ProviderError(
      `Provider "${config.slug}" cannot be used for knowledge embedding: it does not ` +
        'implement embedMany.',
      { code: 'embedding_unsupported', retriable: false }
    );
  }
  const sendDimensions = config.providerType === 'voyage' || (row?.schemaCompatible ?? false);
  const result = await llm.embedMany(texts, {
    model: model.modelId,
    ...(sendDimensions ? { dimensions: model.dimensions } : {}),
    ...(inputType ? { inputType } : {}),
  });
  // The count and the width are checked by the caller, after it logs the
  // call's cost: the vendor billed it whatever it answered.
  return {
    embeddings: result.embeddings,
    inputTokens: result.inputTokens ?? estimateTokens(texts),
    ownKey: usesOrgOwnKey(llm),
    isLocal: config.isLocal,
    providerType: config.providerType,
  };
}
