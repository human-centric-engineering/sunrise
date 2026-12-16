// @vitest-environment happy-dom

/**
 * SettingsForm Tests
 *
 * Test Coverage:
 * - All five sections render (Safety, Limits, Retention, Approvals, Search)
 * - Form fields display initial values correctly
 * - Client-side validation errors display
 * - Successful submission sends correct API payload
 * - Error state displays on API failure
 * - Guard mode none→null mapping
 * - Save button disabled when form is pristine
 *
 * @see components/admin/orchestration/settings-form.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  SettingsForm,
  type OrchestrationSettings,
} from '@/components/admin/orchestration/settings-form';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import { apiClient } from '@/lib/api/client';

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

const FULL_SETTINGS: OrchestrationSettings = {
  escalationVersion: '"v0"',
  inputGuardMode: 'log_only',
  outputGuardMode: 'warn_and_continue',
  citationGuardMode: 'log_only',
  globalMonthlyBudgetUsd: 500,
  defaultMaxCostPerExecutionUsd: 5,
  defaultMaxCostPerTurnUsd: 0.5,
  defaultApprovalTimeoutMs: 60000,
  approvalDefaultAction: 'deny',
  searchConfig: { keywordBoostWeight: -0.05, vectorWeight: 1.2 },
  webhookRetentionDays: 30,
  webhookDlqRetentionDays: 120,
  // Cost-log retention must be >= execution retention (#456) or the form
  // refuses to submit — an execution outliving its cost logs shows a total
  // with an empty breakdown.
  costLogRetentionDays: 90,
  auditLogRetentionDays: 365,
  executionRetentionDays: 90,
  evaluationRetentionDays: 90,
  maxConversationsPerUser: 50,
  maxMessagesPerConversation: 200,
};

const EMPTY_SETTINGS: OrchestrationSettings = {
  escalationVersion: '"v0"',
  inputGuardMode: null,
  outputGuardMode: null,
  citationGuardMode: null,
  globalMonthlyBudgetUsd: null,
  defaultMaxCostPerExecutionUsd: null,
  defaultMaxCostPerTurnUsd: null,
  defaultApprovalTimeoutMs: null,
  approvalDefaultAction: null,
  searchConfig: null,
  webhookRetentionDays: null,
  webhookDlqRetentionDays: null,
  costLogRetentionDays: null,
  auditLogRetentionDays: null,
  executionRetentionDays: null,
  evaluationRetentionDays: null,
  maxConversationsPerUser: null,
  maxMessagesPerConversation: null,
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SettingsForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Section rendering ───────────────────────────────────────────────────

  describe('Section rendering', () => {
    it('renders Safety section with both guard mode selects', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(screen.getByText('Safety')).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: /input guard mode/i })).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: /output guard mode/i })).toBeInTheDocument();
    });

    it('renders Limits section with budget and conversation fields', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(screen.getByText('Limits')).toBeInTheDocument();
      expect(document.getElementById('globalMonthlyBudgetUsd')).toBeInTheDocument();
      expect(document.getElementById('maxConversationsPerUser')).toBeInTheDocument();
      expect(document.getElementById('maxMessagesPerConversation')).toBeInTheDocument();
    });

    it('renders Retention section with webhook, cost log, and audit log fields', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(screen.getByText('Retention')).toBeInTheDocument();
      expect(document.getElementById('webhookRetentionDays')).toBeInTheDocument();
      expect(document.getElementById('costLogRetentionDays')).toBeInTheDocument();
      expect(document.getElementById('auditLogRetentionDays')).toBeInTheDocument();
    });

    it('renders Approvals section with timeout and action fields', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(screen.getByText('Approvals')).toBeInTheDocument();
      expect(document.getElementById('approvalTimeout')).toBeInTheDocument();
      expect(
        screen.getByRole('combobox', { name: /default action on timeout/i })
      ).toBeInTheDocument();
    });

    it('renders Knowledge search section with weight fields', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(screen.getByText('Knowledge search')).toBeInTheDocument();
      expect(document.getElementById('keywordBoostWeight')).toBeInTheDocument();
      expect(document.getElementById('vectorWeight')).toBeInTheDocument();
    });
  });

  // ── Initial values ──────────────────────────────────────────────────────

  describe('Initial values', () => {
    it('populates numeric fields from initial settings', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(document.getElementById('globalMonthlyBudgetUsd')).toHaveValue(500);
      expect(document.getElementById('maxConversationsPerUser')).toHaveValue(50);
      expect(document.getElementById('maxMessagesPerConversation')).toHaveValue(200);
      expect(document.getElementById('webhookRetentionDays')).toHaveValue(30);
      expect(document.getElementById('costLogRetentionDays')).toHaveValue(90);
      expect(document.getElementById('auditLogRetentionDays')).toHaveValue(365);
      expect(document.getElementById('approvalTimeout')).toHaveValue(60000);
      expect(document.getElementById('keywordBoostWeight')).toHaveValue(-0.05);
      expect(document.getElementById('vectorWeight')).toHaveValue(1.2);
    });

    it('leaves numeric fields empty when settings are null', () => {
      render(<SettingsForm initialSettings={EMPTY_SETTINGS} />);
      expect(document.getElementById('globalMonthlyBudgetUsd')).toHaveValue(null);
      expect(document.getElementById('maxConversationsPerUser')).toHaveValue(null);
      expect(document.getElementById('webhookRetentionDays')).toHaveValue(null);
      expect(document.getElementById('costLogRetentionDays')).toHaveValue(null);
      expect(document.getElementById('auditLogRetentionDays')).toHaveValue(null);
    });

    it('defaults guard modes to none when null', () => {
      render(<SettingsForm initialSettings={EMPTY_SETTINGS} />);
      // Both guard mode selects should show "None (disabled)" when null
      const selects = screen.getAllByRole('combobox');
      // The first two selects are guard modes
      expect(selects[0]).toHaveTextContent(/none/i);
      expect(selects[1]).toHaveTextContent(/none/i);
    });
  });

  // ── Form submission ─────────────────────────────────────────────────────

  describe('Submission', () => {
    it('submits all fields with correct API payload', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      // Submit via fireEvent to bypass isDirty gate
      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({
              inputGuardMode: 'log_only',
              outputGuardMode: 'warn_and_continue',
              globalMonthlyBudgetUsd: 500,
              maxConversationsPerUser: 50,
              maxMessagesPerConversation: 200,
              webhookRetentionDays: 30,
              costLogRetentionDays: 90,
              auditLogRetentionDays: 365,
              defaultApprovalTimeoutMs: 60000,
              approvalDefaultAction: 'deny',
              searchConfig: { keywordBoostWeight: -0.05, vectorWeight: 1.2, hybridEnabled: false },
            }),
          })
        );
      });
    });

    it('maps guard mode "none" to null in API payload', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(<SettingsForm initialSettings={EMPTY_SETTINGS} />);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({
              inputGuardMode: null,
              outputGuardMode: null,
            }),
          })
        );
      });
    });

    it('sends null searchConfig when both weights are empty', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(<SettingsForm initialSettings={EMPTY_SETTINGS} />);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({
              searchConfig: null,
            }),
          })
        );
      });
    });

    it('shows saved indicator after successful submission', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(screen.getByText('Saved')).toBeInTheDocument();
      });
    });

    it('defaults voiceInputGloballyEnabled to true and sends it on submit', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({ voiceInputGloballyEnabled: true }),
          })
        );
      });
    });

    it('toggles voiceInputGloballyEnabled off and sends false', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      const user = userEvent.setup();

      render(
        <SettingsForm initialSettings={{ ...FULL_SETTINGS, voiceInputGloballyEnabled: true }} />
      );

      const toggle = screen.getByRole('checkbox', { name: /voice input globally enabled/i });
      expect(toggle).toBeChecked();

      await user.click(toggle);
      expect(toggle).not.toBeChecked();

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({ voiceInputGloballyEnabled: false }),
          })
        );
      });
    });

    it('blocks submit when cost-log retention is shorter than execution retention', async () => {
      // #456: pruning cost logs first leaves an execution reporting a total
      // over an empty breakdown. Caught here so the operator sees it beside
      // the field; the API rejects the same pair.
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(
        <SettingsForm
          initialSettings={{
            ...FULL_SETTINGS,
            costLogRetentionDays: 30,
            executionRetentionDays: 90,
          }}
        />
      );

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      expect(
        await screen.findByText(/at least as long as execution retention/i)
      ).toBeInTheDocument();
      expect(apiClient.patch).not.toHaveBeenCalled();
    });

    it('blocks submit when executions are kept for ever but cost logs are not (#839)', async () => {
      // Blank execution retention means "keep for ever", which outlives any
      // finite cost-log window. The old refine passed whenever either was blank.
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(
        <SettingsForm
          initialSettings={{
            ...FULL_SETTINGS,
            costLogRetentionDays: 90,
            executionRetentionDays: null,
          }}
        />
      );

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      expect(
        await screen.findByText(/leave blank to keep cost logs for ever/i)
      ).toBeInTheDocument();
      expect(apiClient.patch).not.toHaveBeenCalled();
    });

    it('allows submit when cost logs are kept for ever against a finite execution window', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(
        <SettingsForm
          initialSettings={{
            ...FULL_SETTINGS,
            costLogRetentionDays: null,
            executionRetentionDays: 90,
          }}
        />
      );

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalled();
      });
    });

    it('allows submit when the two retention windows are equal', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      render(
        <SettingsForm
          initialSettings={{
            ...FULL_SETTINGS,
            costLogRetentionDays: 90,
            executionRetentionDays: 90,
          }}
        />
      );

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalled();
      });
    });
  });

  // ── Failed webhook retention (#838) ─────────────────────────────────────

  describe('Failed webhook retention', () => {
    it('loads the saved window and sends an edited one', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      const user = userEvent.setup();

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const input = document.getElementById('webhookDlqRetentionDays');
      expect(input).toHaveValue(120);
      await user.clear(input!);
      await user.type(input!, '200');
      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({ webhookDlqRetentionDays: 200 }),
          })
        );
      });
    });

    it('sends null when cleared, so failures follow the webhook window', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      const user = userEvent.setup();

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      await user.clear(document.getElementById('webhookDlqRetentionDays')!);
      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({ webhookDlqRetentionDays: null }),
          })
        );
      });
    });
  });

  // ── Error handling ──────────────────────────────────────────────────────

  describe('Error handling', () => {
    it('displays API error message on submission failure', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(
        new APIClientError('Budget exceeds maximum allowed value')
      );

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(screen.getByText('Budget exceeds maximum allowed value')).toBeInTheDocument();
      });
    });

    it('drops an old server error when the next press is stopped by client validation (§124)', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(new APIClientError('Something broke'));

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const save = screen.getByRole('button', { name: /save settings/i });
      await act(async () => {
        fireEvent.submit(save.closest('form')!);
      });
      expect(await screen.findByRole('alert')).toHaveTextContent('Something broke');

      // Now a value the form itself refuses, so the press never reaches the server
      fireEvent.change(document.getElementById('globalMonthlyBudgetUsd')!, {
        target: { value: '-5' },
      });
      await act(async () => {
        fireEvent.submit(save.closest('form')!);
      });

      await waitFor(() => expect(screen.queryByText('Something broke')).not.toBeInTheDocument());
      expect(apiClient.patch).toHaveBeenCalledTimes(1);
    });

    it('shows a failed save beside the sticky Save button, not at the top of the page (§124)', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(new APIClientError('Something broke'));

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const save = screen.getByRole('button', { name: /save settings/i });
      await act(async () => {
        fireEvent.submit(save.closest('form')!);
      });

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Something broke');
      expect(alert).toHaveClass('bg-red-50');
      expect(save.closest('.sticky')).toContainElement(alert);
      expect(alert).toHaveFocus();
    });

    it('puts fields the server rejected under those fields, mapping its paths to them (§124)', async () => {
      // validateRequestBody's { errors: [{ path, message }] } shape
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(
        Object.assign(new APIClientError('Invalid request body', 'VALIDATION_ERROR', 400), {
          details: {
            errors: [
              { path: 'defaultApprovalTimeoutMs', message: 'Timeout is too long' },
              { path: 'globalMonthlyBudgetUsd', message: 'Budget is over the install cap' },
              { path: 'escalationConfig.emailAddresses.0', message: 'Not a deliverable address' },
            ],
          },
        })
      );

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const save = screen.getByRole('button', { name: /save settings/i });
      await act(async () => {
        fireEvent.submit(save.closest('form')!);
      });

      // Each mapped path lands under its own field, under the form's name for it
      expect(await screen.findByText('Timeout is too long')).toBeInTheDocument();
      expect(screen.getByText('Budget is over the install cap')).toBeInTheDocument();
      // The list has no field in the form, so its message joins the summary
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('2 fields need fixing. Not a deliverable address');
      expect(save.closest('.sticky')).toContainElement(alert);
      // Focus goes to the first rejected field on the page (budget sits above the timeout)
      await waitFor(() => expect(document.getElementById('globalMonthlyBudgetUsd')).toHaveFocus());
    });

    it("says a rejected select's message by Save, since the select shows none of its own (§124)", async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(
        Object.assign(new APIClientError('Invalid request body', 'VALIDATION_ERROR', 400), {
          details: { errors: [{ path: 'inputGuardMode', message: 'Unknown guard mode' }] },
        })
      );

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const save = screen.getByRole('button', { name: /save settings/i });
      await act(async () => {
        fireEvent.submit(save.closest('form')!);
      });

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Unknown guard mode');
      expect(alert).not.toHaveTextContent(/field needs fixing/);
      await waitFor(() => expect(alert).toHaveFocus());
    });

    it('displays generic error for non-API errors', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(new Error('network failure'));

      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(screen.getByText(/could not save settings/i)).toBeInTheDocument();
      });
    });
  });

  // ── Hybrid search controls ──────────────────────────────────────────────

  describe('Hybrid search', () => {
    it('renders the hybrid toggle unchecked when settings have no hybridEnabled', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      expect(toggle).not.toBeChecked();
    });

    it('renders the hybrid toggle checked when settings have hybridEnabled: true', () => {
      const HYBRID_SETTINGS: OrchestrationSettings = {
        ...FULL_SETTINGS,
        searchConfig: {
          keywordBoostWeight: -0.02,
          vectorWeight: 1.0,
          hybridEnabled: true,
          bm25Weight: 0.7,
        },
      };
      render(<SettingsForm initialSettings={HYBRID_SETTINGS} />);
      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      expect(toggle).toBeChecked();
      expect(document.getElementById('bm25Weight')).toHaveValue(0.7);
    });

    it('disables the BM25 weight input when hybrid is off', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      const bm25 = document.getElementById('bm25Weight') as HTMLInputElement;
      expect(bm25).toBeDisabled();
    });

    it('enables BM25 weight input after toggling hybrid on', async () => {
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      const bm25 = document.getElementById('bm25Weight') as HTMLInputElement;
      expect(bm25).toBeDisabled();

      await user.click(toggle);

      expect(toggle).toBeChecked();
      expect(bm25).toBeEnabled();
    });

    it('disables the legacy keyword boost input when hybrid is on', () => {
      const HYBRID_SETTINGS: OrchestrationSettings = {
        ...FULL_SETTINGS,
        searchConfig: {
          keywordBoostWeight: -0.02,
          vectorWeight: 1.0,
          hybridEnabled: true,
        },
      };
      render(<SettingsForm initialSettings={HYBRID_SETTINGS} />);
      const keyword = document.getElementById('keywordBoostWeight') as HTMLInputElement;
      expect(keyword).toBeDisabled();
      expect(screen.getByText(/Inactive — hybrid mode is on/i)).toBeInTheDocument();
    });

    it('submits hybridEnabled: true and bm25Weight when toggle is on', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      await user.click(toggle);

      const bm25 = document.getElementById('bm25Weight') as HTMLInputElement;
      await user.clear(bm25);
      await user.type(bm25, '0.5');

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({
              searchConfig: expect.objectContaining({
                hybridEnabled: true,
                bm25Weight: 0.5,
              }),
            }),
          })
        );
      });
    });

    it('defaults bm25Weight to 1.0 in payload when hybrid is enabled with empty input', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      await user.click(toggle);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({
              searchConfig: expect.objectContaining({
                hybridEnabled: true,
                bm25Weight: 1.0,
              }),
            }),
          })
        );
      });
    });

    it('persists hybridEnabled even when the legacy weights are blank (regression)', async () => {
      // Regression for a bug where toggling hybrid on without filling the
      // vector-only weights silently dropped searchConfig to null.
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={EMPTY_SETTINGS} />);

      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      await user.click(toggle);

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalled();
      });
      const lastCall = vi.mocked(apiClient.patch).mock.calls[0];
      const body = (lastCall[1] as { body: { searchConfig: unknown } }).body;
      expect(body.searchConfig).not.toBeNull();
      expect(body.searchConfig).toEqual({ hybridEnabled: true, bm25Weight: 1.0 });
    });

    it('shows validation error when bm25Weight is above 2.0', async () => {
      const user = userEvent.setup();
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const toggle = screen.getByRole('checkbox', { name: /enable hybrid search/i });
      await user.click(toggle);

      const bm25 = document.getElementById('bm25Weight') as HTMLInputElement;
      await user.clear(bm25);
      await user.type(bm25, '5');

      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      // The submit must not have called the API (validation should block it)
      await waitFor(() => {
        const bm25Now = document.getElementById('bm25Weight') as HTMLInputElement;
        expect(bm25Now.value).toBe('5');
      });
      expect(apiClient.patch).not.toHaveBeenCalled();
    });
  });

  // ── Button state ────────────────────────────────────────────────────────

  describe('Button state', () => {
    it('disables save button when form is pristine', () => {
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      expect(screen.getByRole('button', { name: /save settings/i })).toBeDisabled();
    });

    it('enables save button when form is dirty', async () => {
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const budgetInput = document.getElementById('globalMonthlyBudgetUsd') as HTMLInputElement;
      await user.clear(budgetInput);
      await user.type(budgetInput, '1000');

      expect(screen.getByRole('button', { name: /save settings/i })).toBeEnabled();
    });
  });

  // ── Escalation section ──────────────────────────────────────────────────

  describe('Escalation section', () => {
    it('renders escalation checkbox unchecked by default (no escalationConfig)', () => {
      // Arrange
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      // Assert: checkbox for enabling escalation is rendered and unchecked
      const checkbox = screen.getByRole('checkbox', {
        name: /enable escalation notifications/i,
      });
      expect(checkbox).toBeInTheDocument();
      expect(checkbox).not.toBeChecked();
    });

    it('renders escalation checkbox checked when escalationConfig is present', () => {
      // Arrange
      const settingsWithEscalation: OrchestrationSettings = {
        ...FULL_SETTINGS,
        escalationConfig: {
          emailAddresses: ['admin@example.com'],
          notifyOnPriority: 'all',
        },
      };
      render(<SettingsForm initialSettings={settingsWithEscalation} />);

      // Assert
      const checkbox = screen.getByRole('checkbox', {
        name: /enable escalation notifications/i,
      });
      expect(checkbox).toBeChecked();
    });

    it('adds email to escalation list when Add button is clicked', async () => {
      // Arrange
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      // Act: type an email and click Add
      const emailInput = screen.getByPlaceholderText(/add email address/i);
      await user.type(emailInput, 'ops@example.com');
      await user.click(screen.getByRole('button', { name: /^add$/i }));

      // Assert: email appears as a tag
      await waitFor(() => {
        expect(screen.getByText('ops@example.com')).toBeInTheDocument();
      });
    });

    it('adds email when Enter key is pressed in email input', async () => {
      // Arrange
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      // Act: type email and press Enter
      const emailInput = screen.getByPlaceholderText(/add email address/i);
      await user.type(emailInput, 'enter@example.com{Enter}');

      // Assert: email appears as tag
      await waitFor(() => {
        expect(screen.getByText('enter@example.com')).toBeInTheDocument();
      });
    });

    it('does not add duplicate email', async () => {
      // Arrange
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      const emailInput = screen.getByPlaceholderText(/add email address/i);

      // Add email once
      await user.type(emailInput, 'dup@example.com');
      await user.click(screen.getByRole('button', { name: /^add$/i }));
      await waitFor(() => expect(screen.getByText('dup@example.com')).toBeInTheDocument());

      // Act: try to add the same email again
      await user.type(emailInput, 'dup@example.com');
      await user.click(screen.getByRole('button', { name: /^add$/i }));

      // Assert: only one tag with that email
      await waitFor(() => {
        const tags = screen.getAllByText('dup@example.com');
        expect(tags).toHaveLength(1);
      });
    });

    it('removes email tag when X button is clicked', async () => {
      // Arrange: start with an email already in the list
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      // Add email first
      const emailInput = screen.getByPlaceholderText(/add email address/i);
      await user.type(emailInput, 'remove@example.com');
      await user.click(screen.getByRole('button', { name: /^add$/i }));
      await waitFor(() => expect(screen.getByText('remove@example.com')).toBeInTheDocument());

      // Act: click the X button on the tag (the SVG button inside the span)
      const tag = screen.getByText('remove@example.com').closest('span');
      const removeBtn = tag?.querySelector('button');
      expect(removeBtn).not.toBeNull();
      await user.click(removeBtn!);

      // Assert: email tag is gone
      await waitFor(() => {
        expect(screen.queryByText('remove@example.com')).not.toBeInTheDocument();
      });
    });

    it('includes escalationConfig in payload when enabled with emails', async () => {
      // Arrange
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);

      // Enable escalation
      const checkbox = screen.getByRole('checkbox', {
        name: /enable escalation notifications/i,
      });
      await user.click(checkbox);

      // Add email
      const emailInput = screen.getByPlaceholderText(/add email address/i);
      await user.type(emailInput, 'escalate@example.com');
      await user.click(screen.getByRole('button', { name: /^add$/i }));
      await waitFor(() => expect(screen.getByText('escalate@example.com')).toBeInTheDocument());

      // Submit
      const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      // Assert: escalationConfig is included in payload
      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/settings'),
          expect.objectContaining({
            body: expect.objectContaining({
              escalationConfig: expect.objectContaining({
                emailAddresses: ['escalate@example.com'],
                notifyOnPriority: 'all',
              }),
            }),
          })
        );
      });
    });

    // t-899: the list is a versioned save. It is sent, with the version the
    // page loaded as If-Match, only when this page changed it.
    describe('a versioned save of the list (t-899)', () => {
      const WITH_LIST: OrchestrationSettings = {
        ...FULL_SETTINGS,
        escalationConfig: { emailAddresses: ['admin@example.com'], notifyOnPriority: 'all' },
        escalationVersion: '"v1"',
      };

      async function submit() {
        const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
        await act(async () => {
          fireEvent.submit(form!);
        });
      }

      async function addEmail(user: ReturnType<typeof userEvent.setup>, address: string) {
        await user.type(screen.getByPlaceholderText(/add email address/i), address);
        await user.click(screen.getByRole('button', { name: /^add$/i }));
      }

      type PatchCall = [
        string,
        { body: Record<string, unknown>; options?: { headers?: Record<string, string> } },
      ];
      const lastPatch = async () => {
        const { apiClient } = await import('@/lib/api/client');
        return vi.mocked(apiClient.patch).mock.calls.at(-1) as unknown as PatchCall;
      };

      it('leaves the list out, and sends no If-Match, when it was not changed', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({});
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalled());
        const [, options] = await lastPatch();
        expect(options.body).not.toHaveProperty('escalationConfig');
        expect(options.options?.headers?.['If-Match']).toBeUndefined();
      });

      it('sends the list with the version it loaded when an address was added', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({});
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await addEmail(user, 'ops@example.com');
        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalled());
        const [, options] = await lastPatch();
        expect(options.options?.headers?.['If-Match']).toBe('"v1"');
        expect(options.body.escalationConfig).toMatchObject({
          emailAddresses: ['admin@example.com', 'ops@example.com'],
        });
      });

      it('sends null with the version it loaded when escalation is switched off', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({});
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await user.click(
          screen.getByRole('checkbox', { name: /enable escalation notifications/i })
        );
        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalled());
        const [, options] = await lastPatch();
        expect(options.body.escalationConfig).toBeNull();
        expect(options.options?.headers?.['If-Match']).toBe('"v1"');
      });

      it('sends the version the last save returned on the next change', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ escalationVersion: '"v2"' });
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await addEmail(user, 'ops@example.com');
        await submit();
        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(1));
        await addEmail(user, 'oncall@example.com');
        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(2));
        const [, options] = await lastPatch();
        expect(options.options?.headers?.['If-Match']).toBe('"v2"');
      });

      it('keeps the version it loaded after a save that left the list alone', async () => {
        // The response to an unrelated save carries the list's current
        // version, which may be past an erasure this page still shows.
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ escalationVersion: '"after-erasure"' });
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await submit();
        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(1));
        await addEmail(user, 'ops@example.com');
        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(2));
        const [, options] = await lastPatch();
        expect(options.options?.headers?.['If-Match']).toBe('"v1"');
      });

      it('sends the list again when it is changed back after a save (measured from the last save)', async () => {
        // Round 3: the form's defaults stay at page load after a save, so a
        // change back to the loaded value must still be seen as a change.
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ escalationVersion: '"v2"' });
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);
        const toggle = () =>
          user.click(screen.getByRole('checkbox', { name: /enable escalation notifications/i }));

        await toggle();
        await submit();
        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(1));
        await toggle();
        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(2));
        const [, options] = await lastPatch();
        expect(options.body.escalationConfig).toMatchObject({
          emailAddresses: ['admin@example.com'],
        });
        expect(options.options?.headers?.['If-Match']).toBe('"v2"');
      });

      it('does not resend the list on a later save that leaves it as last saved', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ escalationVersion: '"v2"' });
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await addEmail(user, 'ops@example.com');
        await submit();
        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(1));
        await submit();

        await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(2));
        const [, options] = await lastPatch();
        expect(options.body).not.toHaveProperty('escalationConfig');
        expect(options.options?.headers?.['If-Match']).toBeUndefined();
      });

      it('says the list changed, and keeps what was typed, when the save is refused as stale', async () => {
        const { apiClient, APIClientError } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockRejectedValue(
          new APIClientError('This changed since you opened it.', 'STALE_RECORD', 412)
        );
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={WITH_LIST} />);

        await addEmail(user, 'ops@example.com');
        await submit();

        const notice = await screen.findByRole('alert');
        expect(notice).toHaveTextContent(/the escalation list changed since you opened it/i);
        expect(notice).toHaveTextContent(/nothing was saved/i);
        expect(screen.getByRole('button', { name: /reload/i })).toBeInTheDocument();
        expect(screen.getByText('ops@example.com')).toBeInTheDocument();
        // Red, beside Save, and focused (§124): the owner missed it at the top in amber
        expect(notice).toHaveClass('bg-red-50');
        expect(
          screen.getByRole('button', { name: /save settings/i }).closest('.sticky')
        ).toContainElement(notice);
        expect(notice).toHaveFocus();
      });
    });

    // t-791: erasing the list's only recipient leaves it empty with the webhook
    // kept. Saving that as "off" would drop the webhook without anyone
    // choosing to, so the form asks for an address instead.
    describe('enabled with no recipients (t-791)', () => {
      const emptied: OrchestrationSettings = {
        ...FULL_SETTINGS,
        escalationConfig: {
          emailAddresses: [],
          webhookUrl: 'https://hooks.example.com/escalate',
          notifyOnPriority: 'high',
        },
      };

      async function submit() {
        const form = screen.getByRole('button', { name: /save settings/i }).closest('form');
        await act(async () => {
          fireEvent.submit(form!);
        });
      }

      it('refuses to save and asks for an address, rather than PATCHing the config away', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
        render(<SettingsForm initialSettings={emptied} />);
        expect(
          screen.getByRole('checkbox', { name: /enable escalation notifications/i })
        ).toBeChecked();

        await submit();

        expect(
          await screen.findByText(
            'Add at least one email address, or turn escalation notifications off.'
          )
        ).toBeInTheDocument();
        expect(apiClient.patch).not.toHaveBeenCalled();
        // Focused, so on a long page the refusal is not a save that did nothing
        expect(
          screen.getByRole('checkbox', { name: /enable escalation notifications/i })
        ).toHaveFocus();
      });

      it('clears the error when an address is added, and then saves it with the kept webhook', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={emptied} />);
        await submit();
        await screen.findByText(/add at least one email address/i);

        await user.type(screen.getByPlaceholderText(/add email address/i), 'ops@example.com');
        await user.click(screen.getByRole('button', { name: /^add$/i }));

        expect(screen.queryByText(/add at least one email address/i)).not.toBeInTheDocument();
        await submit();
        await waitFor(() => {
          expect(apiClient.patch).toHaveBeenCalledWith(
            expect.stringContaining('/settings'),
            expect.objectContaining({
              body: expect.objectContaining({
                escalationConfig: {
                  emailAddresses: ['ops@example.com'],
                  notifyOnPriority: 'high',
                  webhookUrl: 'https://hooks.example.com/escalate',
                },
              }),
            })
          );
        });
      });

      it('saves null once escalation is turned off: the deliberate way to drop it', async () => {
        const { apiClient } = await import('@/lib/api/client');
        vi.mocked(apiClient.patch).mockResolvedValue({ success: true });
        const user = userEvent.setup();
        render(<SettingsForm initialSettings={emptied} />);

        await user.click(
          screen.getByRole('checkbox', { name: /enable escalation notifications/i })
        );
        await submit();

        await waitFor(() => {
          expect(apiClient.patch).toHaveBeenCalledWith(
            expect.stringContaining('/settings'),
            expect.objectContaining({
              body: expect.objectContaining({ escalationConfig: null }),
            })
          );
        });
        expect(screen.queryByText(/add at least one email address/i)).not.toBeInTheDocument();
      });
    });

    it('initialises email list from escalationConfig.emailAddresses', () => {
      // Arrange
      const settingsWithEscalation: OrchestrationSettings = {
        ...FULL_SETTINGS,
        escalationConfig: {
          emailAddresses: ['pre@example.com', 'loaded@example.com'],
          notifyOnPriority: 'high',
        },
      };

      render(<SettingsForm initialSettings={settingsWithEscalation} />);

      // Assert: both pre-loaded emails are shown as tags
      expect(screen.getByText('pre@example.com')).toBeInTheDocument();
      expect(screen.getByText('loaded@example.com')).toBeInTheDocument();
    });
  });

  // ── Read-only outside the install org ───────────────────────────────────

  describe('read-only outside the install org (§107 t-753)', () => {
    it('keeps Save disabled after the form is made dirty, where the editable form enables it, and never PATCHes', async () => {
      const user = userEvent.setup();

      // Contrast: same fixture and same edit, no provider -> Save enabled
      const editable = render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      const editableBudget = document.getElementById('globalMonthlyBudgetUsd') as HTMLInputElement;
      await user.clear(editableBudget);
      await user.type(editableBudget, '1000');
      expect(screen.getByRole('button', { name: /save settings/i })).toBeEnabled();
      editable.unmount();

      render(
        <SharedSettingsAccessProvider readOnly canSwitch>
          <SettingsForm initialSettings={FULL_SETTINGS} />
        </SharedSettingsAccessProvider>
      );
      const budget = document.getElementById('globalMonthlyBudgetUsd') as HTMLInputElement;
      await user.clear(budget);
      await user.type(budget, '1000');
      // Dirty, so `!hasChanges` cannot be why Save is disabled
      expect(budget).toHaveValue(1000);

      const save = screen.getByRole('button', { name: /save settings/i });
      expect(save).toBeDisabled();
      expect(
        screen.getByText('Read-only here: changes save from the install organisation.')
      ).toBeInTheDocument();
      await user.click(save);
      expect(apiClient.patch).not.toHaveBeenCalled();
      // The settings themselves stay visible
      expect(screen.getByText('Safety')).toBeInTheDocument();
    });
  });

  // t-964: the owner's §124 ship check. Vector weight 15 got the browser's own
  // "must be less than or equal to 2" bubble, not the shared save error.
  describe('a save its own validation blocks', () => {
    it('shows the message under the field and the count by Save, focused there, sending nothing', async () => {
      Element.prototype.scrollIntoView = vi.fn();
      const { apiClient } = await import('@/lib/api/client');
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      const vectorWeight = document.getElementById('vectorWeight') as HTMLInputElement;
      expect(vectorWeight.closest('form')).toHaveAttribute('novalidate');

      await user.clear(vectorWeight);
      await user.type(vectorWeight, '15');
      const save = screen.getByRole('button', { name: /save settings/i });
      await user.click(save);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('1 field needs fixing.');
      expect(alert.nextElementSibling).toContainElement(save);
      const message = vectorWeight.parentElement!.querySelector('p.text-tone-danger-foreground');
      expect(message?.textContent).toMatch(/2/);
      await waitFor(() => expect(vectorWeight).toHaveFocus());
      expect(apiClient.patch).not.toHaveBeenCalled();
    });

    it('blocks a budget the browser could not read as a number, instead of saving no cap', async () => {
      Element.prototype.scrollIntoView = vi.fn();
      const { apiClient } = await import('@/lib/api/client');
      const user = userEvent.setup();
      render(<SettingsForm initialSettings={FULL_SETTINGS} />);
      const budget = document.getElementById('globalMonthlyBudgetUsd') as HTMLInputElement;
      // What a browser reports for "1,000" typed into a number input: the value
      // reads as '', which the schema takes for a blank (no cap).
      await user.clear(budget);
      Object.defineProperty(budget, 'validity', { value: { badInput: true } });

      await user.click(screen.getByRole('button', { name: /save settings/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('1 field needs a number.');
      await waitFor(() => expect(budget).toHaveFocus());
      expect(apiClient.patch).not.toHaveBeenCalled();
    });
  });
});
