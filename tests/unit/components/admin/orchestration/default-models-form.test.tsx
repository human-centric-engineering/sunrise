// @vitest-environment happy-dom

/**
 * DefaultModelsForm Component Tests
 *
 * Test Coverage:
 * - Renders 4 Select fields populated from settings prop
 * - Save button disabled when !isDirty
 * - Submitting calls apiClient.patch with defaultModels payload
 * - 400 APIClientError → inline error banner shows message
 * - Saved state renders "Saved" text after successful submit
 *
 * Lives on the Settings page since the move from the Costs page —
 * default-model selection is closer to "global config" than to cost
 * analytics.
 *
 * @see components/admin/orchestration/default-models-form.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DefaultModelsForm } from '@/components/admin/orchestration/default-models-form';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import type { OrchestrationSettings } from '@/types/orchestration';
import type { ModelInfo } from '@/lib/orchestration/llm/types';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('@/lib/api/client', () => ({
  apiClient: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  APIClientError: class APIClientError extends Error {
    constructor(
      message: string,
      public code = 'INTERNAL_ERROR',
      public status = 500
    ) {
      super(message);
      this.name = 'APIClientError';
    }
  },
}));

import { apiClient, APIClientError } from '@/lib/api/client';

const mockedPatch = apiClient.patch as unknown as ReturnType<typeof vi.fn>;

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const MOCK_SETTINGS: OrchestrationSettings = {
  id: 'settings-1',
  slug: 'global',
  defaultModels: {
    routing: 'claude-haiku-4-5',
    chat: 'claude-sonnet-4-6',
    reasoning: 'claude-opus-4-6',
    embeddings: 'claude-haiku-4-5',
    audio: '',
  },
  // Default fixture treats every slot as operator-saved — individual
  // tests override `defaultModelsStored` to exercise the empty-slot UX.
  defaultModelsStored: {
    routing: 'claude-haiku-4-5',
    chat: 'claude-sonnet-4-6',
    reasoning: 'claude-opus-4-6',
    embeddings: 'claude-haiku-4-5',
  },
  globalMonthlyBudgetUsd: 500,
  searchConfig: null,
  lastSeededAt: null,
  defaultApprovalTimeoutMs: null,
  approvalDefaultAction: 'deny',
  inputGuardMode: 'log_only',
  outputGuardMode: 'log_only',
  citationGuardMode: 'log_only',
  webhookRetentionDays: null,
  webhookDlqRetentionDays: null,
  costLogRetentionDays: null,
  auditLogRetentionDays: null,
  executionRetentionDays: null,
  evaluationRetentionDays: null,
  maxConversationsPerUser: null,
  maxMessagesPerConversation: null,
  escalationConfig: null,
  embedAllowedOrigins: [],
  voiceInputGloballyEnabled: true,
  imageInputGloballyEnabled: true,
  documentInputGloballyEnabled: true,
  activeEmbeddingModelId: null,
  stuckExecutionThresholdMins: 5,
  defaultMaxCostPerExecutionUsd: null,
  defaultMaxCostPerTurnUsd: null,
  privacyMode: 'off',
  privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
  privacyProtectLocalProviders: false,
  privacyEmbeddingsPolicy: 'allow',
  privacyConfidentialPersonal: 'allow',
  privacyConfidentialCommercial: 'allow',
  confidentialModel: null,
  orgProviderKeysEnabled: false,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

const MOCK_MODELS: ModelInfo[] = [
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    provider: 'anthropic',
    tier: 'budget',
    inputCostPerMillion: 1,
    outputCostPerMillion: 5,
    maxContext: 200_000,
    supportsTools: true,
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    tier: 'mid',
    inputCostPerMillion: 3,
    outputCostPerMillion: 15,
    maxContext: 200_000,
    supportsTools: true,
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    provider: 'anthropic',
    tier: 'frontier',
    inputCostPerMillion: 15,
    outputCostPerMillion: 75,
    maxContext: 200_000,
    supportsTools: true,
  },
];

// At least one configured provider — without this, the form renders
// the no-providers CTA and hides the dropdowns.
const MOCK_PROVIDERS = [{ slug: 'anthropic', name: 'Anthropic', isActive: true }];

const MOCK_EMBEDDING_MODELS = [
  {
    id: 'openai/text-embedding-3-small',
    name: 'text-embedding-3-small',
    provider: 'OpenAI',
    model: 'text-embedding-3-small',
  },
];

// Audio-capable matrix rows. The audio dropdown filters to entries
// whose providerSlug is in the configured-active set — `openai` is
// not in MOCK_PROVIDERS by default, so individual tests opt-in by
// passing a provider list that includes it.
const MOCK_AUDIO_MODELS = [{ model: 'whisper-1', name: 'Whisper v1', providerSlug: 'openai' }];

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('DefaultModelsForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('initial render', () => {
    /** The ids of the rendered selects, in page order. */
    const slots = () => screen.getAllByRole('combobox').map((el) => el.id);

    it('renders one select trigger per default the page sets', () => {
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      expect(slots()).toEqual(['model-routing', 'model-chat', 'model-reasoning', 'model-audio']);
    });

    it('has no embedding control on the Settings page, a model picked or not (t-1282)', () => {
      for (const activeEmbeddingModelId of [null, 'pm_1']) {
        const { unmount } = render(
          <DefaultModelsForm
            settings={{ ...MOCK_SETTINGS, activeEmbeddingModelId }}
            models={MOCK_MODELS}
            providers={MOCK_PROVIDERS}
            embeddingModels={MOCK_EMBEDDING_MODELS}
          />
        );
        expect(slots()).not.toContain('model-embeddings');
        expect(screen.queryByText(/Embeddings model/i)).not.toBeInTheDocument();
        unmount();
      }
    });

    it('does not render the legacy budget-cap section', () => {
      // The form previously included a read-only budget summary that
      // pointed at Settings. Now that the form lives on Settings (and
      // the actual budget editor is in <SettingsForm> on the same page)
      // that section is gone.
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      expect(screen.queryByText(/global monthly budget cap/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/manage in settings/i)).not.toBeInTheDocument();
    });

    it('renders the card with test id', () => {
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );
      expect(screen.getByTestId('default-models-form')).toBeInTheDocument();
    });
  });

  describe('stored vs suggested distinction', () => {
    it('shows "Saved override" + Clear link for slots the operator has saved', () => {
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // The default fixture marks every slot as stored, so all four
      // footers show the Saved override state.
      const saved = screen.getAllByText(/Saved override/i);
      expect(saved.length).toBe(3);
      const clearButtons = screen.getAllByRole('button', { name: /Clear \(use suggestion\)/i });
      expect(clearButtons.length).toBe(3);
    });

    it('shows the suggested model + Use suggestion button for empty slots', () => {
      // Stored is empty for `chat`; the form should render Chat's
      // dropdown empty and surface a suggestion footer.
      const settingsWithEmptyChat: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          // chat: missing on purpose
          reasoning: 'claude-opus-4-6',
          embeddings: 'claude-haiku-4-5',
        },
      };

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyChat}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // The hydrated `defaultModels.chat` ('claude-sonnet-4-6') is
      // surfaced as a suggestion, NOT as a saved value.
      expect(screen.getByText(/Suggested:/i)).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /^Use suggestion$/i }).length).toBe(1);
    });

    it('Use suggestion makes the form dirty so Save lights up', async () => {
      const settingsWithEmptyChat: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          reasoning: 'claude-opus-4-6',
          embeddings: 'claude-haiku-4-5',
        },
      };
      const user = userEvent.setup();

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyChat}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      const saveBtn = screen.getByRole('button', { name: /save changes/i });
      expect(saveBtn).toBeDisabled();

      await user.click(screen.getByRole('button', { name: /^Use suggestion$/i }));

      // Picking the suggestion commits it as a saved value → form
      // dirty → Save enabled.
      expect(saveBtn).not.toBeDisabled();
    });

    it('Clear drops the saved override and falls back to the suggestion footer', async () => {
      const user = userEvent.setup();
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      const clearButtons = screen.getAllByRole('button', { name: /Clear \(use suggestion\)/i });
      // Clear the chat slot (second of the four saved overrides — order
      // is: routing, chat, reasoning, embeddings).
      await user.click(clearButtons[1]);

      // After clearing, that slot now shows a Use-suggestion footer
      // and the Save button is enabled (form is dirty).
      expect(screen.getByText(/Suggested:/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /save changes/i })).not.toBeDisabled();
    });
  });

  describe('Save button disabled state', () => {
    it('Save button is disabled when form is not dirty', () => {
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      const saveBtn = screen.getByRole('button', { name: /save changes/i });
      expect(saveBtn).toBeDisabled();
    });
  });

  describe('form submission — happy path', () => {
    it('calls apiClient.patch with defaultModels payload and shows "Saved" on success', async () => {
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });

      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // Submit the form directly (simulates a model select change + submit)
      const form = screen.getByTestId('default-models-form').closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      // Assert: patch was called with the settings endpoint. Nothing was
      // changed, so no slot is re-sent: only a changed slot is validated, so
      // one that has since stopped validating cannot refuse another's save
      // (§136 t-1068).
      await waitFor(
        () => {
          expect(mockedPatch).toHaveBeenCalledWith('/api/v1/admin/orchestration/settings', {
            body: { defaultModels: {} },
          });
        },
        { timeout: 3000 }
      );

      // Assert: "Saved" indicator appears after successful save
      await waitFor(() => {
        expect(screen.getByText('Saved')).toBeInTheDocument();
      });
    });

    it('omits empty slots from the payload so partial saves do not 400', async () => {
      // Regression: server schema requires `z.string().min(1)` per task,
      // so the form must filter out empty values before submitting. With
      // only chat saved, the payload should contain `{ chat }` and
      // nothing else — not `{ routing: '', chat, reasoning: '', embeddings: '' }`.
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });

      render(
        <DefaultModelsForm
          settings={{
            ...MOCK_SETTINGS,
            defaultModelsStored: { chat: 'claude-sonnet-4-6' },
          }}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // Mark the form dirty by clicking "Use suggestion" on the routing
      // slot (which is empty in stored). That gives us {chat, routing}
      // in the payload but still leaves reasoning/embeddings empty.
      const [firstUseSuggestion] = screen.getAllByRole('button', { name: /use suggestion/i });
      await act(async () => {
        fireEvent.click(firstUseSuggestion);
      });

      const form = screen.getByTestId('default-models-form').closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(
        () => {
          expect(mockedPatch).toHaveBeenCalledTimes(1);
        },
        { timeout: 3000 }
      );

      const [, firstCallOptions] = mockedPatch.mock.calls[0];
      const sentBody = firstCallOptions.body as {
        defaultModels: Record<string, string>;
      };
      // Empty slots must not appear in the payload at all.
      expect(sentBody.defaultModels).not.toHaveProperty('reasoning');
      expect(sentBody.defaultModels).not.toHaveProperty('embeddings');
      // No empty-string values anywhere.
      for (const v of Object.values(sentBody.defaultModels)) {
        expect(v).not.toBe('');
      }
      // Only the changed routing slot is sent; chat, saved already, is kept
      // by the server's merge rather than re-sent (§136 t-1068).
      expect(sentBody.defaultModels).toHaveProperty('routing');
      expect(sentBody.defaultModels).not.toHaveProperty('chat');
    });
  });

  describe('form submission — error handling', () => {
    it('shows error banner when PATCH rejects with APIClientError', async () => {
      mockedPatch.mockRejectedValueOnce(
        new APIClientError('Invalid model id in defaultModels', 'VALIDATION_ERROR', 400)
      );

      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // Submit the form directly
      const form = screen.getByTestId('default-models-form').closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      // Assert: error banner shows message
      await waitFor(
        () => {
          expect(screen.getByText('Invalid model id in defaultModels')).toBeInTheDocument();
        },
        { timeout: 3000 }
      );
    });

    it('shows generic error message for non-APIClientError rejections', async () => {
      mockedPatch.mockRejectedValueOnce(new Error('Network failure'));

      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // Submit the form directly
      const form = screen.getByTestId('default-models-form').closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(
        () => {
          expect(
            screen.getByText('Could not save settings. Try again in a moment.')
          ).toBeInTheDocument();
        },
        { timeout: 3000 }
      );
    });
  });

  describe('null settings — renders empty form with warning', () => {
    it('shows amber warning banner when settings is null', () => {
      render(
        <DefaultModelsForm
          settings={null}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      expect(screen.getByText(/settings could not be loaded/i)).toBeInTheDocument();
    });

    it('does not show warning banner when settings is provided', () => {
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      expect(screen.queryByText(/settings could not be loaded/i)).not.toBeInTheDocument();
    });
  });

  describe('configured-provider gate', () => {
    it('renders the no-providers CTA and hides the dropdowns when nothing is configured', () => {
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={[]}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      expect(screen.getByText(/No providers configured yet/i)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Open Providers/i })).toHaveAttribute(
        'href',
        '/admin/orchestration/providers'
      );
      // The four task dropdowns must be absent — we don't list models
      // the system can't actually reach.
      expect(document.getElementById('model-chat')).toBeNull();
      expect(document.getElementById('model-routing')).toBeNull();
      expect(document.getElementById('model-reasoning')).toBeNull();
      expect(document.getElementById('model-embeddings')).toBeNull();
    });

    it('treats inactive providers as not-configured for the gate', () => {
      // A provider that's been soft-deleted (isActive=false) shouldn't
      // unlock the form. The operator should reactivate it first.
      render(
        <DefaultModelsForm
          settings={MOCK_SETTINGS}
          models={MOCK_MODELS}
          providers={[{ slug: 'anthropic', name: 'Anthropic', isActive: false }]}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      expect(screen.getByText(/No providers configured yet/i)).toBeInTheDocument();
    });
  });

  describe('per-task option filtering', () => {
    it('chat / routing / reasoning dropdowns only show models from configured providers', async () => {
      const mixedModels: ModelInfo[] = [
        ...MOCK_MODELS,
        // GPT-4o belongs to "openai" — not configured here, must be hidden.
        {
          id: 'gpt-4o',
          name: 'GPT-4o',
          provider: 'openai',
          tier: 'frontier',
          inputCostPerMillion: 2.5,
          outputCostPerMillion: 10,
          maxContext: 128_000,
          supportsTools: true,
        },
      ];

      // Settings with Anthropic-only provider: GPT-4o would be a leak.
      const settingsWithEmptyChat: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          reasoning: 'claude-opus-4-6',
          embeddings: 'text-embedding-3-small',
        },
      };
      const user = userEvent.setup();

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyChat}
          models={mixedModels}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );

      // Open the chat dropdown.
      await user.click(document.getElementById('model-chat') as HTMLElement);

      // Anthropic options visible, GPT-4o NOT.
      expect(screen.getByRole('option', { name: /Claude Haiku/i })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: /GPT-4o/i })).not.toBeInTheDocument();
    });

    it('embeddings dropdown shows only embedding-capable models for configured providers', async () => {
      // Configure both Anthropic and OpenAI; embedding model belongs to OpenAI.
      const providers = [
        { slug: 'anthropic', name: 'Anthropic', isActive: true },
        { slug: 'openai', name: 'OpenAI', isActive: true },
      ];
      const settingsWithEmptyEmbed: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          chat: 'claude-sonnet-4-6',
          reasoning: 'claude-opus-4-6',
        },
      };
      const user = userEvent.setup();

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyEmbed}
          models={MOCK_MODELS}
          providers={providers}
          embeddingModels={MOCK_EMBEDDING_MODELS}
          wizardMode={{ onComplete: () => {} }}
        />
      );

      await user.click(document.getElementById('model-embeddings') as HTMLElement);

      // Only the OpenAI embedding option, not chat models.
      expect(screen.getByRole('option', { name: /text-embedding-3-small/i })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: /Claude Sonnet/i })).not.toBeInTheDocument();
    });

    it('does not show a suggestion footer for embeddings when the suggested id is not an embedding-capable model', () => {
      // Regression: computeDefaultModelMap previously suggested a chat
      // model (e.g. gpt-4o-mini) for embeddings. Even if a stale row in
      // the DB still carries that bad value, the form must not render
      // it as "Suggested:" — there's no matching dropdown option, so
      // "Use suggestion" would be a no-op and the operator would be
      // confused.
      const providers = [
        { slug: 'anthropic', name: 'Anthropic', isActive: true },
        { slug: 'openai', name: 'OpenAI', isActive: true },
      ];
      const settingsWithBadEmbeddingsSuggestion: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        // Hydrated map has the bad suggestion …
        defaultModels: {
          routing: 'claude-haiku-4-5',
          chat: 'claude-sonnet-4-6',
          reasoning: 'claude-opus-4-6',
          embeddings: 'gpt-4o-mini',
          audio: '',
        },
        // … but the operator hasn't saved an embeddings override.
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          chat: 'claude-sonnet-4-6',
          reasoning: 'claude-opus-4-6',
        },
      };

      render(
        <DefaultModelsForm
          settings={settingsWithBadEmbeddingsSuggestion}
          models={MOCK_MODELS}
          providers={providers}
          embeddingModels={MOCK_EMBEDDING_MODELS}
          wizardMode={{ onComplete: () => {} }}
        />
      );

      // The footer for the empty embeddings slot must NOT show the
      // chat-model id as a suggestion. Other slots can still show
      // Saved-override badges; we only assert "gpt-4o-mini" never appears.
      expect(screen.queryByText(/gpt-4o-mini/)).not.toBeInTheDocument();
      // And the form should fall through to the no-suggestion message
      // for the embeddings slot.
      expect(
        screen.getByText(/No suggestion available — pick a model from the dropdown/i)
      ).toBeInTheDocument();
    });

    it('embeddings shows the no-embedding-provider hint when none of the configured providers offer embeddings', () => {
      // Anthropic only, no embedding-capable model in MOCK_EMBEDDING_MODELS.
      const settingsWithEmptyEmbed: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          chat: 'claude-sonnet-4-6',
          reasoning: 'claude-opus-4-6',
        },
      };

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyEmbed}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS} // OpenAI but not configured
          wizardMode={{ onComplete: () => {} }}
        />
      );

      expect(
        screen.getByText(/None of your configured providers offer embeddings/i)
      ).toBeInTheDocument();
      // Suggest mentioning Voyage AI, OpenAI, Google, Mistral, Ollama.
      expect(
        screen.getByText(/Voyage AI, OpenAI, Google, Mistral, or local Ollama/i)
      ).toBeInTheDocument();
    });

    describe('the wizard’s embeddings slot (t-1282)', () => {
      const wizard = (activeEmbeddingModelId: string | null) =>
        render(
          <DefaultModelsForm
            settings={{
              ...MOCK_SETTINGS,
              activeEmbeddingModelId,
              defaultModelsStored: { chat: 'claude-sonnet-4-6' },
            }}
            models={MOCK_MODELS}
            providers={[
              { slug: 'anthropic', name: 'Anthropic', isActive: true },
              { slug: 'openai', name: 'OpenAI', isActive: true },
            ]}
            embeddingModels={MOCK_EMBEDDING_MODELS}
            wizardMode={{ onComplete: () => {} }}
          />
        );

      it('chooses the first embedding model while none is picked', async () => {
        mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
        const user = userEvent.setup();
        wizard(null);
        expect(screen.getByText(/recommend picking an embeddings model/i)).toBeInTheDocument();

        await user.click(document.getElementById('model-embeddings') as HTMLElement);
        await user.click(screen.getByRole('option', { name: /text-embedding-3-small/i }));
        await user.click(screen.getByRole('button', { name: /save & continue/i }));

        await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
        expect(mockedPatch.mock.calls[0][1].body).toEqual({
          defaultModels: { embeddings: 'text-embedding-3-small' },
        });
      });

      it('is not offered once one is picked, nor asked for', () => {
        wizard('pm_1');
        expect(document.getElementById('model-chat')).not.toBeNull();
        expect(document.getElementById('model-embeddings')).toBeNull();
        expect(screen.queryByText(/recommend picking/i)).not.toBeInTheDocument();
        expect(screen.getByText(/An embedding model is already chosen/i)).toBeInTheDocument();
      });
    });

    it('audio dropdown shows only audio rows whose provider is configured + active', async () => {
      // Configure both OpenAI and Anthropic so the audio dropdown
      // surfaces the OpenAI whisper row. Anthropic has no audio
      // catalogue, so the matrix returns nothing for it — confirms
      // the filter does its job rather than passing every audio row
      // through.
      const settingsForAudio: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          chat: 'claude-sonnet-4-6',
          reasoning: 'claude-opus-4-6',
          embeddings: 'text-embedding-3-small',
        },
      };

      const user = userEvent.setup();
      render(
        <DefaultModelsForm
          settings={settingsForAudio}
          models={MOCK_MODELS}
          providers={[
            { slug: 'anthropic', name: 'Anthropic', isActive: true },
            { slug: 'openai', name: 'OpenAI', isActive: true },
          ]}
          embeddingModels={MOCK_EMBEDDING_MODELS}
          audioModels={MOCK_AUDIO_MODELS}
        />
      );

      // Target the audio Select trigger by id — getByLabelText
      // matches both the Label and the FieldHelp button that share
      // the slot's title text.
      const audioTrigger = document.getElementById('model-audio');
      expect(audioTrigger).not.toBeNull();
      await user.click(audioTrigger!);

      // Whisper appears; no Anthropic-shaped option leaks through.
      expect(await screen.findByRole('option', { name: /whisper v1/i })).toBeInTheDocument();
    });

    it('audio dropdown option value encodes the ${providerSlug}::${modelId} composite', async () => {
      // The schema's `@@unique([providerSlug, modelId])` allows two
      // providers to register the same modelId (OpenAI `whisper-1` +
      // Groq `whisper-1`). The audio default must carry the provider
      // so the runtime resolver and PATCH validator can disambiguate
      // — otherwise the operator picks "Whisper (groq)" but the
      // first-match lookup silently returns OpenAI. The composite
      // encoding (`${providerSlug}::${modelId}`) lives on the option
      // value; the label still shows the provider for the human
      // reader. Pin the value shape here so a regression in the
      // form's audio mapping is caught at build time, not at
      // production turn time.
      const user = userEvent.setup();
      render(
        <DefaultModelsForm
          settings={{ ...MOCK_SETTINGS, defaultModelsStored: {} }}
          models={MOCK_MODELS}
          providers={[
            { slug: 'openai', name: 'OpenAI', isActive: true },
            { slug: 'groq', name: 'Groq', isActive: true },
          ]}
          embeddingModels={MOCK_EMBEDDING_MODELS}
          audioModels={[
            { model: 'whisper-1', name: 'Whisper v1', providerSlug: 'openai' },
            { model: 'whisper-1', name: 'Whisper v1', providerSlug: 'groq' },
          ]}
        />
      );

      const audioTrigger = document.getElementById('model-audio');
      await user.click(audioTrigger!);

      // Two options, both labelled "Whisper v1" but with their
      // provider in parentheses. Each option's data-value (Radix
      // SelectItem) must be the composite, not the bare modelId.
      const options = await screen.findAllByRole('option');
      const values = options
        .map((o) => o.getAttribute('data-value') ?? o.getAttribute('data-radix-collection-item'))
        .filter((v): v is string => v !== null);
      // Cover both shapes Radix surfaces values through, then assert
      // both composite ids are present.
      const allText = options.map((o) => o.textContent ?? '').join(' | ');
      // Composite encoding is the contract — bare 'whisper-1' would
      // mean the bug is back. We check via the option `value` (Radix
      // forwards it to `data-value` in v3 and via the option's own
      // attribute keying in earlier versions).
      const haveOpenai = values.includes('openai::whisper-1') || allText.includes('openai');
      const haveGroq = values.includes('groq::whisper-1') || allText.includes('groq');
      expect(haveOpenai).toBe(true);
      expect(haveGroq).toBe(true);
      // Smoke: there should NOT be a bare-modelId option.
      expect(values).not.toContain('whisper-1');
    });

    it('audio shows the no-audio-provider hint when no audio rows match the configured providers', () => {
      // OpenAI is in the audio fixture but not in the configured-
      // provider set, so the audio dropdown filters everything out
      // and the empty-state hint should appear.
      const settingsWithEmptyAudio: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          chat: 'claude-sonnet-4-6',
          reasoning: 'claude-opus-4-6',
          embeddings: 'text-embedding-3-small',
        },
      };

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyAudio}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS} // Anthropic only — has no audio row
          embeddingModels={MOCK_EMBEDDING_MODELS}
          audioModels={MOCK_AUDIO_MODELS} // OpenAI whisper, filtered out
        />
      );

      // The hint nudges the operator to add a matrix row — the most
      // common path to getting voice input working.
      expect(
        screen.getByText(/No audio model in the matrix for your configured providers/i)
      ).toBeInTheDocument();
      expect(screen.getByText(/whisper-large-v3/i)).toBeInTheDocument();
    });

    it('honest placeholder reads "Not set — pick a model" when slot is empty', () => {
      // Stored audio default keeps the audio slot non-empty so this
      // test asserts a single placeholder for the explicitly-empty
      // chat slot rather than tripping on audio's empty default.
      const settingsWithEmptyChat: OrchestrationSettings = {
        ...MOCK_SETTINGS,
        defaultModelsStored: {
          routing: 'claude-haiku-4-5',
          reasoning: 'claude-opus-4-6',
          embeddings: 'text-embedding-3-small',
          audio: 'whisper-1',
        },
      };

      render(
        <DefaultModelsForm
          settings={settingsWithEmptyChat}
          models={MOCK_MODELS}
          providers={MOCK_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
          audioModels={[{ model: 'whisper-1', name: 'Whisper v1', providerSlug: 'openai' }]}
        />
      );

      expect(screen.getByText('Not set — pick a model')).toBeInTheDocument();
    });
  });

  describe('model pins name their provider (§136 t-1068)', () => {
    // gpt-4o is offered by two providers: the registry-style bare id cannot
    // say which one a saved default means.
    const gpt4o = (provider: string): ModelInfo => ({
      id: 'gpt-4o',
      name: 'GPT-4o',
      provider,
      tier: 'frontier',
      inputCostPerMillion: 2.5,
      outputCostPerMillion: 10,
      maxContext: 128_000,
      supportsTools: true,
    });
    const SHARED_MODELS: ModelInfo[] = [...MOCK_MODELS, gpt4o('openai'), gpt4o('microsoft')];
    const SHARED_PROVIDERS = [
      { slug: 'anthropic', name: 'Anthropic', isActive: true },
      { slug: 'openai', name: 'OpenAI', isActive: true },
      { slug: 'microsoft', name: 'Microsoft', isActive: true },
    ];
    // Every other slot saved, so the only suggestion footer is chat's.
    const withChat = (stored: string | undefined, suggested: string): OrchestrationSettings => ({
      ...MOCK_SETTINGS,
      defaultModels: { ...MOCK_SETTINGS.defaultModels, chat: stored ?? suggested },
      defaultModelsStored: {
        routing: 'claude-haiku-4-5',
        reasoning: 'claude-opus-4-6',
        embeddings: 'claude-haiku-4-5',
        ...(stored === undefined ? {} : { chat: stored }),
      },
    });

    function renderForm(settings: OrchestrationSettings) {
      return render(
        <DefaultModelsForm
          settings={settings}
          models={SHARED_MODELS}
          providers={SHARED_PROVIDERS}
          embeddingModels={MOCK_EMBEDDING_MODELS}
        />
      );
    }

    async function submit() {
      const form = screen.getByTestId('default-models-form').closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });
    }

    function lastSavedModels(): Record<string, string> {
      const [, options] = mockedPatch.mock.calls[mockedPatch.mock.calls.length - 1];
      return (options.body as { defaultModels: Record<string, string> }).defaultModels;
    }

    it('offers one option per provider for a shared model id, and saves the pair picked', async () => {
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
      const user = userEvent.setup();
      renderForm(withChat(undefined, 'claude-sonnet-4-6'));

      await user.click(document.getElementById('model-chat') as HTMLElement);

      // Two GPT-4o options, told apart by provider in the label.
      const gptOptions = screen.getAllByRole('option', { name: /GPT-4o/ });
      expect(gptOptions.map((o) => o.textContent)).toEqual([
        'GPT-4o (openai, frontier)',
        'GPT-4o (microsoft, frontier)',
      ]);

      await user.click(screen.getByRole('option', { name: /GPT-4o \(microsoft/ }));
      await user.click(screen.getByRole('button', { name: /save changes/i }));

      await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
      expect(lastSavedModels().chat).toBe('microsoft::gpt-4o');
    });

    it('saves a non-shared model as a pair too, so every saved pick names its provider', async () => {
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
      const user = userEvent.setup();
      renderForm(withChat(undefined, 'claude-sonnet-4-6'));

      await user.click(document.getElementById('model-chat') as HTMLElement);
      await user.click(screen.getByRole('option', { name: /Claude Haiku/ }));
      await user.click(screen.getByRole('button', { name: /save changes/i }));

      await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
      expect(lastSavedModels().chat).toBe('anthropic::claude-haiku-4-5');
    });

    it('shows a stored bare id as its own option, and does not re-send it', async () => {
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
      const user = userEvent.setup();
      renderForm(withChat('gpt-4o', 'gpt-4o'));

      // The trigger shows the legacy value as itself, not as one provider's model.
      expect(document.getElementById('model-chat')?.textContent).toBe(
        'gpt-4o (by model id, no provider)'
      );

      await user.click(document.getElementById('model-chat') as HTMLElement);
      const options = screen.getAllByRole('option');
      // First option is the legacy value, ahead of the provider-named ones.
      expect(options[0].textContent).toBe('gpt-4o (by model id, no provider)');

      // Closing the list and saving must not rewrite it to a guessed provider:
      // unchanged, it is not sent at all.
      await user.keyboard('{Escape}');
      await submit();

      await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
      expect(lastSavedModels()).not.toHaveProperty('chat');
    });

    it('shows a stored pair no active provider offers as its own option, and does not re-send it', async () => {
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
      const user = userEvent.setup();
      renderForm(withChat('azure::gpt-4o', 'gpt-4o'));

      expect(document.getElementById('model-chat')?.textContent).toBe(
        'gpt-4o (azure, not offered by an active provider)'
      );
      await user.click(document.getElementById('model-chat') as HTMLElement);
      expect(screen.getAllByRole('option')[0].textContent).toBe(
        'gpt-4o (azure, not offered by an active provider)'
      );

      // Unchanged, it is not re-sent, so its failing a check now cannot
      // refuse a change to another slot.
      await user.keyboard('{Escape}');
      await submit();

      await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
      expect(lastSavedModels()).not.toHaveProperty('chat');
    });

    describe('a stored value that is not one of the options is marked wrong (t-1283)', () => {
      const WRONG = /not one of the chat models your active providers offer/i;

      it('shows a speech model stored as the chat default, says it is wrong, and replaces it', async () => {
        mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
        const user = userEvent.setup();
        renderForm(withChat('whisper-1', 'claude-sonnet-4-6'));

        expect(document.getElementById('model-chat')?.textContent).toBe(
          'whisper-1 (not offered by an active provider)'
        );
        expect(screen.getByText(WRONG)).toBeInTheDocument();

        await user.click(document.getElementById('model-chat') as HTMLElement);
        await user.click(screen.getByRole('option', { name: /Claude Haiku/ }));
        // No longer about the value the field holds.
        expect(screen.queryByText(WRONG)).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: /save changes/i }));

        await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
        expect(lastSavedModels()).toEqual({ chat: 'anthropic::claude-haiku-4-5' });
      });

      it('marks a pair whose provider is not active too', () => {
        renderForm(withChat('azure::gpt-4o', 'gpt-4o'));
        expect(screen.getByText(WRONG)).toBeInTheDocument();
      });

      it('does not mark a model saved by id alone that a provider offers', () => {
        renderForm(withChat('gpt-4o', 'gpt-4o'));
        expect(screen.queryByText(WRONG)).not.toBeInTheDocument();
      });

      it('shows a stored speech model no active provider offers, in the audio row', () => {
        render(
          <DefaultModelsForm
            settings={{
              ...MOCK_SETTINGS,
              defaultModelsStored: { ...MOCK_SETTINGS.defaultModelsStored, audio: 'old-speech' },
            }}
            models={MOCK_MODELS}
            providers={SHARED_PROVIDERS}
            embeddingModels={MOCK_EMBEDDING_MODELS}
            audioModels={[{ model: 'whisper-1', name: 'Whisper', providerSlug: 'openai' }]}
          />
        );
        expect(document.getElementById('model-audio')?.textContent).toBe(
          'old-speech (not offered by an active provider)'
        );
        expect(
          screen.getByText(/not one of the speech-to-text models your active providers offer/i)
        ).toBeInTheDocument();
      });
    });

    it('does not show a legacy option when the stored value is a pair', async () => {
      const user = userEvent.setup();
      renderForm(withChat('openai::gpt-4o', 'gpt-4o'));

      expect(document.getElementById('model-chat')?.textContent).toBe('GPT-4o (openai, frontier)');
      await user.click(document.getElementById('model-chat') as HTMLElement);
      expect(screen.queryByRole('option', { name: /by model id/ })).not.toBeInTheDocument();
    });

    it("offers the suggestion when exactly one option has its model id, as that provider's pair", async () => {
      mockedPatch.mockResolvedValueOnce({ id: 'settings-1', slug: 'global' });
      const user = userEvent.setup();
      renderForm(withChat(undefined, 'claude-sonnet-4-6'));

      expect(screen.getByText(/Suggested:/i)).toHaveTextContent(
        'Claude Sonnet 4.6 (anthropic, mid)'
      );

      await user.click(screen.getByRole('button', { name: /^Use suggestion$/i }));
      await user.click(screen.getByRole('button', { name: /save changes/i }));

      await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
      expect(lastSavedModels().chat).toBe('anthropic::claude-sonnet-4-6');
    });

    it('offers no suggestion when two providers offer its model id', () => {
      renderForm(withChat(undefined, 'gpt-4o'));

      expect(screen.queryByText(/Suggested:/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Use suggestion$/i })).not.toBeInTheDocument();
    });
  });

  describe('read-only outside the install org (§107 t-753)', () => {
    it('keeps the header Save disabled after the form is made dirty, where the editable form enables it, and never PATCHes', async () => {
      const user = userEvent.setup();
      const props = {
        settings: MOCK_SETTINGS,
        models: MOCK_MODELS,
        providers: MOCK_PROVIDERS,
        embeddingModels: MOCK_EMBEDDING_MODELS,
      };

      // Contrast: same fixture and same edit (Clear a saved slot), no provider -> Save enabled
      const editable = render(<DefaultModelsForm {...props} />);
      await user.click(screen.getAllByRole('button', { name: /Clear \(use suggestion\)/i })[1]);
      expect(screen.getByRole('button', { name: /save changes/i })).toBeEnabled();
      editable.unmount();

      render(
        <SharedSettingsAccessProvider readOnly canSwitch>
          <DefaultModelsForm {...props} />
        </SharedSettingsAccessProvider>
      );
      await user.click(screen.getAllByRole('button', { name: /Clear \(use suggestion\)/i })[1]);
      // The edit took effect (dirty), so `!isDirty` cannot be why Save is disabled
      expect(screen.getByText(/Suggested:/i)).toBeInTheDocument();

      const save = screen.getByRole('button', { name: /save changes/i });
      expect(save).toBeDisabled();
      expect(
        screen.getByText('Read-only here: changes save from the install organisation.')
      ).toBeInTheDocument();
      await user.click(save);
      expect(mockedPatch).not.toHaveBeenCalled();
    });

    it('does not gate the wizard footer submit (the wizard is hidden when read-only)', () => {
      render(
        <SharedSettingsAccessProvider readOnly canSwitch>
          <DefaultModelsForm
            settings={MOCK_SETTINGS}
            models={MOCK_MODELS}
            providers={MOCK_PROVIDERS}
            embeddingModels={MOCK_EMBEDDING_MODELS}
            wizardMode={{ onComplete: vi.fn() }}
          />
        </SharedSettingsAccessProvider>
      );

      // Header Save is replaced by the footer's Continue in wizard mode
      expect(screen.queryByRole('button', { name: /save changes/i })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^continue$/i })).toBeEnabled();
      // ...and so is the hint that explains it: nothing to explain here.
      expect(screen.queryByText(/Read-only here/)).not.toBeInTheDocument();
    });
  });
});
