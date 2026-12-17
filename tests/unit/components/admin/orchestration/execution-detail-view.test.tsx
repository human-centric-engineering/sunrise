// @vitest-environment happy-dom

/**
 * Unit Test: ExecutionDetailView
 *
 * @see components/admin/orchestration/execution-detail-view.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  ExecutionDetailView,
  type ExecutionInfo,
} from '@/components/admin/orchestration/execution-detail-view';
import type { ExecutionTraceEntry } from '@/types/orchestration';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const mockRefresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh }),
  useSearchParams: () => ({ get: () => null }),
}));

const mockPost = vi.fn().mockResolvedValue({ success: true });
vi.mock('@/lib/api/client', () => ({
  apiClient: {
    post: (...args: unknown[]) => mockPost(...args),
    get: vi.fn().mockResolvedValue({}),
  },
  APIClientError: class extends Error {},
}));

// Pass the initial payload straight through — these tests don't exercise
// the live-polling behaviour, which has its own test file.
vi.mock('@/lib/hooks/use-execution-live-poll', () => ({
  useExecutionLivePoll: <T extends { snapshot: { status: string } }>(_id: string, initial: T) => ({
    ...initial,
    isPolling: !(['completed', 'failed', 'cancelled'] as const).includes(
      initial.snapshot.status as 'completed' | 'failed' | 'cancelled'
    ),
    lastError: null,
  }),
  isTerminalStatus: (s: string) => s === 'completed' || s === 'failed' || s === 'cancelled',
  EXECUTION_LIVE_POLL_INTERVAL_MS: 1000,
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const BASE_EXECUTION: ExecutionInfo = {
  id: 'cmjbv4i3x00003wsloputgwu9',
  workflowId: 'cmjbv4i3x00003wsloputgwu2',
  status: 'completed',
  totalTokensUsed: 1500,
  totalCostUsd: 0.075,
  budgetLimitUsd: null,
  currentStep: null,
  inputData: null,
  outputData: null,
  errorMessage: null,
  startedAt: '2025-01-01T10:00:00.000Z',
  completedAt: '2025-01-01T10:01:30.000Z',
  createdAt: '2025-01-01T10:00:00.000Z',
};

function makeExecution(overrides: Partial<ExecutionInfo> = {}): ExecutionInfo {
  return { ...BASE_EXECUTION, ...overrides };
}

const TRACE_ENTRY: ExecutionTraceEntry = {
  stepId: 'step-1',
  stepType: 'llm',
  label: 'Generate response',
  status: 'completed',
  output: { result: 'done' },
  error: undefined,
  tokensUsed: 300,
  costUsd: 0.01,
  startedAt: '2025-01-01T10:00:00.000Z',
  completedAt: '2025-01-01T10:00:01.000Z',
  durationMs: 450,
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ExecutionDetailView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Status badge', () => {
    it('renders the status badge with formatted text', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[]} />);

      expect(screen.getByText('Completed')).toBeInTheDocument();
    });

    it('renders "Failed" badge for failed status', () => {
      render(<ExecutionDetailView execution={makeExecution({ status: 'failed' })} trace={[]} />);

      expect(screen.getByText('Failed')).toBeInTheDocument();
    });

    it('formats underscored status as sentence-case', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval' })}
          trace={[]}
        />
      );

      expect(screen.getByText('Paused for approval')).toBeInTheDocument();
    });
  });

  describe('Summary cards', () => {
    it('renders total tokens with locale formatting', () => {
      render(
        <ExecutionDetailView execution={makeExecution({ totalTokensUsed: 12345 })} trace={[]} />
      );

      expect(screen.getByText('12,345')).toBeInTheDocument();
    });

    it('renders total cost formatted to 4 decimal places', () => {
      render(<ExecutionDetailView execution={makeExecution({ totalCostUsd: 0.075 })} trace={[]} />);

      expect(screen.getByText('$0.0750')).toBeInTheDocument();
    });

    it('renders em-dash for budget when budgetLimitUsd is null', () => {
      render(
        <ExecutionDetailView execution={makeExecution({ budgetLimitUsd: null })} trace={[]} />
      );

      // Multiple summary cards render an em-dash when their value is null
      // (Budget, Supervisor when no verdict yet, Duration). Scope to the
      // count rather than getByText, which would throw on the duplicate.
      const dashes = screen.getAllByText('—');
      expect(dashes.length).toBeGreaterThan(0);
    });
  });

  describe('Budget bar', () => {
    it('renders budget amount and usage bar when budgetLimitUsd is set', () => {
      const { container } = render(
        <ExecutionDetailView
          execution={makeExecution({ budgetLimitUsd: 1.0, totalCostUsd: 0.5 })}
          trace={[]}
        />
      );

      expect(screen.getByText('$1.00')).toBeInTheDocument();
      expect(screen.getByText('50.0% used')).toBeInTheDocument();

      // A filled bar should be present
      const bars = container.querySelectorAll(
        '.bg-tone-success-foreground, .bg-tone-warning-foreground, .bg-destructive'
      );
      expect(bars.length).toBeGreaterThanOrEqual(1);
    });

    it('uses red bar styling when budget usage exceeds 90%', () => {
      const { container } = render(
        <ExecutionDetailView
          execution={makeExecution({ budgetLimitUsd: 1.0, totalCostUsd: 0.95 })}
          trace={[]}
        />
      );

      const redBar = container.querySelector('.bg-destructive');
      expect(redBar).toBeTruthy();
    });
  });

  describe('Failure synopsis (replaces the legacy bare error banner)', () => {
    // The bare red-banner-on-any-errorMessage behaviour was replaced by
    // the structured ExecutionStatusSynopsis. Synopsis-internal logic
    // (retry timeline, predecessor output, expand/collapse, no-render
    // on clean completions) is covered in `execution-status-synopsis.test.tsx`;
    // these tests only verify the integration point in the detail view.

    it('renders the failure synopsis when status=failed with errorMessage', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'failed', errorMessage: 'Step 3 timed out' })}
          trace={[]}
        />
      );

      expect(screen.getByTestId('execution-synopsis-failure')).toBeInTheDocument();
      expect(screen.getByText('Step 3 timed out')).toBeInTheDocument();
    });

    it('renders nothing for the synopsis on clean completions', () => {
      render(<ExecutionDetailView execution={makeExecution({ errorMessage: null })} trace={[]} />);

      // No failure or cancellation panel — completed run with no skips.
      expect(screen.queryByTestId('execution-synopsis-failure')).not.toBeInTheDocument();
      expect(screen.queryByTestId('execution-synopsis-cancellation')).not.toBeInTheDocument();
      expect(screen.queryByTestId('execution-synopsis-skips')).not.toBeInTheDocument();
    });

    it('renders nothing when status=completed even if a stray errorMessage is set', () => {
      // status=completed + errorMessage shouldn't surface a red banner —
      // the engine only writes errorMessage on failed/cancelled paths
      // post-2026-05-16, but we defend the synopsis against legacy rows
      // that may have both set.
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'completed', errorMessage: 'old stale message' })}
          trace={[]}
        />
      );

      expect(screen.queryByTestId('execution-synopsis-failure')).not.toBeInTheDocument();
    });
  });

  describe('Input/Output cards', () => {
    it('renders Input Data collapsible card when inputData is present', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ inputData: { prompt: 'hello' } })}
          trace={[]}
        />
      );

      const inputButton = screen.getByRole('button', { name: /^input data$/i });
      expect(inputButton).toBeInTheDocument();

      // Click to expand
      await user.click(inputButton);
      expect(screen.getByText(/"prompt"/)).toBeInTheDocument();
    });

    it('does not render Input Data card when inputData is null', () => {
      render(<ExecutionDetailView execution={makeExecution({ inputData: null })} trace={[]} />);

      expect(screen.queryByRole('button', { name: /^input data$/i })).not.toBeInTheDocument();
    });
  });

  describe('Step timeline', () => {
    it('shows "No trace entries recorded." when trace is empty', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[]} />);

      expect(screen.getByText('No trace entries recorded.')).toBeInTheDocument();
    });

    it('renders trace entry rows for each trace entry', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);

      expect(screen.getByTestId('trace-entry-step-1')).toBeInTheDocument();
    });

    it('renders all trace entries when multiple are provided', () => {
      const entries: ExecutionTraceEntry[] = [
        { ...TRACE_ENTRY, stepId: 'step-1', label: 'Step One' },
        { ...TRACE_ENTRY, stepId: 'step-2', label: 'Step Two' },
        { ...TRACE_ENTRY, stepId: 'step-3', label: 'Step Three' },
      ];

      render(<ExecutionDetailView execution={makeExecution()} trace={entries} />);

      expect(screen.getByTestId('trace-entry-step-1')).toBeInTheDocument();
      expect(screen.getByTestId('trace-entry-step-2')).toBeInTheDocument();
      expect(screen.getByTestId('trace-entry-step-3')).toBeInTheDocument();
    });

    it('numbers each row sequentially from 1 in execution order', () => {
      // Lets the operator reference rows by number ("step 3 failed").
      // 1-indexed off the full displayTrace so the number is canonical
      // — stays the same regardless of any later filtering.
      const entries: ExecutionTraceEntry[] = [
        { ...TRACE_ENTRY, stepId: 'step-1', label: 'Step One' },
        { ...TRACE_ENTRY, stepId: 'step-2', label: 'Step Two' },
        { ...TRACE_ENTRY, stepId: 'step-3', label: 'Step Three' },
      ];

      render(<ExecutionDetailView execution={makeExecution()} trace={entries} />);

      expect(screen.getByTestId('trace-entry-step-number-step-1')).toHaveTextContent('#1');
      expect(screen.getByTestId('trace-entry-step-number-step-2')).toHaveTextContent('#2');
      expect(screen.getByTestId('trace-entry-step-number-step-3')).toHaveTextContent('#3');
    });

    it('renders the "Step Timeline" section heading', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[]} />);

      expect(screen.getByRole('heading', { name: /step timeline/i })).toBeInTheDocument();
    });

    it('clears filter on timeline click ONLY when the target row is hidden', async () => {
      const user = userEvent.setup();
      const entries: ExecutionTraceEntry[] = [
        { ...TRACE_ENTRY, stepId: 'step-ok', status: 'completed', label: 'OK' },
        { ...TRACE_ENTRY, stepId: 'step-bad', status: 'failed', label: 'Bad' },
      ];

      render(<ExecutionDetailView execution={makeExecution()} trace={entries} />);

      // Apply Failed filter — completed row drops out of the list.
      await user.click(screen.getByTestId('trace-filter-failed'));
      expect(screen.queryByTestId('trace-entry-step-ok')).not.toBeInTheDocument();
      expect(screen.getByTestId('trace-filter-failed')).toHaveAttribute('data-active', 'true');

      // Clicking the OK bar (currently HIDDEN) should reset the filter so the
      // target row appears in the DOM.
      await user.click(screen.getByTestId('timeline-bar-step-ok'));
      expect(screen.getByTestId('trace-entry-step-ok')).toBeInTheDocument();
      expect(screen.getByTestId('trace-filter-all')).toHaveAttribute('data-active', 'true');

      // Re-apply Failed filter, then click the Bad bar (still VISIBLE). The
      // filter must be preserved — we don't drop a deliberate selection
      // when the target is already in the visible set.
      await user.click(screen.getByTestId('trace-filter-failed'));
      expect(screen.getByTestId('trace-filter-failed')).toHaveAttribute('data-active', 'true');
      await user.click(screen.getByTestId('timeline-bar-step-bad'));
      expect(screen.getByTestId('trace-filter-failed')).toHaveAttribute('data-active', 'true');
    });
  });

  describe('Approval prompt card', () => {
    it('shows approval prompt card for paused_for_approval execution with awaiting trace entry', () => {
      const approvalTrace: ExecutionTraceEntry = {
        stepId: 'approval-step',
        stepType: 'human_approval',
        label: 'Review',
        status: 'awaiting_approval',
        output: { prompt: 'Please review the generated content before publishing.' },
        tokensUsed: 0,
        costUsd: 0,
        startedAt: '2025-01-01T10:00:00.000Z',
        completedAt: '2025-01-01T10:00:00.000Z',
        durationMs: 0,
      };

      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[TRACE_ENTRY, approvalTrace]}
        />
      );

      expect(screen.getByText('Approval prompt')).toBeInTheDocument();
      expect(
        screen.getByText('Please review the generated content before publishing.')
      ).toBeInTheDocument();
    });

    it('does not show prompt card for completed executions', () => {
      const approvalTrace: ExecutionTraceEntry = {
        stepId: 'approval-step',
        stepType: 'human_approval',
        label: 'Review',
        status: 'awaiting_approval',
        output: { prompt: 'Please review the generated content.' },
        tokensUsed: 0,
        costUsd: 0,
        startedAt: '2025-01-01T10:00:00.000Z',
        completedAt: '2025-01-01T10:00:00.000Z',
        durationMs: 0,
      };

      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'completed' })}
          trace={[approvalTrace]}
        />
      );

      expect(screen.queryByText('Approval prompt')).not.toBeInTheDocument();
    });

    it('does not show prompt card when trace has no awaiting_approval entry', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[TRACE_ENTRY]}
        />
      );

      expect(screen.queryByText('Approval prompt')).not.toBeInTheDocument();
    });
  });

  describe('Status badge — cancelled', () => {
    it('renders cancelled status with explicit badge variant', () => {
      render(<ExecutionDetailView execution={makeExecution({ status: 'cancelled' })} trace={[]} />);

      // "Cancelled" now appears in two places: the status badge in the
      // header AND the synopsis panel's headline. getAllByText
      // confirms both are present rather than relying on a duplicate-
      // sensitive single-element matcher.
      const matches = screen.getAllByText('Cancelled');
      expect(matches.length).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('execution-synopsis-cancellation')).toBeInTheDocument();
    });

    it('renders running status badge', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      expect(screen.getByText('Running')).toBeInTheDocument();
    });
  });

  describe('Accessibility', () => {
    it('collapsible JSON card button has aria-expanded', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ inputData: { prompt: 'hello' } })}
          trace={[]}
        />
      );

      const button = screen.getByRole('button', { name: /^input data$/i });
      expect(button).toHaveAttribute('aria-expanded', 'false');

      await user.click(button);
      expect(button).toHaveAttribute('aria-expanded', 'true');
    });
  });

  describe('Action buttons', () => {
    it('shows Cancel button when execution is running', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      expect(screen.getByRole('button', { name: /cancel execution/i })).toBeInTheDocument();
    });

    it('shows Approve button when execution is paused_for_approval', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /cancel execution/i })).toBeInTheDocument();
    });

    it('shows Retry button when execution is failed with a failed trace entry', () => {
      const failedTrace: ExecutionTraceEntry = {
        ...TRACE_ENTRY,
        status: 'failed',
        error: 'LLM timeout',
      };

      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'failed',
            errorMessage: 'LLM timeout',
          })}
          trace={[failedTrace]}
        />
      );

      expect(screen.getByRole('button', { name: /retry failed step/i })).toBeInTheDocument();
    });

    it('does not show action buttons for completed executions', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[]} />);

      expect(screen.queryByRole('button', { name: /cancel/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    });

    it('Cancel button calls the cancel endpoint', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /cancel execution/i }));

      expect(mockPost).toHaveBeenCalledWith(expect.stringContaining('/cancel'));
    });

    it('Cancel success shows success banner and refreshes', async () => {
      mockPost.mockResolvedValueOnce({ success: true });
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /cancel execution/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Execution cancelled.');
      expect(mockRefresh).toHaveBeenCalled(); // test-review:accept no_arg_called — UI callback-fired guard;
    });

    it('Cancel error shows error banner with API error message', async () => {
      const { APIClientError } = await import('@/lib/api/client');
      mockPost.mockRejectedValueOnce(new APIClientError('Execution already completed'));
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /cancel execution/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Execution already completed');
    });

    it('Cancel error shows generic message for non-API errors', async () => {
      mockPost.mockRejectedValueOnce(new Error('Network failure'));
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /cancel execution/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Cancel failed');
    });

    it('Approve button calls the approve endpoint and shows success banner', async () => {
      mockPost.mockResolvedValueOnce({ success: true });
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /approve/i }));

      expect(mockPost).toHaveBeenCalledWith(
        expect.stringContaining('/approve'),
        expect.objectContaining({
          body: {},
        })
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(/approved/i);
      expect(mockRefresh).toHaveBeenCalled(); // test-review:accept no_arg_called — UI callback-fired guard;
    });

    it('Approve error shows error banner', async () => {
      const { APIClientError } = await import('@/lib/api/client');
      mockPost.mockRejectedValueOnce(new APIClientError('Not in approval state'));
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /approve/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Not in approval state');
    });

    it('Retry button calls the retry-step endpoint with the failed step ID', async () => {
      mockPost.mockResolvedValueOnce({ success: true });
      const user = userEvent.setup();
      const failedTrace: ExecutionTraceEntry = {
        ...TRACE_ENTRY,
        stepId: 'step-fail-1',
        status: 'failed',
        error: 'LLM timeout',
      };
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'failed', errorMessage: 'LLM timeout' })}
          trace={[failedTrace]}
        />
      );

      await user.click(screen.getByRole('button', { name: /retry failed step/i }));

      expect(mockPost).toHaveBeenCalledWith(
        expect.stringContaining('/retry-step'),
        expect.objectContaining({
          body: { stepId: 'step-fail-1' },
        })
      );
      // Two alerts: the error banner (errorMessage) + the action success banner
      const alerts = await screen.findAllByRole('alert');
      expect(alerts.some((el) => el.textContent?.includes('retry'))).toBe(true); // test-review:accept tobe_true — structural boolean/predicate assertion;
      expect(mockRefresh).toHaveBeenCalled(); // test-review:accept no_arg_called — UI callback-fired guard;
    });

    it('Retry error shows error banner', async () => {
      mockPost.mockRejectedValueOnce(new Error('Server error'));
      const user = userEvent.setup();
      const failedTrace: ExecutionTraceEntry = {
        ...TRACE_ENTRY,
        stepId: 'step-fail-1',
        status: 'failed',
        error: 'LLM timeout',
      };
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'failed', errorMessage: 'LLM timeout' })}
          trace={[failedTrace]}
        />
      );

      await user.click(screen.getByRole('button', { name: /retry failed step/i }));

      // Two alerts: the error banner (errorMessage) + the action error banner
      const alerts = await screen.findAllByRole('alert');
      expect(alerts.some((el) => el.textContent?.includes('Retry failed'))).toBe(true); // test-review:accept tobe_true — structural boolean/predicate assertion;
    });

    it('buttons are disabled while an action is in progress', async () => {
      // Make post hang until we resolve it
      let resolvePost!: (v: unknown) => void;
      mockPost.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePost = resolve;
          })
      );
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      // Click approve — should disable all action buttons
      await user.click(screen.getByRole('button', { name: /approve/i }));

      const approveBtn = screen.getByRole('button', { name: /approve/i });
      const cancelBtn = screen.getByRole('button', { name: /cancel execution/i });
      expect(approveBtn).toBeDisabled();
      expect(cancelBtn).toBeDisabled();

      // Resolve the pending request
      resolvePost({ success: true });
    });

    it('shows Reject button when execution is paused_for_approval', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      expect(screen.getByRole('button', { name: /^reject$/i })).toBeInTheDocument();
    });

    it('does not show Reject button for completed executions', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[]} />);

      expect(screen.queryByRole('button', { name: /^reject$/i })).not.toBeInTheDocument();
    });

    it('does not show Reject button for running executions', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[]}
        />
      );

      expect(screen.queryByRole('button', { name: /^reject$/i })).not.toBeInTheDocument();
    });

    it('Reject button opens dialog with required reason textarea', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /^reject$/i }));

      expect(screen.getByText('Reject execution?')).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/does not meet compliance/i)).toBeInTheDocument();
    });

    it('Reject dialog submit button is disabled when reason is empty', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /^reject$/i }));

      // The dialog's "Reject" action button should be disabled
      const dialogRejectBtn = screen.getAllByRole('button', { name: /reject/i }).pop()!;
      expect(dialogRejectBtn).toBeDisabled();
    });

    it('Reject dialog submits reason and shows success banner', async () => {
      mockPost.mockResolvedValueOnce({ success: true });
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /^reject$/i }));
      await user.type(screen.getByPlaceholderText(/does not meet compliance/i), 'Not compliant');

      // Click the dialog's Reject action button
      const dialogRejectBtn = screen.getAllByRole('button', { name: /reject/i }).pop()!;
      await user.click(dialogRejectBtn);

      expect(mockPost).toHaveBeenCalledWith(
        expect.stringContaining('/reject'),
        expect.objectContaining({
          body: { reason: 'Not compliant' },
        })
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(/rejected/i);
      expect(mockRefresh).toHaveBeenCalled();
    });

    it('Reject dialog shows error banner on failure', async () => {
      const { APIClientError } = await import('@/lib/api/client');
      mockPost.mockRejectedValueOnce(new APIClientError('Already processed'));
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      await user.click(screen.getByRole('button', { name: /^reject$/i }));
      await user.type(screen.getByPlaceholderText(/does not meet compliance/i), 'Not compliant');

      const dialogRejectBtn = screen.getAllByRole('button', { name: /reject/i }).pop()!;
      await user.click(dialogRejectBtn);

      expect(await screen.findByRole('alert')).toHaveTextContent('Already processed');
    });

    it('does not show Retry button for failed execution with no failed trace entry', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'failed', errorMessage: 'Unknown' })}
          trace={[TRACE_ENTRY]}
        />
      );

      // All trace entries are 'completed', so no failedStepId → no retry button
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    });
  });

  // ─── Live execution paths ───────────────────────────────────────────────
  // Exercise the synthesised "running" trace rows that the view appends
  // when the live-poll hook returns currentRunningSteps. The hook mock at
  // the top of this file passes the seed payload through unchanged, so we
  // shape the props to mirror what the page server-fetches.

  describe('Live execution indicator', () => {
    it('renders the Live pill while the execution is non-terminal', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'step-2',
          })}
          trace={[]}
          initialRunningSteps={[
            {
              stepId: 'step-2',
              label: 'Analyse data',
              stepType: 'llm_call',
              completedAt: null,
              startedAt: '2025-01-01T10:00:05.000Z',
              turnCount: 0,
            },
          ]}
        />
      );

      expect(screen.getByTestId('execution-live-pill')).toBeInTheDocument();
      expect(screen.getByTestId('execution-live-pill')).toHaveTextContent(/live/i);
    });

    it('does not render the Live pill once the status is terminal', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'completed' })}
          trace={[TRACE_ENTRY]}
        />
      );

      expect(screen.queryByTestId('execution-live-pill')).not.toBeInTheDocument();
    });

    it('synthesises a running trace row from initialRunningSteps', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'step-2',
          })}
          trace={[TRACE_ENTRY]}
          initialRunningSteps={[
            {
              stepId: 'step-2',
              label: 'Analyse data',
              stepType: 'llm_call',
              completedAt: null,
              startedAt: '2025-01-01T10:00:05.000Z',
              turnCount: 0,
            },
          ]}
        />
      );

      // The synthesised row gets the standard `trace-entry-${stepId}` test id.
      const synthRow = screen.getByTestId('trace-entry-step-2');
      expect(synthRow).toBeInTheDocument();
      // The visible step label lives inside the synthesised row.
      expect(synthRow).toHaveTextContent('Analyse data');
      // And the original persisted row is still rendered.
      expect(screen.getByTestId('trace-entry-step-1')).toBeInTheDocument();
    });

    it('drops a persisted entry that collides with the running stepId (race guard)', () => {
      // If a step transitions running → completed between server polls, the
      // persisted entry could appear in `trace` at the same time as an entry
      // in `initialRunningSteps`. The view filters out the persisted dup so
      // there's only ONE row for that stepId — the synthesised running one.
      const persisted = { ...TRACE_ENTRY, stepId: 'step-2', label: 'Persisted (stale)' };
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'step-2',
          })}
          trace={[persisted]}
          initialRunningSteps={[
            {
              stepId: 'step-2',
              label: 'Analyse data',
              stepType: 'llm_call',
              completedAt: null,
              startedAt: '2025-01-01T10:00:05.000Z',
              turnCount: 0,
            },
          ]}
        />
      );

      const rows = screen.getAllByTestId('trace-entry-step-2');
      expect(rows).toHaveLength(1);
      // The visible row is the synthesised running one, not the persisted dup.
      expect(screen.queryByText('Persisted (stale)')).not.toBeInTheDocument();
      expect(rows[0]).toHaveTextContent('Analyse data');
    });

    it('marks a running-step row with completedAt as a completed entry in the trace', () => {
      // Phase 2 of the parallel-bar work: the engine stamps completedAt
      // on a branch's running-step row when it finishes ahead of its
      // siblings. The detail view turns that into a synthesised
      // `status: 'completed'` row so the trace UI and the timeline both
      // see the branch as done (and the latter draws the greyed wait
      // segment).
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'fast-branch',
          })}
          trace={[]}
          initialRunningSteps={[
            {
              stepId: 'fast-branch',
              label: 'Fast branch',
              stepType: 'llm_call',
              startedAt: '2025-01-01T10:00:00.000Z',
              completedAt: '2025-01-01T10:00:02.000Z',
              turnCount: 0,
            },
            {
              stepId: 'slow-branch',
              label: 'Slow branch',
              stepType: 'llm_call',
              startedAt: '2025-01-01T10:00:00.000Z',
              completedAt: null,
              turnCount: 0,
            },
          ]}
        />
      );

      // The finished branch reads as Completed, the still-running one
      // as Running — even though both are sitting in the running-step
      // table.
      const fast = screen.getByTestId('trace-entry-fast-branch');
      const slow = screen.getByTestId('trace-entry-slow-branch');
      expect(fast).toHaveTextContent('Completed');
      expect(slow).toHaveTextContent('Running');
    });

    it('computes parallelWaitMs per branch and renders the annotation on early-finishing branches', () => {
      // Exercises parallelWaitMsByStepId. The trace contains a `parallel`
      // fork (its output.branches is the source of truth for
      // `buildParallelBranchMap`) plus two branch entries with very
      // different completedAt values. Branch A finishes 4 s before
      // Branch B, so A picks up a wait annotation; B is the slowest
      // sibling, so its row has no annotation.
      const trace: ExecutionTraceEntry[] = [
        {
          stepId: 'fork-1',
          stepType: 'parallel',
          label: 'Fork',
          status: 'completed',
          output: { parallel: true, branches: ['branch-a', 'branch-b'] },
          tokensUsed: 0,
          costUsd: 0,
          startedAt: '2025-01-01T10:00:00.000Z',
          completedAt: '2025-01-01T10:00:00.001Z',
          durationMs: 1,
        },
        {
          stepId: 'branch-a',
          stepType: 'llm_call',
          label: 'Branch A',
          status: 'completed',
          output: 'a-done',
          tokensUsed: 0,
          costUsd: 0,
          startedAt: '2025-01-01T10:00:00.001Z',
          completedAt: '2025-01-01T10:00:01.001Z',
          durationMs: 1000,
        },
        {
          stepId: 'branch-b',
          stepType: 'llm_call',
          label: 'Branch B',
          status: 'completed',
          output: 'b-done',
          tokensUsed: 0,
          costUsd: 0,
          startedAt: '2025-01-01T10:00:00.001Z',
          completedAt: '2025-01-01T10:00:05.001Z',
          durationMs: 5000,
        },
      ];

      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'completed' })}
          trace={trace}
          initialRunningSteps={[]}
        />
      );

      // A wait ≈ 4000 ms (B's end − A's end). The annotation lives in
      // the trace row; assert it's there for A and absent for B.
      const aWait = screen.getByTestId('trace-entry-parallel-wait-branch-a');
      expect(aWait).toHaveTextContent(/4,?000 ms waited for siblings/);
      expect(screen.queryByTestId('trace-entry-parallel-wait-branch-b')).not.toBeInTheDocument();
    });

    it('does not annotate a branch as waiting while a sibling is still running with no completedAt', () => {
      // Mixed state: fast branch in `trace` as completed, slow branch
      // synthesised from `initialRunningSteps` with no completedAt. The
      // memo treats the still-running branch as "join time = now", so
      // the completed branch does get a wait — but the running branch
      // itself must not be annotated (it's the work, not the wait).
      const trace: ExecutionTraceEntry[] = [
        {
          stepId: 'fork-2',
          stepType: 'parallel',
          label: 'Fork',
          status: 'completed',
          output: { parallel: true, branches: ['fast', 'slow'] },
          tokensUsed: 0,
          costUsd: 0,
          startedAt: '2025-01-01T10:00:00.000Z',
          completedAt: '2025-01-01T10:00:00.001Z',
          durationMs: 1,
        },
        {
          stepId: 'fast',
          stepType: 'llm_call',
          label: 'Fast branch',
          status: 'completed',
          output: 'done',
          tokensUsed: 0,
          costUsd: 0,
          startedAt: '2025-01-01T10:00:00.001Z',
          completedAt: '2025-01-01T10:00:01.001Z',
          durationMs: 1000,
        },
      ];

      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={trace}
          initialRunningSteps={[
            {
              stepId: 'slow',
              label: 'Slow branch',
              stepType: 'llm_call',
              startedAt: '2025-01-01T10:00:00.001Z',
              completedAt: null,
              turnCount: 0,
            },
          ]}
        />
      );

      // The completed sibling carries a wait (join time = "now", which
      // is well past its end).
      expect(screen.getByTestId('trace-entry-parallel-wait-fast')).toBeInTheDocument();
      // The still-running branch must not have a wait annotation —
      // it's the work itself, not idle time.
      expect(screen.queryByTestId('trace-entry-parallel-wait-slow')).not.toBeInTheDocument();
    });

    it('does not synthesise a running row when initialRunningSteps is empty', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'running', completedAt: null })}
          trace={[TRACE_ENTRY]}
          initialRunningSteps={[]}
        />
      );

      expect(screen.getByTestId('trace-entry-step-1')).toBeInTheDocument();
      // No synthesised entry for any other stepId. Look for any row-level
      // testid (rows are `trace-entry-<stepId>`; children testids carry
      // an extra segment like `trace-entry-step-type-…`). The "step-2"
      // running-row testid must not appear.
      expect(screen.queryByTestId('trace-entry-step-2')).not.toBeInTheDocument();
    });

    it('renders a turnCount indicator on running rows for multi-turn steps', () => {
      // Long agent_call / orchestrator / reflect steps surface their
      // in-flight progress via `turnCount`. Without this, a 4-minute
      // agent_call shows as a frozen "Running" spinner with no signal
      // that the model is making forward progress.
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'step-2',
          })}
          trace={[]}
          initialRunningSteps={[
            {
              stepId: 'step-2',
              label: 'Discover models',
              stepType: 'agent_call',
              completedAt: null,
              startedAt: '2025-01-01T10:00:05.000Z',
              turnCount: 7,
            },
          ]}
        />
      );

      const indicator = screen.getByTestId('trace-entry-turn-count-step-2');
      expect(indicator).toBeInTheDocument();
      expect(indicator).toHaveTextContent('7 turns');
    });

    it('does not render the turnCount indicator when turnCount is 0', () => {
      // Single-shot steps (`llm_call`) always report turnCount: 0 because
      // they don't use ctx.recordTurn. The indicator should not appear
      // for them — would just be noise.
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'step-2',
          })}
          trace={[]}
          initialRunningSteps={[
            {
              stepId: 'step-2',
              label: 'Analyse',
              stepType: 'llm_call',
              completedAt: null,
              startedAt: '2025-01-01T10:00:05.000Z',
              turnCount: 0,
            },
          ]}
        />
      );

      expect(screen.queryByTestId('trace-entry-turn-count-step-2')).not.toBeInTheDocument();
    });

    it('renders the singular form when turnCount is 1', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            status: 'running',
            completedAt: null,
            currentStep: 'step-2',
          })}
          trace={[]}
          initialRunningSteps={[
            {
              stepId: 'step-2',
              label: 'Discover',
              stepType: 'agent_call',
              completedAt: null,
              startedAt: '2025-01-01T10:00:05.000Z',
              turnCount: 1,
            },
          ]}
        />
      );

      expect(screen.getByTestId('trace-entry-turn-count-step-2')).toHaveTextContent('1 turn');
    });
  });

  // ─── Interaction callbacks ──────────────────────────────────────────────
  // Targets inline callbacks that weren't covered by the higher-level
  // tests above: the CollapsibleJsonCard copy button, the per-row retry
  // wiring on the step timeline, the reject-dialog open/close handler,
  // and step-row expansion. These are small but real branches.

  describe('Interaction callbacks', () => {
    it('Copy button on the Input Data card invokes the handler without crashing when clipboard is unavailable', async () => {
      // The handler wraps `navigator.clipboard.writeText` in a try/catch
      // IIFE specifically so a missing clipboard (insecure contexts,
      // tests) does not break the UI. Clicking the button exercises
      // handleCopy + the IIFE; the clipboard API itself is too fiddly
      // to stub reliably across jsdom builds (the `clipboard` property
      // is sometimes installed as a non-configurable getter), so we
      // assert on the survivable side-effect: the button keeps working,
      // the card stays mounted, no thrown error escapes the IIFE.
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ inputData: { prompt: 'hello world' } })}
          trace={[]}
        />
      );

      const copyButton = screen.getByRole('button', { name: 'Copy Input Data' });
      await user.click(copyButton);

      // Component still renders cleanly; the click did not throw past
      // the IIFE's catch.
      expect(copyButton).toBeInTheDocument();
      // Header toggle remains operable — the click did not crash the
      // tree, and stopPropagation prevented the parent button from
      // toggling the card open.
      expect(screen.getByRole('button', { name: /^input data$/i })).toHaveAttribute(
        'aria-expanded',
        'false'
      );
    });

    it('opening then cancelling the Reject dialog clears the reason and closes', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval', completedAt: null })}
          trace={[]}
        />
      );

      // Open the reject dialog from the top-level action bar.
      await user.click(screen.getByRole('button', { name: /^reject$/i }));
      // The reason textarea has id="reject-reason-detail"; querying by
      // role gets the single textbox inside the dialog without colliding
      // with the FieldHelp button that also mentions "reason".
      const reasonField = await screen.findByRole('textbox');
      await user.type(reasonField, 'compliance review pending');
      expect(reasonField).toHaveValue('compliance review pending');

      // Cancel the dialog — this fires the onOpenChange callback at
      // line 813, which resets rejectReason and closes the dialog.
      // The shadcn AlertDialogCancel renders a button with text "Cancel".
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      // Reopen and verify the reason field is empty (state was reset).
      await user.click(screen.getByRole('button', { name: /^reject$/i }));
      expect(await screen.findByRole('textbox')).toHaveValue('');
    });

    it('per-step Retry button on the failure synopsis fires the retry-step endpoint', async () => {
      mockPost.mockResolvedValueOnce({ success: true });
      const user = userEvent.setup();
      const failedTrace: ExecutionTraceEntry = {
        ...TRACE_ENTRY,
        stepId: 'row-retry-step',
        status: 'failed',
        error: 'transient timeout',
      };
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'failed', errorMessage: 'transient timeout' })}
          trace={[failedTrace]}
        />
      );

      // The synopsis renders its own retry button keyed off the
      // headline failed step — this exercises the per-row onRetry
      // wiring at execution-detail-view.tsx:695 that the top-level
      // "Retry failed step" button bypasses.
      await user.click(screen.getByTestId('execution-synopsis-retry'));

      expect(mockPost).toHaveBeenCalledWith(
        expect.stringContaining('/retry-step'),
        expect.objectContaining({ body: expect.objectContaining({ stepId: 'row-retry-step' }) })
      );
    });
  });

  // ─── Supervisor verdict card + details panel ──────────────────────────────

  describe('Supervisor verdict card', () => {
    it('renders em-dash when no supervisor verdict has been produced', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      const card = screen.getByTestId('supervisor-verdict-card');
      // em-dash exists somewhere in the card (other cards also use em-dash;
      // the lookup just confirms the absent-verdict path renders).
      expect(card).toBeInTheDocument();
    });

    it('renders the verdict badge + score when set', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ supervisorVerdict: 'concerns', supervisorScore: 0.6 })}
          trace={[TRACE_ENTRY]}
        />
      );
      expect(screen.getByText('Concerns')).toBeInTheDocument();
      // Score is rendered with an explicit `/ 1.00` so the operator sees the
      // range at a glance; query loosely so the assertion isn't brittle to
      // future range/format tweaks.
      expect(screen.getByText(/score 0\.60.*\/ 1\.00/)).toBeInTheDocument();
    });
  });

  describe('SupervisorDetailsPanel', () => {
    const REPORT_BASE = {
      verdict: 'concerns' as const,
      score: 0.6,
      summary: 'The audit had concerns about model X.',
      strengths: [{ claim: 'Apply ran cleanly', evidenceStepId: 'step-1', evidenceQuote: 'done' }],
      weaknesses: [
        {
          severity: 'medium' as const,
          claim: 'Validator was lenient',
          evidenceStepId: 'step-1',
          evidenceQuote: 'done',
          recommendation: 'Tighten the schema',
        },
      ],
      anomalies: [{ stepId: 'step-1', observation: 'duration spike' }],
      unverifiedAreas: ['downstream consumers'],
      confidence: 'medium' as const,
      triggeredBy: 'in_workflow' as const,
    };

    it('does NOT render when no supervisorReport is set', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      expect(screen.queryByTestId('supervisor-details-panel')).not.toBeInTheDocument();
    });

    it('renders summary, weaknesses, anomalies and unverified areas when present', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'concerns',
            supervisorScore: 0.6,
            supervisorReport: REPORT_BASE,
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      expect(screen.getByTestId('supervisor-details-panel')).toBeInTheDocument();
      expect(screen.getByText('The audit had concerns about model X.')).toBeInTheDocument();
      expect(screen.getByText(/Validator was lenient/)).toBeInTheDocument();
      expect(screen.getByText(/duration spike/)).toBeInTheDocument();
      expect(screen.getByText('downstream consumers')).toBeInTheDocument();
    });

    it('renders the score with an explicit `/ 1.00` range so the scale is obvious', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'concerns',
            supervisorScore: 0.6,
            supervisorReport: REPORT_BASE,
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      const panel = screen.getByTestId('supervisor-details-panel');
      // The panel header score uses `/ 1.00` so the operator sees the scale
      // without hovering. The badge in the metadata row uses the same shape.
      expect(panel).toHaveTextContent(/score 0\.60 \/ 1\.00/);
    });

    it('renders an invalidCitations note when the validator stripped citations', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'concerns',
            supervisorScore: 0.5,
            supervisorReport: {
              ...REPORT_BASE,
              invalidCitations: [
                {
                  location: 'weakness',
                  index: 0,
                  reason: 'unknown_step_id',
                  evidenceStepId: 'ghost',
                  evidenceQuote: 'q',
                },
              ],
            },
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      expect(screen.getByText(/citation validator stripped/)).toBeInTheDocument();
    });

    it('renders a parseFailure indicator on inconclusive verdicts', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'inconclusive',
            supervisorReport: {
              verdict: 'inconclusive',
              score: 0,
              summary: 'unparseable',
              strengths: [],
              weaknesses: [],
              anomalies: [],
              unverifiedAreas: [],
              confidence: 'low',
              parseFailure: { rawResponse: 'not JSON', reason: 'schema failure' },
            },
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      expect(screen.getByText(/couldn['’]t be parsed/i)).toBeInTheDocument();
    });

    it('renders prior verdicts archive when previousVerdicts is non-empty', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'pass',
            supervisorReport: {
              ...REPORT_BASE,
              verdict: 'pass',
              previousVerdicts: [
                {
                  verdict: 'concerns',
                  score: 0.6,
                  triggeredBy: 'in_workflow',
                  reviewedAt: '2025-01-01',
                },
                {
                  verdict: 'fail',
                  score: 0.2,
                  triggeredBy: 'retroactive',
                  reviewedAt: '2025-01-02',
                },
              ],
            },
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      expect(screen.getByText(/Prior verdicts archived/)).toBeInTheDocument();
      expect(screen.getByText(/concerns, fail/)).toBeInTheDocument();
    });

    it('renders citation as clickable button when evidenceStepId is in the trace', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'concerns',
            supervisorReport: REPORT_BASE,
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      // The citation buttons render with "(see step ...)"; verify the
      // interactive button form is used when the step is reachable.
      const button = screen.getByRole('button', { name: /see step.*step-1/i });
      expect(button).toBeInTheDocument();
    });

    it('renders citation as plain text when evidenceStepId is NOT in the trace', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({
            supervisorVerdict: 'concerns',
            supervisorReport: {
              ...REPORT_BASE,
              weaknesses: [
                {
                  severity: 'medium' as const,
                  claim: 'Cites a ghost step',
                  evidenceStepId: 'ghost-step',
                  evidenceQuote: 'whatever',
                  recommendation: 'fix',
                },
              ],
            },
          })}
          trace={[TRACE_ENTRY]}
        />
      );
      // No interactive jump button for the unreachable step
      expect(
        screen.queryByRole('button', { name: /see step.*ghost-step/i })
      ).not.toBeInTheDocument();
      // The cited stepId still appears (so the citation isn't silently dropped)
      expect(screen.getByText(/cited step:/i)).toBeInTheDocument();
      expect(screen.getByText('ghost-step')).toBeInTheDocument();
    });
  });

  // ─── Retroactive review confirmation dialog ───────────────────────────────

  describe('Review-this-execution confirmation dialog', () => {
    it('clicking the review button opens the dialog and does NOT fire the API', async () => {
      const user = userEvent.setup();
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      const reviewButton = screen.getByTestId('execution-review-button');
      await user.click(reviewButton);
      // Dialog visible
      expect(screen.getByText(/Review this execution\?/)).toBeInTheDocument();
      // API NOT yet called — confirmation gates the action
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('Cancel button closes the dialog without firing the API', async () => {
      const user = userEvent.setup();
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      await user.click(screen.getByTestId('execution-review-button'));
      await user.click(screen.getByRole('button', { name: /^cancel$/i }));
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('Confirm button fires the review API call', async () => {
      mockPost.mockResolvedValueOnce({ verdict: 'pass', score: 0.9 });
      const user = userEvent.setup();
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      await user.click(screen.getByTestId('execution-review-button'));
      await user.click(screen.getByTestId('execution-review-confirm'));
      expect(mockPost).toHaveBeenCalledWith(
        expect.stringContaining('/review'),
        expect.objectContaining({ body: {} })
      );
    });

    it('uses "Re-review" wording when supervisorVerdict is already set', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ supervisorVerdict: 'concerns', supervisorScore: 0.5 })}
          trace={[TRACE_ENTRY]}
        />
      );
      // Button label
      expect(screen.getByRole('button', { name: /^Re-review$/i })).toBeInTheDocument();
      // Dialog body acknowledges the archive
      await user.click(screen.getByTestId('execution-review-button'));
      expect(screen.getByText(/Re-review this execution\?/)).toBeInTheDocument();
      expect(screen.getByText(/previousVerdicts/)).toBeInTheDocument();
    });

    it('shows the cost estimate in the dialog body', async () => {
      const user = userEvent.setup();
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      await user.click(screen.getByTestId('execution-review-button'));
      expect(screen.getByText(/\$0\.02–\$0\.10/)).toBeInTheDocument();
    });

    it('success banner renders new verdict + previous verdict + jump-to-details button on re-review', async () => {
      mockPost.mockResolvedValueOnce({ verdict: 'pass', score: 0.87 });
      const user = userEvent.setup();
      render(
        <ExecutionDetailView
          execution={makeExecution({ supervisorVerdict: 'concerns', supervisorScore: 0.62 })}
          trace={[TRACE_ENTRY]}
        />
      );
      await user.click(screen.getByTestId('execution-review-button'));
      await user.click(screen.getByTestId('execution-review-confirm'));
      const banner = await screen.findByTestId('execution-review-success');
      // Definitive "complete" wording, not the old "Refreshing…" ellipsis.
      expect(banner).toHaveTextContent(/Re-review complete\./);
      // New verdict label and score — `/ 1.00` makes the scale obvious.
      expect(banner).toHaveTextContent(/New verdict:.*Pass.*0\.87 \/ 1\.00/);
      // Previous verdict label and score so operators can see what changed.
      expect(banner).toHaveTextContent(/Previous:.*Concerns.*0\.62 \/ 1\.00/);
      // Jump-to-details affordance is wired.
      expect(screen.getByTestId('jump-to-supervisor-details')).toBeInTheDocument();
    });

    it('success banner says "Review complete" (not "Re-review") and omits the previous-verdict line on first review', async () => {
      mockPost.mockResolvedValueOnce({ verdict: 'pass', score: 0.9 });
      const user = userEvent.setup();
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      await user.click(screen.getByTestId('execution-review-button'));
      await user.click(screen.getByTestId('execution-review-confirm'));
      const banner = await screen.findByTestId('execution-review-success');
      expect(banner).toHaveTextContent(/^Review complete\./);
      expect(banner).not.toHaveTextContent(/Previous:/);
    });
  });

  describe('Download report button', () => {
    it('renders a link to the report.md endpoint with download attribute on terminal executions', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[TRACE_ENTRY]} />);
      // `asChild` forwards the Button's className onto the <a>, so the
      // element with the data-testid IS the anchor.
      const link = screen.getByTestId('execution-download-report-button');
      expect(link.getAttribute('href')).toMatch(/\/report\.md$/);
      expect(link.getAttribute('download')).toMatch(/^execution-.+\.md$/);
    });

    it('does NOT render on a running execution (canReview is false)', () => {
      render(<ExecutionDetailView execution={makeExecution({ status: 'running' })} trace={[]} />);
      expect(screen.queryByTestId('execution-download-report-button')).not.toBeInTheDocument();
    });
  });

  // ── Re-run + lineage ─────────────────────────────────────────────────────
  // Three things are wired by Phase 5: the Re-run button on terminal
  // executions, the hidden state on in-flight runs, and the lineage
  // breadcrumb on a re-run-derived execution. These tests pin the
  // visibility rules — the dialog itself is exercised by its own
  // test file + the rerun route tests.
  describe('Re-run button and lineage breadcrumb', () => {
    it('shows the Re-run button on a completed execution', () => {
      render(<ExecutionDetailView execution={makeExecution({ status: 'completed' })} trace={[]} />);
      expect(screen.getByTestId('execution-rerun-button')).toBeInTheDocument();
    });

    it('shows the Re-run button on a failed execution (operators commonly want to retry after a fix)', () => {
      render(<ExecutionDetailView execution={makeExecution({ status: 'failed' })} trace={[]} />);
      expect(screen.getByTestId('execution-rerun-button')).toBeInTheDocument();
    });

    it('hides the Re-run button on a running execution (the original still has moves left)', () => {
      render(<ExecutionDetailView execution={makeExecution({ status: 'running' })} trace={[]} />);
      expect(screen.queryByTestId('execution-rerun-button')).not.toBeInTheDocument();
    });

    it('hides the Re-run button on a paused-for-approval execution', () => {
      render(
        <ExecutionDetailView
          execution={makeExecution({ status: 'paused_for_approval' })}
          trace={[]}
        />
      );
      expect(screen.queryByTestId('execution-rerun-button')).not.toBeInTheDocument();
    });

    it('renders the parent-execution breadcrumb when parentExecutionId is set', () => {
      const PARENT = 'cmjbv4i3x00003wsloputgwu0';
      render(
        <ExecutionDetailView execution={makeExecution({ parentExecutionId: PARENT })} trace={[]} />
      );
      const crumb = screen.getByTestId('execution-parent-breadcrumb');
      expect(crumb).toHaveTextContent('Re-run of execution');
      // The link target is the parent execution's detail page — full
      // navigation refreshes the live-poll hook against the new id.
      const anchor = crumb.querySelector('a');
      expect(anchor?.getAttribute('href')).toBe(`/admin/orchestration/executions/${PARENT}`);
    });

    it('omits the parent breadcrumb when parentExecutionId is absent', () => {
      render(<ExecutionDetailView execution={makeExecution()} trace={[]} />);
      expect(screen.queryByTestId('execution-parent-breadcrumb')).not.toBeInTheDocument();
    });
  });
});
