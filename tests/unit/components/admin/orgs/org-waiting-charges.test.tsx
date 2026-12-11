// @vitest-environment happy-dom

/**
 * OrgWaitingCharges (§144 t-1233): an org's AI charges that failed and wait
 * to be charged or written off, on the staff org page. One line per waiting
 * charge naming what it was, when, how long it has failed and the last
 * error's code; staff write one off, or every one listed, with a reason;
 * nothing shows while none waits.
 *
 * @see components/admin/orgs/org-waiting-charges.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OrgWaitingCharges } from '@/components/admin/orgs/org-waiting-charges';
import type { StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
import { apiClient, APIClientError } from '@/lib/api/client';
import { testFormatter } from '@/tests/helpers/i18n';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
  APIClientError: class APIClientError extends Error {
    constructor(
      message: string,
      public code?: string,
      public status?: number,
      public details?: Record<string, unknown>
    ) {
      super(message);
    }
  },
}));

const mockRefresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

const ORG = 'cmorg000000000000000acme1';
const BASE = `/api/v1/admin/orgs/${ORG}`;

type Waiting = StaffBalanceJson['waitingCharges'][number];

function waiting(id: string, overrides: Partial<Waiting> = {}): Waiting {
  return {
    costLogId: id,
    operation: 'chat',
    activityKey: null,
    occurredAt: '2026-12-09T09:30:00.000Z',
    firstFailedAt: '2026-12-09T09:31:00.000Z',
    lastFailedAt: '2026-12-10T09:31:00.000Z',
    lastError: 'P2034',
    ...overrides,
  };
}

function renderWaiting(charges: Waiting[], { total = charges.length, mayChange = true } = {}) {
  return render(
    <OrgWaitingCharges orgId={ORG} charges={charges} total={total} mayChange={mayChange} />
  );
}

const dialog = () => screen.getByRole('dialog');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.post).mockResolvedValue({});
});

describe('OrgWaitingCharges', () => {
  it('renders nothing while no charge waits', () => {
    const { container } = renderWaiting([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('names what each was, when it was used, how long it has failed and the last error', () => {
    const charge = waiting('cost-1', { activityKey: 'report_draft' });
    renderWaiting([charge, waiting('cost-2')]);

    expect(screen.getByRole('heading', { name: '2 AI charges waiting' })).toBeInTheDocument();
    const [first, second] = screen.getAllByTestId('org-waiting-charge');
    const format = testFormatter();
    expect(first).toHaveTextContent(
      `report_draft, used ${format.dateTime(new Date(charge.occurredAt), 'dateTime')}. First failed ${format.relativeTime(new Date(charge.firstFailedAt))}; last error P2034.`
    );
    // With no activity, the operation names it.
    expect(second).toHaveTextContent(/^chat, used /);
  });

  it('says one charge in the singular, and how many are not listed', () => {
    renderWaiting([waiting('cost-1')], { total: 140 });
    expect(screen.getByRole('heading', { name: '140 AI charges waiting' })).toBeInTheDocument();
    expect(screen.getByText('Showing the 1 waiting longest of 140.')).toBeInTheDocument();
  });

  it('heads a single charge in the singular, with no write-off-all', () => {
    renderWaiting([waiting('cost-1')]);
    expect(screen.getByRole('heading', { name: '1 AI charge waiting' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Write off all/ })).not.toBeInTheDocument();
  });

  it('offers no action to staff who may not write off, and says where to', () => {
    renderWaiting([waiting('cost-1'), waiting('cost-2')], { mayChange: false });

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('Write them off from the install organisation.')).toBeInTheDocument();
  });

  it('writes one off with the reason given, then refreshes the page', async () => {
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1'), waiting('cost-2')]);

    const line = screen.getAllByTestId('org-waiting-charge')[1];
    await user.click(within(line).getByRole('button', { name: 'Write off' }));
    expect(within(dialog()).getByRole('heading', { name: 'Write off this charge' })).toBeVisible();
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), ' Outage ');
    await user.click(within(dialog()).getByRole('button', { name: 'Write off' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/waiting-charges`, {
      body: { costLogIds: ['cost-2'], reason: 'Outage' },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('writes off every one listed at once', async () => {
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1'), waiting('cost-2'), waiting('cost-3')]);

    await user.click(screen.getByRole('button', { name: 'Write off all 3' }));
    expect(
      within(dialog()).getByRole('heading', { name: 'Write off 3 waiting charges' })
    ).toBeVisible();
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Goodwill');
    await user.click(within(dialog()).getByRole('button', { name: 'Write off' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/waiting-charges`, {
      body: { costLogIds: ['cost-1', 'cost-2', 'cost-3'], reason: 'Goodwill' },
    });
  });

  it('refuses to write off with no reason, without a request', async () => {
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);

    await user.click(screen.getByRole('button', { name: 'Write off' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Write off' }));

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Give a reason of up to 500 characters.'
    );
  });

  it('shows a refused save beside the button, and keeps the dialog open', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('A charge is no longer waiting; reload it', 'VALIDATION_ERROR', 400)
    );
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);

    await user.click(screen.getByRole('button', { name: 'Write off' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Outage');
    await user.click(within(dialog()).getByRole('button', { name: 'Write off' }));

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'A charge is no longer waiting; reload it'
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('has a help popover on the reason, saying where it is recorded', async () => {
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);

    await user.click(screen.getByRole('button', { name: 'Write off' }));
    await user.click(within(dialog()).getByRole('button', { name: 'More information' }));

    expect(
      await screen.findByText(
        "Why it will not be charged. Recorded with your name in the audit log, and in the ledger's CSV beside the entry."
      )
    ).toBeInTheDocument();
  });

  it('keeps a long operation name inside its card', () => {
    renderWaiting([waiting('cost-1', { operation: 'x'.repeat(300) })]);
    const text = within(screen.getByTestId('org-waiting-charge')).getByText(/x{300}/);
    expect(text).toHaveClass('min-w-0', 'break-words');
    expect(screen.getByTestId('org-waiting-charges')).toHaveClass('min-w-0');
  });
});
