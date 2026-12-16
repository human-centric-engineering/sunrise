// @vitest-environment happy-dom

/**
 * ActiveEmbeddingModelForm — the settings page mounts it unchanged, and it is
 * now the embedding switch card (§132 t-1254). The card's own behaviour is in
 * `embedding-switch/embedding-switch-card.test.tsx`; this holds the mount: the
 * page's matrix rows reach the card as the ids a direct change sets.
 *
 * @see components/admin/orchestration/active-embedding-model-form.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  ActiveEmbeddingModelForm,
  type ActiveEmbeddingModelOption,
} from '@/components/admin/orchestration/active-embedding-model-form';
import { API } from '@/lib/api/endpoints';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import { apiClient } from '@/lib/api/client';

const OPTIONS: ActiveEmbeddingModelOption[] = [
  {
    id: 'pm-nomic',
    name: 'Nomic Embed Text',
    providerSlug: 'ollama',
    modelId: 'nomic-embed-text',
    dimensions: 768,
  },
];

describe('ActiveEmbeddingModelForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is the embedding switch card, and sets the page’s row id on a direct change', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({
      current: null,
      run: null,
      candidates: [
        {
          modelId: 'nomic-embed-text',
          provider: 'ollama',
          dimensions: 768,
          selectable: true,
          whyNot: null,
        },
      ],
    });
    vi.mocked(apiClient.post).mockResolvedValue({
      chunks: 0,
      orgs: 0,
      estimatedCostUsd: 0,
      local: true,
    });
    vi.mocked(apiClient.patch).mockResolvedValue({});
    const user = userEvent.setup();
    render(<ActiveEmbeddingModelForm initialActiveEmbeddingModelId={null} options={OPTIONS} />);

    expect(await screen.findByText('Embedding model')).toBeInTheDocument();
    expect(apiClient.get).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH);

    await user.selectOptions(
      screen.getByRole('combobox', { name: /change to/i }),
      'ollama::nomic-embed-text'
    );
    await user.click(await screen.findByRole('button', { name: 'Use this model' }));

    expect(apiClient.patch).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.SETTINGS, {
      body: { activeEmbeddingModelId: 'pm-nomic' },
    });
  });

  it('no longer tells the admin to reset or size the vector columns', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({ current: null, run: null, candidates: [] });
    render(<ActiveEmbeddingModelForm initialActiveEmbeddingModelId={null} options={OPTIONS} />);
    await screen.findByText('Embedding model');
    expect(document.body).not.toHaveTextContent(/embeddings:reset|resized|sized for/i);
  });
});
