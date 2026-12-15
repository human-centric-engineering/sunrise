'use client';

/**
 * ActiveEmbeddingModelForm — the "Embedding model" card on the orchestration
 * settings page (§132 t-1254).
 *
 * Today's picker is replaced by the embedding switch card
 * (`components/admin/orchestration/embedding-switch/`): with vectors stored, a
 * change of model re-embeds everything beside the old vectors and switches
 * when an admin says so, instead of saving a pick that empties search. With
 * nothing stored, the card still sets the model on the settings directly, so a
 * new install picks its model with no switch. The vector columns hold any
 * width since t-1251, so no reset is needed for either path.
 *
 * Kept under this name, with these props, so the page mounts it unchanged.
 *
 * @see .context/admin/orchestration-embedding-switch.md
 */

import * as React from 'react';

import { EmbeddingSwitchCard } from '@/components/admin/orchestration/embedding-switch/embedding-switch-card';

export interface ActiveEmbeddingModelOption {
  /** `AiProviderModel.id` — the FK value posted to /settings. */
  id: string;
  /** Display name (e.g. "Text Embedding 3 Small"). */
  name: string;
  /** Provider slug (e.g. "openai", "voyage"). */
  providerSlug: string;
  /** Bare model id sent to the API (e.g. "text-embedding-3-small"). */
  modelId: string;
  /** Native dimension. */
  dimensions: number;
}

interface Props {
  /** Current FK; `null` = legacy provider-priority fallback. The card reads the model in use from the switch's `GET`. */
  initialActiveEmbeddingModelId: string | null;
  /** Embedding-capable, active models from the matrix: the ids a direct change sets. */
  options: ActiveEmbeddingModelOption[];
}

export function ActiveEmbeddingModelForm({ options }: Props): React.ReactElement {
  return <EmbeddingSwitchCard options={options} />;
}
