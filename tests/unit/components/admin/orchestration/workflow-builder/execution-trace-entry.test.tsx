// @vitest-environment happy-dom

/**
 * Unit Tests: ExecutionTraceEntryRow
 *
 * Test Coverage:
 * - Collapsed render: shows label, stepType, status text
 * - Expand/collapse toggle on click
 * - Error display when expanded
 * - String output renders directly
 * - Object output renders as JSON.stringify
 * - Duration, tokens, cost display
 * - Running status shows animated spinner class
 *
 * @see components/admin/orchestration/workflow-builder/execution-trace-entry.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  ExecutionTraceEntryRow,
  summariseRetryReason,
} from '@/components/admin/orchestration/workflow-builder/execution-trace-entry';
import type { ExecutionTraceEntryRowProps } from '@/components/admin/orchestration/workflow-builder/execution-trace-entry';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const BASE_PROPS: ExecutionTraceEntryRowProps = {
  stepId: 'step-1',
  stepType: 'llm_call',
  label: 'Generate Summary',
  status: 'completed',
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ExecutionTraceEntryRow', () => {
  describe('collapsed render', () => {
    it('renders label and step type', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} />);
      expect(screen.getByText('Generate Summary')).toBeInTheDocument();
      expect(screen.getByText('llm_call')).toBeInTheDocument();
    });

    it('renders status text', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="completed" />);
      expect(screen.getByText('Completed')).toBeInTheDocument();
    });

    it('renders data-testid with stepId', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} />);
      expect(screen.getByTestId('trace-entry-step-1')).toBeInTheDocument();
    });

    it('does not show output when collapsed', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="some output" />);
      expect(screen.queryByText('some output')).not.toBeInTheDocument();
    });

    it('shows duration when provided', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={1234} />);
      // toLocaleString() formats with thousands separators in en-US.
      expect(screen.getByText(/1,?234 ms/)).toBeInTheDocument();
    });

    it('shows token count when > 0', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} tokensUsed={500} />);
      expect(screen.getByText('500 tokens')).toBeInTheDocument();
    });

    it('shows cost when > 0', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} costUsd={0.0042} />);
      expect(screen.getByText('$0.0042')).toBeInTheDocument();
    });

    it('shows the parallel-wait annotation when parallelWaitMs > 0', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={1234} parallelWaitMs={5678} />);
      expect(screen.getByTestId('trace-entry-parallel-wait-step-1')).toHaveTextContent(
        /5,?678 ms waited for siblings/
      );
    });

    it('omits the parallel-wait annotation when parallelWaitMs is 0 or undefined', () => {
      const { rerender } = render(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={1234} />);
      expect(screen.queryByTestId('trace-entry-parallel-wait-step-1')).not.toBeInTheDocument();
      rerender(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={1234} parallelWaitMs={0} />);
      expect(screen.queryByTestId('trace-entry-parallel-wait-step-1')).not.toBeInTheDocument();
    });
  });

  // ── Description ─────────────────────────────────────────────────────────
  // The description surfaces ONLY when the operator expands the row.
  // It is not shown on the collapsed row, not in a `title` tooltip,
  // and not next to a ⓘ icon — collapsing the row hides it again, by
  // design. These tests pin both the present and absent cases.
  describe('step description', () => {
    const DESCRIPTION = 'Picks up the parsed model list and drafts the reply.';

    it('does NOT render the description on the collapsed row (no inline text, no title, no icon)', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} description={DESCRIPTION} />);
      // No description paragraph visible while collapsed.
      expect(screen.queryByTestId('trace-entry-description-step-1')).not.toBeInTheDocument();
      // No native browser tooltip on the step name either — the
      // description is reveal-on-expand only.
      expect(screen.getByText('Generate Summary')).not.toHaveAttribute('title');
      // And no ⓘ icon — the test id from the prior icon-based design
      // must stay absent so a future regression doesn't reintroduce it.
      expect(screen.queryByTestId('trace-entry-description-icon-step-1')).not.toBeInTheDocument();
    });

    it('renders the description as a muted paragraph at the top of the expanded body when set', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} description={DESCRIPTION} output="result" />);
      // Expand the row first — the description paragraph lives inside the
      // expanded region, above the input/output panes.
      await user.click(screen.getByText('Generate Summary'));
      const paragraph = screen.getByTestId('trace-entry-description-step-1');
      expect(paragraph).toHaveTextContent(DESCRIPTION);
    });

    it('omits the expanded-body paragraph when no description is set', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="result" />);
      await user.click(screen.getByText('Generate Summary'));
      // Absent description must not leave an empty muted paragraph at the
      // top of the expanded body.
      expect(screen.queryByTestId('trace-entry-description-step-1')).not.toBeInTheDocument();
    });
  });

  describe('expand/collapse toggle', () => {
    it('expands on click to show output', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="Hello world" />);

      expect(screen.queryByText('Hello world')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button'));

      expect(screen.getByText('Hello world')).toBeInTheDocument();
    });

    it('collapses on second click', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="Hello world" />);

      // The expand toggle is the first button in the row. When expanded,
      // additional buttons (e.g. JsonPane Copy) appear, so target the
      // expand toggle by index instead of `getByRole`.
      await user.click(screen.getAllByRole('button')[0]);
      expect(screen.getByText('Hello world')).toBeInTheDocument();

      await user.click(screen.getAllByRole('button')[0]);
      expect(screen.queryByText('Hello world')).not.toBeInTheDocument();
    });
  });

  describe('expanded: error display', () => {
    it('renders error in a pre block when expanded', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow {...BASE_PROPS} status="failed" error="Something went wrong" />
      );

      await user.click(screen.getByRole('button'));

      const errorEl = screen.getByText('Something went wrong');
      expect(errorEl).toBeInTheDocument();
      expect(errorEl.tagName).toBe('PRE');
    });

    it('does not render error block when no error is provided', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="data" />);

      await user.click(screen.getByRole('button'));

      // Only the output pre should exist, not an error pre
      const pres = screen.getAllByText((_, el) => el?.tagName === 'PRE');
      expect(pres).toHaveLength(1);
      expect(pres[0].textContent).toBe('data');
    });
  });

  describe('expanded: output serialisation', () => {
    it('renders string output directly', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="plain text output" />);

      await user.click(screen.getByRole('button'));

      expect(screen.getByText('plain text output')).toBeInTheDocument();
    });

    it('renders object output as formatted JSON', async () => {
      const user = userEvent.setup();
      const obj = { result: 'success', count: 42 };
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output={obj} />);

      await user.click(screen.getByRole('button'));

      // The pre element contains the formatted JSON
      const pres = screen.getAllByText((_, el) => el?.tagName === 'PRE');
      const outputPre = pres.find((el) => el.textContent?.includes('"result"'));
      expect(outputPre).toBeDefined();
      expect(outputPre?.textContent).toContain('"count": 42');
    });

    it('does not render output section when output is undefined', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} />);

      await user.click(screen.getByRole('button'));

      // The expanded section exists (border-t) but has no pre elements
      expect(screen.queryAllByText((_, el) => el?.tagName === 'PRE')).toHaveLength(0);
    });
  });

  describe('status variants', () => {
    it('renders "Running" for running status', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="running" />);
      expect(screen.getByText('Running')).toBeInTheDocument();
    });

    it('renders "Failed" for failed status', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="failed" />);
      expect(screen.getByText('Failed')).toBeInTheDocument();
    });

    it('renders "Awaiting approval" for awaiting_approval status', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="awaiting_approval" />);
      expect(screen.getByText('Awaiting approval')).toBeInTheDocument();
    });
  });

  describe('skipped reason line', () => {
    it('renders the captured error inline beneath the meta row when status is skipped', () => {
      render(
        <ExecutionTraceEntryRow {...BASE_PROPS} status="skipped" error="LLM timeout after 30s" />
      );
      const reason = screen.getByTestId('trace-entry-skip-reason-step-1');
      expect(reason).toHaveTextContent('Skipped: LLM timeout after 30s');
    });

    it('falls back to a neutral hint when status is skipped but no error was captured', () => {
      // Pre-fix executions and future code paths that forget to wire
      // skipError through both end up here — the row should still
      // explain itself instead of leaving the operator guessing.
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="skipped" />);
      const reason = screen.getByTestId('trace-entry-skip-reason-step-1');
      expect(reason).toHaveTextContent('Skipped: no reason captured');
    });

    it('does not render the skip-reason line for non-skipped statuses', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="failed" error="LLM timeout" />);
      expect(screen.queryByTestId('trace-entry-skip-reason-step-1')).toBeNull();
    });

    it('shows only the first line of a multi-line error in the collapsed summary', async () => {
      // The dropdown is where the operator sees the full text — the
      // summary line just has to give them enough to triage. Errors
      // often arrive with a JSON tail (e.g. allowed-hosts violations
      // include the full URL with query payload), which would dominate
      // the row if we showed it inline.
      const multiline = [
        'Host not in ORCHESTRATION_ALLOWED_HOSTS allowlist: https://api.search.brave.com/search',
        '{',
        '  "modelIds": ["abc"]',
        '}',
      ].join('\n');
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="skipped" error={multiline} />);

      const reason = screen.getByTestId('trace-entry-skip-reason-step-1');
      expect(reason).toHaveTextContent(/Host not in ORCHESTRATION_ALLOWED_HOSTS allowlist/);
      expect(reason.textContent).not.toContain('modelIds');
      // The full message stays on the `title` attribute so it's still
      // grabbable via hover even before the user expands the row.
      expect(reason).toHaveAttribute('title', multiline);
    });

    it('truncates a single very long line with an ellipsis in the collapsed summary', () => {
      const longLine = `Operation failed: ${'x'.repeat(300)}`;
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="skipped" error={longLine} />);

      const reason = screen.getByTestId('trace-entry-skip-reason-step-1');
      // Truncated representation, ellipsis present, original kept on title.
      expect(reason.textContent ?? '').toMatch(/…$/);
      expect(reason.textContent?.length).toBeLessThan(longLine.length);
      expect(reason).toHaveAttribute('title', longLine);
    });

    it('renders expectedSkip as "Optional step skipped" with quieter styling', () => {
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          status="skipped"
          error="Host not in allowlist"
          expectedSkip
        />
      );
      const reason = screen.getByTestId('trace-entry-skip-reason-step-1');
      expect(reason).toHaveTextContent('Optional step skipped: Host not in allowlist');
      // data-expected-skip is exposed for downstream styling / analytics
      // hooks and is the load-bearing test handle.
      expect(reason).toHaveAttribute('data-expected-skip', 'true');
      // Quieter foreground class — distinguishes from unexpected skips.
      expect(reason.className).toContain('text-muted-foreground/70');
    });

    it('still uses "Skipped:" wording for non-expected skips', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="skipped" error="Network down" />);
      const reason = screen.getByTestId('trace-entry-skip-reason-step-1');
      expect(reason).toHaveTextContent('Skipped: Network down');
      expect(reason).not.toHaveAttribute('data-expected-skip');
    });
  });

  describe('expanded: ErrorPane copy', () => {
    it('exposes a Copy button that writes the full error to the clipboard', async () => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      // jsdom doesn't ship navigator.clipboard — stub it for this test.
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });

      const fullError = 'Host not in allowlist:\n  url: https://example.com\n  details: ...';
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="failed" error={fullError} />);

      // Expand the row to surface the ErrorPane.
      await user.click(screen.getByRole('button', { name: /Generate Summary/i }));

      const copyBtn = screen.getByRole('button', { name: /copy error message/i });
      await user.click(copyBtn);

      expect(writeText).toHaveBeenCalledWith(fullError);
      // Affordance flips to "Copied" briefly so the operator gets feedback.
      expect(await screen.findByText('Copied')).toBeInTheDocument();
    });

    it('renders the expected-skip variant of ErrorPane with a slate heading', async () => {
      // When the trace entry was marked expectedSkip, the expanded pane
      // reads "Skip reason" instead of "Error" and the copy button is
      // relabelled to match — same Copy affordance, different framing.
      const user = userEvent.setup();
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
        configurable: true,
      });

      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          status="skipped"
          error="Host not in allowlist"
          expectedSkip
        />
      );

      await user.click(screen.getByRole('button', { name: /Generate Summary/i }));

      const pane = screen.getByTestId('trace-entry-error-step-1');
      expect(pane).toHaveAttribute('data-expected-skip', 'true');
      expect(pane).toHaveTextContent('Skip reason');
      // Copy button accessible name reflects the variant.
      expect(screen.getByRole('button', { name: /copy skip reason/i })).toBeInTheDocument();
    });
  });

  describe('retry button', () => {
    it('shows retry button for failed step when onRetry is provided', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          status="failed"
          error="LLM timeout"
          onRetry={vi.fn()}
        />
      );

      await user.click(screen.getByRole('button'));
      expect(screen.getByRole('button', { name: /retry from this step/i })).toBeInTheDocument();
    });

    it('calls onRetry with stepId when retry button is clicked', async () => {
      const onRetry = vi.fn();
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          status="failed"
          error="LLM timeout"
          onRetry={onRetry}
        />
      );

      await user.click(screen.getByRole('button'));
      await user.click(screen.getByRole('button', { name: /retry from this step/i }));

      expect(onRetry).toHaveBeenCalledWith('step-1');
    });

    it('does not show retry button for non-failed steps', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} status="completed" onRetry={vi.fn()} />);

      await user.click(screen.getByRole('button'));
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    });
  });

  // ────────────────────────────────────────────────────────────────────────
  // Phase 4 — new latency / model / cost-entry surfaces.
  // ────────────────────────────────────────────────────────────────────────

  describe('model / provider chip', () => {
    it('renders provider · model when both are present', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} model="gpt-4o-mini" provider="openai" />);
      expect(screen.getByTestId('trace-entry-model-step-1')).toHaveTextContent(
        'openai · gpt-4o-mini'
      );
    });

    it('renders model alone when no provider', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} model="gpt-4o-mini" />);
      expect(screen.getByTestId('trace-entry-model-step-1')).toHaveTextContent('gpt-4o-mini');
    });

    it('does not render the chip when no model', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} />);
      expect(screen.queryByTestId('trace-entry-model-step-1')).toBeNull();
    });
  });

  describe('latency breakdown', () => {
    it('shows "LLM xxx ms · other yyy ms" when both fields are present', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={500} llmDurationMs={350} />);
      const breakdown = screen.getByTestId('trace-entry-latency-breakdown-step-1');
      expect(breakdown).toHaveTextContent('LLM 350 ms');
      expect(breakdown).toHaveTextContent('other 150 ms');
    });

    it('omits the breakdown when llmDurationMs is missing', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={500} />);
      expect(screen.queryByTestId('trace-entry-latency-breakdown-step-1')).toBeNull();
    });

    it('omits the breakdown when llmDurationMs is zero (non-LLM step)', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} durationMs={500} llmDurationMs={0} />);
      expect(screen.queryByTestId('trace-entry-latency-breakdown-step-1')).toBeNull();
    });
  });

  describe('input / output side-by-side', () => {
    it('renders both input and output when expanded', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          input={{ prompt: 'Hi there' }}
          output={{ reply: 'Hello' }}
        />
      );
      await user.click(screen.getByRole('button'));
      expect(screen.getByTestId('trace-entry-input-step-1')).toHaveTextContent('Hi there');
      expect(screen.getByTestId('trace-entry-output-step-1')).toHaveTextContent('Hello');
    });

    it('renders input alone when output is undefined', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} input={{ prompt: 'just input' }} />);
      await user.click(screen.getByRole('button'));
      expect(screen.getByTestId('trace-entry-input-step-1')).toHaveTextContent('just input');
      expect(screen.queryByTestId('trace-entry-output-step-1')).toBeNull();
    });
  });

  describe('per-call cost sub-table', () => {
    it('names the capability for tool rows, which are otherwise indistinguishable', async () => {
      // #600 made capability rows appear here at all. They are all
      // `capability/n/a` with 0 tokens and $0, so an `agent_call` step that
      // invoked several tools rendered several identical, information-free
      // rows — a cost table saying nothing about cost. The slug is the only
      // distinguishing field, and it was already in `AiCostLog.metadata`.
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          costEntries={[
            {
              slug: 'search_knowledge_base',
              model: 'n/a',
              provider: 'capability',
              inputTokens: 0,
              outputTokens: 0,
              totalCostUsd: 0,
              operation: 'tool_call',
              createdAt: '2026-01-01T00:00:00Z',
            },
            {
              slug: 'send_message_to_channel',
              model: 'n/a',
              provider: 'capability',
              inputTokens: 0,
              outputTokens: 0,
              totalCostUsd: 0,
              operation: 'tool_call',
              createdAt: '2026-01-01T00:00:01Z',
            },
          ]}
        />
      );
      await user.click(screen.getByRole('button'));

      const sub = screen.getByTestId('trace-entry-cost-entries-step-1');
      expect(sub).toHaveTextContent('search_knowledge_base');
      expect(sub).toHaveTextContent('send_message_to_channel');
      // And the useless label is gone, rather than sitting beside the slug.
      expect(sub).not.toHaveTextContent('capability/n/a');
    });

    it('still identifies LLM rows by provider/model when there is no slug', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          costEntries={[
            {
              model: 'gpt-4o-mini',
              provider: 'openai',
              inputTokens: 100,
              outputTokens: 50,
              totalCostUsd: 0.005,
              operation: 'chat',
              createdAt: '2026-01-01T00:00:00Z',
            },
          ]}
        />
      );
      await user.click(screen.getByRole('button'));

      expect(screen.getByTestId('trace-entry-cost-entries-step-1')).toHaveTextContent(
        'openai/gpt-4o-mini'
      );
    });

    it('renders a row per cost entry when expanded', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          costEntries={[
            {
              model: 'gpt-4o-mini',
              provider: 'openai',
              inputTokens: 100,
              outputTokens: 50,
              totalCostUsd: 0.005,
              operation: 'chat',
              createdAt: '2026-01-01T00:00:00Z',
            },
            {
              model: 'gpt-4o-mini',
              provider: 'openai',
              inputTokens: 80,
              outputTokens: 30,
              totalCostUsd: 0.004,
              operation: 'chat',
              createdAt: '2026-01-01T00:00:01Z',
            },
          ]}
        />
      );
      await user.click(screen.getByRole('button'));
      const sub = screen.getByTestId('trace-entry-cost-entries-step-1');
      // One header row + two body rows.
      expect(sub.querySelectorAll('tbody tr')).toHaveLength(2);
      expect(sub).toHaveTextContent('Per-call cost (2)');
      expect(sub).toHaveTextContent('$0.0050');
      expect(sub).toHaveTextContent('$0.0040');
    });

    it('does not render the sub-table when no cost entries', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="x" />);
      await user.click(screen.getByRole('button'));
      expect(screen.queryByTestId('trace-entry-cost-entries-step-1')).toBeNull();
    });
  });

  describe('highlight prop', () => {
    it('applies the highlight ring class when highlighted=true', () => {
      const { container } = render(<ExecutionTraceEntryRow {...BASE_PROPS} highlighted />);
      const root = container.querySelector('[data-testid="trace-entry-step-1"]');
      expect(root?.className).toMatch(/ring-/);
    });

    it('does not apply the ring class when highlighted is false', () => {
      const { container } = render(<ExecutionTraceEntryRow {...BASE_PROPS} />);
      const root = container.querySelector('[data-testid="trace-entry-step-1"]');
      expect(root?.className ?? '').not.toMatch(/ring-/);
    });
  });

  describe('retries sub-rows', () => {
    it('renders an attempt sub-row for each non-exhausted retry', () => {
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          retries={[
            {
              attempt: 1,
              maxRetries: 2,
              reason: 'tierRole "supercomputer" is not valid',
              targetStepId: 'audit_models',
            },
          ]}
        />
      );
      expect(
        screen.getByText('Attempt 1 of 2 failed — re-running audit_models')
      ).toBeInTheDocument();
      expect(screen.getByText(/Reason: tierRole "supercomputer" is not valid/)).toBeInTheDocument();
    });

    it('renders an exhaustion sub-row when exhausted is true', () => {
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          retries={[
            {
              attempt: 3,
              maxRetries: 2,
              reason: 'final failure',
              targetStepId: 'report_validation_failure',
              exhausted: true,
            },
          ]}
        />
      );
      expect(
        screen.getByText('Retry budget exhausted — routed to report_validation_failure')
      ).toBeInTheDocument();
    });

    it('summarises a retry reason that quotes a field-change object', () => {
      const reason =
        'The tierRole change reason doesn\'t mention the current value "worker" or explain why it\'s wrong; it only argues for the proposed "thinking" tier. Offending change: { "field": "tierRole", "currentValue": "worker", "proposedValue": "thinking", "reason": "...", "confidence": "medium", "sources": [{ "source": "training_knowledge" }] }';
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          retries={[{ attempt: 1, maxRetries: 2, reason, targetStepId: 'audit_models' }]}
        />
      );

      // Salient summary appears: prose + field transition, no `confidence`,
      // `sources`, or the verbatim long `reason` text.
      const pill = screen.getByText(/argues for the proposed "thinking" tier/);
      expect(pill.textContent).toContain('tierRole: "worker" → "thinking"');
      expect(pill.textContent).not.toContain('confidence');
      expect(pill.textContent).not.toContain('sources');
      expect(pill.textContent).not.toContain('training_knowledge');

      // Full original reason is preserved on hover via `title`.
      expect(pill).toHaveAttribute('title', reason);
    });

    it('does not render a retries list when no retries are provided', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} />);
      expect(screen.queryByTestId('trace-entry-retries-step-1')).not.toBeInTheDocument();
    });
  });

  describe('summariseRetryReason', () => {
    it('returns the reason unchanged when no JSON object is present', () => {
      expect(summariseRetryReason('tierRole "supercomputer" is not valid')).toBe(
        'tierRole "supercomputer" is not valid'
      );
    });

    it('keeps the prose and appends a field/current/proposed summary', () => {
      const result = summariseRetryReason(
        'Reason is generic. Offending change: { "field": "tierRole", "currentValue": "worker", "proposedValue": "thinking", "confidence": "medium" }'
      );
      expect(result).toBe('Reason is generic — tierRole: "worker" → "thinking"');
    });

    it('summarises a model-shape offending object', () => {
      const result = summariseRetryReason(
        'Duplicate model proposed: { "modelName": "Claude Sonnet 4.5", "providerSlug": "anthropic", "modelId": "claude-sonnet-4-5" }'
      );
      expect(result).toBe('Duplicate model proposed — Claude Sonnet 4.5 (anthropic)');
    });

    it('handles array-valued currentValue / proposedValue', () => {
      const result = summariseRetryReason(
        'Bad deployment shift: { "field": "deploymentProfiles", "currentValue": ["hosted"], "proposedValue": ["sovereign"] }'
      );
      expect(result).toBe('Bad deployment shift — deploymentProfiles: ["hosted"] → ["sovereign"]');
    });

    it('falls back to prefix-only when the embedded JSON cannot be parsed', () => {
      const result = summariseRetryReason('See offending change: { not valid json ');
      expect(result).toBe('See offending change.');
    });

    it('strips fenced-code markers from the prefix', () => {
      const result = summariseRetryReason(
        'Failed. ```json\n{ "field": "tierRole", "currentValue": "worker", "proposedValue": "thinking" }\n```'
      );
      expect(result).toBe('Failed — tierRole: "worker" → "thinking"');
    });

    it('returns the raw reason trimmed when both prefix and tail are empty', () => {
      // Reason starts with `{` (prefix=''), and the JSON is unparseable
      // (tail=null) — `!prefix && !tail` falls through to `reason.trim()`.
      expect(summariseRetryReason('  { not valid json  ')).toBe('{ not valid json');
    });

    it('falls back to the bare prefix when no tail can be produced (no marker)', () => {
      // The unparseable-JSON path with a prefix that doesn't contain the
      // canonical "Offending change:" lead-in — the prefix is preserved
      // exactly and gets a period suffix.
      expect(summariseRetryReason('Validator complained. { broken')).toBe('Validator complained.');
    });

    it('handles escaped quotes inside the embedded JSON string', () => {
      // sliceBalancedBraces walks the JSON character-by-character; the
      // `\"` escape inside the string must NOT toggle the `inStr` flag,
      // otherwise the closing `}` is missed and the helper returns null.
      const result = summariseRetryReason(
        'Reason. Offending change: { "field": "a\\"b", "currentValue": 1, "proposedValue": 2 }'
      );
      // The escape gets resolved by JSON.parse; what matters for coverage
      // is that sliceBalancedBraces tracked the escape and found the
      // closing brace, so the tail summary was produced at all.
      expect(result).toBe('Reason — a"b: 1 → 2');
    });

    it('falls back to obj.slug when no field/model shape matches', () => {
      const result = summariseRetryReason('Bad pick: { "slug": "my-capability", "extra": 1 }');
      expect(result).toBe('Bad pick — my-capability');
    });

    it('falls back to obj.modelId when no field/model/slug shape matches', () => {
      const result = summariseRetryReason(
        'Bad model: { "modelId": "claude-sonnet-4-5", "extra": 1 }'
      );
      expect(result).toBe('Bad model — claude-sonnet-4-5');
    });

    it('falls back to the first two scalar key=value pairs when no specific shape matches', () => {
      const result = summariseRetryReason(
        'Generic offending: { "foo": "bar", "count": 3, "deep": { "nested": true } }'
      );
      // Only the two scalar keys (foo, count) appear; the nested object is
      // skipped. The standalone "offending" word in the prefix is stripped
      // by the Offending-marker regex, leaving the leading "Generic".
      expect(result).toBe('Generic — foo="bar", count=3');
    });

    it('returns null tail (and uses prefix-only) when the object has only nested-only keys', () => {
      const result = summariseRetryReason(
        'No scalars: { "nested": { "inner": 1 }, "arr": [1, 2] }'
      );
      // scalars.length === 0 → summariseOffendingObject returns null →
      // falls back to the prefix with a trailing period.
      expect(result).toBe('No scalars.');
    });

    it('formats null and undefined-shaped values via formatValue', () => {
      // currentValue: null exercises the `v === null` arm.
      const result = summariseRetryReason(
        'Reason: { "field": "x", "currentValue": null, "proposedValue": "next" }'
      );
      expect(result).toBe('Reason — x: null → "next"');
    });

    it('formats empty arrays as []', () => {
      const result = summariseRetryReason(
        'Reason: { "field": "x", "currentValue": [], "proposedValue": ["a"] }'
      );
      expect(result).toBe('Reason — x: [] → ["a"]');
    });

    it('formats non-string arrays as [...length] summary', () => {
      const result = summariseRetryReason(
        'Reason: { "field": "x", "currentValue": [1, 2, 3], "proposedValue": [4, 5] }'
      );
      expect(result).toBe('Reason — x: […3] → […2]');
    });

    it('formats object-valued current/proposed values as {…}', () => {
      const result = summariseRetryReason(
        'Reason: { "field": "x", "currentValue": { "a": 1 }, "proposedValue": { "b": 2 } }'
      );
      expect(result).toBe('Reason — x: {…} → {…}');
    });

    it('formats number and boolean current/proposed values', () => {
      const result = summariseRetryReason(
        'Reason: { "field": "enabled", "currentValue": false, "proposedValue": 42 }'
      );
      expect(result).toBe('Reason — enabled: false → 42');
    });
  });

  // ─── Controlled expansion + JsonPane Copy ──────────────────────────────

  describe('controlled expanded prop', () => {
    it('renders the body when controlled-expanded=true without internal toggle', () => {
      render(
        <ExecutionTraceEntryRow {...BASE_PROPS} expanded={true} output={{ hello: 'world' }} />
      );
      // Expanded body shows the output JSON.
      expect(screen.getByText(/hello/)).toBeInTheDocument();
    });

    it('fires onExpandedChange in controlled mode and does NOT toggle internal state', async () => {
      const user = userEvent.setup();
      const onExpandedChange = vi.fn();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          expanded={false}
          onExpandedChange={onExpandedChange}
          output={{ k: 1 }}
        />
      );

      // The body is not expanded yet — clicking the row's expand toggle
      // (first button) must call onExpandedChange(true) and leave the body
      // closed because the parent owns the state.
      const buttons = screen.getAllByRole('button');
      await user.click(buttons[0]);

      expect(onExpandedChange).toHaveBeenCalledWith(true);
      // Body still not present — parent didn't yet update the prop.
      expect(screen.queryByText(/"k"/)).not.toBeInTheDocument();
    });
  });

  describe('JsonPane Copy button', () => {
    it('writes the JSON to the clipboard and flips the button label to "Copied"', async () => {
      const user = userEvent.setup();
      const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
      // jsdom doesn't ship navigator.clipboard — stub it.
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
        writable: true,
      });

      render(<ExecutionTraceEntryRow {...BASE_PROPS} output={{ message: 'hello' }} />);
      // Expand the row to reveal the JsonPane.
      const expand = screen.getAllByRole('button')[0];
      await user.click(expand);

      // Find the "Copy" button inside the Output pane.
      const copyBtn = await screen.findByRole('button', { name: /copy output/i });
      await user.click(copyBtn);

      expect(writeText).toHaveBeenCalled();
      const written = writeText.mock.calls[0][0];
      // The pane stringifies non-string output with two-space indentation.
      expect(written).toContain('"message"');
      expect(written).toContain('"hello"');

      // After click the button content briefly switches to "Copied".
      expect(await screen.findByRole('button', { name: /copy output/i })).toHaveTextContent(
        /copied/i
      );
    });

    it('silently swallows clipboard failures (non-secure-context guard)', async () => {
      const user = userEvent.setup();
      const writeText = vi.fn(() => Promise.reject(new Error('not allowed')));
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
        writable: true,
      });

      render(<ExecutionTraceEntryRow {...BASE_PROPS} output="raw text" />);
      const expand = screen.getAllByRole('button')[0];
      await user.click(expand);

      const copyBtn = await screen.findByRole('button', { name: /copy output/i });
      // No error escapes the click — the component catches in its IIFE.
      await user.click(copyBtn);
      expect(writeText).toHaveBeenCalled();
    });
  });

  describe('JsonPane wrap toggle', () => {
    it('starts in horizontal-scroll mode and flips to wrap on click', async () => {
      // Default: long values run off-screen via overflow-x-auto. The
      // operator clicks Wrap and the pre switches to whitespace-pre-wrap
      // so values break at the right margin.
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output={{ k: 'v' }} />);
      fireEvent.click(screen.getAllByRole('button')[0]);

      const outputPane = screen.getByTestId('trace-entry-output-step-1');
      const pre = outputPane.querySelector('pre');
      expect(pre).toHaveAttribute('data-wrap', 'false');

      const wrapBtn = screen.getByTestId('trace-entry-output-step-1-wrap-toggle');
      expect(wrapBtn).toHaveAttribute('aria-pressed', 'false');
      await user.click(wrapBtn);

      expect(pre).toHaveAttribute('data-wrap', 'true');
      expect(wrapBtn).toHaveAttribute('aria-pressed', 'true');
      // Label updates so the operator knows the next click reverts.
      expect(wrapBtn).toHaveTextContent(/no wrap/i);
    });

    it('omits the wrap toggle when the pane is rendering markdown', () => {
      // Markdown wraps naturally — a wrap toggle on the prose view would
      // be both confusing and a no-op.
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          // Multi-line markdown content trips isMarkdown.
          output={'# heading\n\n* item one\n* item two'}
        />
      );
      fireEvent.click(screen.getAllByRole('button')[0]);
      expect(screen.queryByTestId('trace-entry-output-step-1-wrap-toggle')).not.toBeInTheDocument();
    });
  });

  describe('JsonPane Expand → Dialog', () => {
    it('opens a dialog containing the same data when the Expand button is clicked', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output={{ k: 'value-in-dialog' }} />);
      fireEvent.click(screen.getAllByRole('button')[0]);

      // Closed by default — no dialog content yet.
      expect(screen.queryByTestId('trace-entry-output-step-1-dialog')).not.toBeInTheDocument();

      await user.click(screen.getByTestId('trace-entry-output-step-1-expand'));

      const dialog = await screen.findByTestId('trace-entry-output-step-1-dialog');
      expect(dialog).toBeInTheDocument();
      // The dialog re-renders the same data, so the recognisable value
      // shows up there too.
      expect(dialog).toHaveTextContent('value-in-dialog');
    });

    it('defaults the dialog wrap to ON — the whole point of the bigger viewer is reading long values', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output={{ k: 'v' }} />);
      fireEvent.click(screen.getAllByRole('button')[0]);
      await user.click(screen.getByTestId('trace-entry-output-step-1-expand'));

      const dialog = await screen.findByTestId('trace-entry-output-step-1-dialog');
      const pre = dialog.querySelector('pre');
      expect(pre).toHaveAttribute('data-wrap', 'true');

      const dialogWrap = screen.getByTestId('trace-entry-output-step-1-dialog-wrap-toggle');
      expect(dialogWrap).toHaveAttribute('aria-pressed', 'true');
      await user.click(dialogWrap);
      expect(pre).toHaveAttribute('data-wrap', 'false');
    });

    it('keeps the inline wrap state independent of the dialog wrap state', async () => {
      // Toggling Wrap inside the dialog must NOT affect the inline
      // pane, and vice versa — they're separate viewing contexts.
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} output={{ k: 'v' }} />);
      fireEvent.click(screen.getAllByRole('button')[0]);

      const inlinePane = screen.getByTestId('trace-entry-output-step-1');
      const inlinePre = inlinePane.querySelector('pre');
      expect(inlinePre).toHaveAttribute('data-wrap', 'false');

      await user.click(screen.getByTestId('trace-entry-output-step-1-expand'));
      const dialog = await screen.findByTestId('trace-entry-output-step-1-dialog');
      // Dialog defaults to wrap=true; the inline pane stays at wrap=false.
      expect(dialog.querySelector('pre')).toHaveAttribute('data-wrap', 'true');
      expect(inlinePre).toHaveAttribute('data-wrap', 'false');

      // Flip the dialog's wrap off — inline still unaffected.
      await user.click(screen.getByTestId('trace-entry-output-step-1-dialog-wrap-toggle'));
      expect(inlinePre).toHaveAttribute('data-wrap', 'false');
    });
  });

  describe('Copy → Copied state reverts after timeout', () => {
    // Both JsonPane and ErrorPane fire setTimeout(() => setCopied(false), 2000)
    // after a successful clipboard write. Use fake timers so the test can
    // assert the label flips back to "Copy" without waiting two real seconds.

    // user-event v14 has known issues co-operating with vi.useFakeTimers()
    // (its setup uses setTimeout internally), so these tests drive the
    // click via fireEvent + a real navigator.clipboard.writeText that
    // resolves immediately, then flush microtasks and advance the
    // setTimeout that resets the Copied state.

    it('JsonPane reverts the Copy button label to "Copy" after 2s', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText },
          configurable: true,
          writable: true,
        });

        render(<ExecutionTraceEntryRow {...BASE_PROPS} output={{ message: 'hello' }} />);
        // Expand the row to surface the JsonPane.
        fireEvent.click(screen.getAllByRole('button')[0]);

        const copyBtn = screen.getByRole('button', { name: /copy output/i });
        await act(async () => {
          fireEvent.click(copyBtn);
        });

        // Flushing the promise chain inside the click handler's IIFE.
        await act(async () => {
          await Promise.resolve();
        });
        expect(screen.getByText('Copied')).toBeInTheDocument();

        // Advance past the 2000ms revert timeout to fire the setCopied(false).
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2100);
        });

        expect(screen.queryByText('Copied')).not.toBeInTheDocument();
        expect(screen.getByText('Copy')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('ErrorPane reverts the Copy button label after 2s', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText },
          configurable: true,
          writable: true,
        });

        render(
          <ExecutionTraceEntryRow
            {...BASE_PROPS}
            status="failed"
            error="Network error: ETIMEDOUT"
          />
        );
        fireEvent.click(screen.getByRole('button', { name: /Generate Summary/i }));

        const copyBtn = screen.getByRole('button', { name: /copy error message/i });
        await act(async () => {
          fireEvent.click(copyBtn);
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(screen.getByText('Copied')).toBeInTheDocument();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(2100);
        });
        expect(screen.queryByText('Copied')).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('input view: raw vs resolved toggle', () => {
    // When interpolationContext is supplied AND the step's input contains
    // {{...}} template tokens, the JsonPane offers a "Show resolved" toggle
    // that swaps the raw config snapshot for an interpolated one. Without
    // tokens (or without context) the toggle isn't rendered at all.

    const stepInputWithTokens = {
      prompt: 'Summarise {{previous.output}}',
    };

    const interpolationContext = {
      inputData: {},
      stepOutputs: {
        'prior-step': { content: 'the original text' },
      },
      variables: {},
    };

    it('does not render the toggle when interpolationContext is missing', async () => {
      const user = userEvent.setup();
      render(<ExecutionTraceEntryRow {...BASE_PROPS} input={stepInputWithTokens} />);
      await user.click(screen.getByRole('button', { name: /Generate Summary/i }));
      expect(
        screen.queryByTestId('trace-entry-input-resolve-toggle-step-1')
      ).not.toBeInTheDocument();
    });

    it('does not render the toggle when input has no template tokens', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          input={{ prompt: 'plain literal' }}
          interpolationContext={interpolationContext}
        />
      );
      await user.click(screen.getByRole('button', { name: /Generate Summary/i }));
      expect(
        screen.queryByTestId('trace-entry-input-resolve-toggle-step-1')
      ).not.toBeInTheDocument();
    });

    it('renders the "Show resolved" toggle when context + tokens are present', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          input={stepInputWithTokens}
          interpolationContext={interpolationContext}
          previousStepId="prior-step"
        />
      );
      await user.click(screen.getByRole('button', { name: /Generate Summary/i }));
      const toggle = screen.getByTestId('trace-entry-input-resolve-toggle-step-1');
      expect(toggle).toHaveTextContent(/show resolved/i);
    });

    it('clicking the toggle swaps the raw token for the resolved value', async () => {
      const user = userEvent.setup();
      render(
        <ExecutionTraceEntryRow
          {...BASE_PROPS}
          input={stepInputWithTokens}
          interpolationContext={interpolationContext}
          previousStepId="prior-step"
        />
      );
      await user.click(screen.getByRole('button', { name: /Generate Summary/i }));

      // Raw view: the literal template token is visible in the JsonPretty
      // output. The exact rendered text may include syntax highlighting,
      // so use a substring match against the pane container.
      const pane = screen.getByTestId('trace-entry-input-step-1');
      expect(pane.textContent).toContain('{{previous.output}}');

      // Toggle and expect the substituted value to replace it.
      await user.click(screen.getByTestId('trace-entry-input-resolve-toggle-step-1'));
      expect(pane.textContent).not.toContain('{{previous.output}}');
      expect(pane.textContent).toContain('the original text');

      // Toggle label flips so the operator can return to the raw snapshot.
      expect(screen.getByTestId('trace-entry-input-resolve-toggle-step-1')).toHaveTextContent(
        /show raw/i
      );
    });
  });

  describe('step-type chip palette', () => {
    // The chip should colour-match the workflow builder's category palette
    // (and the Gantt timeline strip) so a step's identity reads the same
    // across all three surfaces.
    const cases: Array<{ stepType: string; category: string; bgFragment: string }> = [
      { stepType: 'llm_call', category: 'agent', bgFragment: 'bg-category-1/15' },
      { stepType: 'route', category: 'decision', bgFragment: 'bg-category-7/15' },
      { stepType: 'send_notification', category: 'output', bgFragment: 'bg-category-8/15' },
      { stepType: 'orchestrator', category: 'orchestration', bgFragment: 'bg-category-2/15' },
      { stepType: 'tool_call', category: 'input', bgFragment: 'bg-muted' },
    ];

    for (const { stepType, category, bgFragment } of cases) {
      it(`renders ${stepType} chip with the ${category} category palette`, () => {
        render(<ExecutionTraceEntryRow {...BASE_PROPS} stepType={stepType} />);
        const chip = screen.getByTestId('trace-entry-step-type-step-1');
        expect(chip).toHaveAttribute('data-category', category);
        expect(chip.className).toContain(bgFragment);
      });
    }

    it('falls back to the muted palette for an unknown step type', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} stepType="not_a_real_type" />);
      const chip = screen.getByTestId('trace-entry-step-type-step-1');
      expect(chip).not.toHaveAttribute('data-category');
      expect(chip.className).toContain('bg-muted');
    });
  });

  // ── Agent chip ──────────────────────────────────────────────────────────
  // For `agent_call` trace entries the API loader resolves the step's
  // slug to `{ id, slug, name }` and the row renders a chip next to the
  // step-type pill that links to the agent's edit page. These tests
  // pin the chip-only-when-set behaviour and the link target.
  describe('agent chip', () => {
    const AGENT = { id: 'agent-cuid-1', slug: 'researcher', name: 'Researcher' };

    it('renders the chip with the agent name when the `agent` prop is set', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} stepType="agent_call" agent={AGENT} />);
      const chip = screen.getByTestId('trace-entry-agent-step-1');
      expect(chip).toHaveTextContent(`Agent · ${AGENT.name}`);
    });

    it('links to the agent edit page in the same tab', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} stepType="agent_call" agent={AGENT} />);
      const chip = screen.getByTestId('trace-entry-agent-step-1');
      expect(chip.getAttribute('href')).toBe(`/admin/orchestration/agents/${AGENT.id}`);
      // Plain in-tab navigation — no `target="_blank"`. Operators
      // can use middle-click or cmd-click if they want a new tab.
      expect(chip.getAttribute('target')).toBeNull();
    });

    it('omits the chip when `agent` is undefined (non-agent_call steps)', () => {
      render(<ExecutionTraceEntryRow {...BASE_PROPS} stepType="llm_call" />);
      expect(screen.queryByTestId('trace-entry-agent-step-1')).not.toBeInTheDocument();
    });

    it('omits the chip on agent_call steps whose slug did not resolve to an active agent', () => {
      // The API loader leaves `agent` absent when the slug isn't in the
      // current registry — better than rendering a broken chip.
      render(<ExecutionTraceEntryRow {...BASE_PROPS} stepType="agent_call" />);
      expect(screen.queryByTestId('trace-entry-agent-step-1')).not.toBeInTheDocument();
    });
  });
});

describe('ExecutionTraceEntryRow — model parameters on the request line (t-911, t-913)', () => {
  it('names the further model parameters a step asked for', () => {
    render(
      <ExecutionTraceEntryRow
        {...BASE_PROPS}
        requestParams={{
          stopSequences: ['END', '###'],
          topP: 0.9,
          verbosity: 'low',
          parallelToolCalls: false,
          serviceTier: 'flex',
        }}
      />
    );

    expect(screen.getByTestId('trace-entry-request-params-step-1')).toHaveTextContent(
      'Request — stop: 2 · topP: 0.9 · verbosity: low · parallel tools: off · tier: flex'
    );
  });
  it('names provider web search and code execution when the step turned them on', () => {
    render(
      <ExecutionTraceEntryRow
        {...BASE_PROPS}
        requestParams={{ providerTools: { webSearch: {}, codeExecution: {} } }}
      />
    );

    expect(screen.getByTestId('trace-entry-request-params-step-1')).toHaveTextContent(
      'Request — web search: on · code execution: on'
    );
  });

  it('names code execution alone, without web search', () => {
    render(
      <ExecutionTraceEntryRow
        {...BASE_PROPS}
        requestParams={{ providerTools: { codeExecution: {} } }}
      />
    );

    const line = screen.getByTestId('trace-entry-request-params-step-1');
    expect(line).toHaveTextContent('Request — code execution: on');
    expect(line).not.toHaveTextContent('web search');
  });
});

describe('ExecutionTraceEntryRow — privacy counts (§127, t-991)', () => {
  it("shows the step's privacy counts", () => {
    render(
      <ExecutionTraceEntryRow
        {...BASE_PROPS}
        privacy={{
          mode: 'detect',
          calls: 1,
          counts: { EMAIL: 2 },
          embeddingCalls: 0,
          embeddingCounts: {},
        }}
      />
    );
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent(
      'Privacy (detect): 2 EMAIL found across 1 call'
    );
  });

  it('shows nothing for a step without counts', () => {
    render(<ExecutionTraceEntryRow {...BASE_PROPS} />);
    expect(screen.queryByTestId('privacy-counts')).toBeNull();
  });
});
