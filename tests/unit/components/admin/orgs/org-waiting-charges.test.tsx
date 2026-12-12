// @vitest-environment happy-dom

/**
 * OrgWaitingCharges (§144 t-1233): an org's AI charges that failed and wait
 * to be charged or written off, on the staff org page. One line per waiting
 * charge naming what it was, when, how long it has failed and the last
 * error's code; staff write one off, or every one listed, with a reason, or
 * try one or all now and are told what happened to each (t-1237); nothing
 * shows while none waits.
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
    costRowMissing: false,
    ...overrides,
  };
}

const CREDITS = { unit: { singular: 'credit', plural: 'credits' }, currency: 'gbp' };

interface RenderOptions {
  total?: number;
  mayChange?: boolean;
  way?: StaffBalanceJson['way'];
  notRetried?: StaffBalanceJson['waitingNotRetried'];
}

function renderWaiting(
  charges: Waiting[],
  {
    total = charges.length,
    mayChange = true,
    way = 'prepaid_unit',
    notRetried = null,
  }: RenderOptions = {}
) {
  return render(
    <OrgWaitingCharges
      orgId={ORG}
      charges={charges}
      total={total}
      mayChange={mayChange}
      way={way}
      measure={CREDITS}
      notRetried={notRetried}
    />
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
    expect(
      screen.getByText('Try them now or write them off from the install organisation.')
    ).toBeInTheDocument();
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

describe('OrgWaitingCharges: trying a charge now (t-1237)', () => {
  it('says what each action does, and nothing about the sweep stopping for an active, charged org', () => {
    renderWaiting([waiting('cost-1')]);
    expect(
      screen.getByText(
        'Charging these calls failed. Try now charges one at once and tells you what happened; Write off drops it for good. Otherwise the charge sweep tries each again on every run, however old it is, until it goes through.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByTestId('org-waiting-not-retried')).not.toBeInTheDocument();
  });

  it.each([
    [
      'exempt',
      'This organisation is exempt from charging, so Sunrise will not try these again by itself.',
    ],
    ['suspended', 'This organisation is suspended, so Sunrise will not try these again by itself.'],
  ] as const)('says Sunrise will not retry them by itself for an org that is %s', (state, text) => {
    renderWaiting([waiting('cost-1')], { notRetried: state });
    expect(screen.getByTestId('org-waiting-not-retried')).toHaveTextContent(text);
  });

  it('tries one now, then lists what happened to it, in the org’s unit, and refreshes when closed', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      retried: [{ costLogId: 'cost-2', outcome: 'charged', amountMicros: '3900000' }],
    });
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1'), waiting('cost-2', { activityKey: 'report_draft' })]);

    const line = screen.getAllByTestId('org-waiting-charge')[1];
    await user.click(within(line).getByRole('button', { name: 'Try now' }));
    expect(within(dialog()).getByRole('heading', { name: 'Try this charge now' })).toBeVisible();
    // Before staff press it: a late charge may take the balance below zero.
    expect(dialog()).toHaveTextContent('A charge may take the balance below zero');
    await user.click(within(dialog()).getByRole('button', { name: 'Try now' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/waiting-charges/retry`, {
      body: { costLogIds: ['cost-2'] },
    });
    expect(await within(dialog()).findByTestId('retry-results')).toHaveTextContent(
      'report_draft: charged 3.9 credits.'
    );
    expect(mockRefresh).not.toHaveBeenCalled();
    await user.click(within(dialog()).getByRole('button', { name: 'Done' }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('tries every one that can be tried, and words each outcome, a failure with its code', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      retried: [
        { costLogId: 'cost-1', outcome: 'already_charged' },
        { costLogId: 'cost-2', outcome: 'failed', code: 'P2034' },
        { costLogId: 'cost-4', outcome: 'not_charged' },
        { costLogId: 'cost-5', outcome: 'written_off' },
      ],
    });
    const user = userEvent.setup();
    renderWaiting([
      waiting('cost-1'),
      waiting('cost-2', { operation: 'embedding' }),
      waiting('cost-3', { costRowMissing: true }),
      waiting('cost-4'),
      waiting('cost-5', { operation: 'embedding' }),
    ]);

    await user.click(screen.getByRole('button', { name: 'Try all 4 now' }));
    expect(
      within(dialog()).getByRole('heading', { name: 'Try 4 waiting charges now' })
    ).toBeVisible();
    await user.click(within(dialog()).getByRole('button', { name: 'Try now' }));

    // The one whose cost row is gone is not sent.
    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/waiting-charges/retry`, {
      body: { costLogIds: ['cost-1', 'cost-2', 'cost-4', 'cost-5'] },
    });
    const results = await within(dialog()).findByTestId('retry-results');
    expect(results).toHaveTextContent('chat: already charged.');
    expect(results).toHaveTextContent('embedding: failed again, error P2034. It is still waiting.');
    expect(results).toHaveTextContent('chat: nothing to charge.');
    expect(results).toHaveTextContent('embedding: written off meanwhile, so not charged.');
  });

  it('says under postpaid that a retried charge is billed late, not that it reaches the balance', async () => {
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')], { way: 'postpaid' });
    await user.click(screen.getByRole('button', { name: 'Try now' }));
    expect(dialog()).toHaveTextContent('It is billed in the period it is written in');
    expect(dialog()).not.toHaveTextContent('below zero');
  });

  it('offers only the write-off for a charge whose cost row is gone, and says why on its line', () => {
    renderWaiting([waiting('cost-1', { costRowMissing: true }), waiting('cost-2')]);
    const [gone, kept] = screen.getAllByTestId('org-waiting-charge');
    expect(gone).toHaveTextContent(
      "The call's record has been deleted, so this charge cannot be tried again. It can only be written off."
    );
    expect(within(gone).queryByRole('button', { name: 'Try now' })).not.toBeInTheDocument();
    expect(within(gone).getByRole('button', { name: 'Write off' })).toBeInTheDocument();
    expect(within(kept).getByRole('button', { name: 'Try now' })).toBeInTheDocument();
    // With one left that can be tried, no try-all.
    expect(screen.queryByRole('button', { name: /Try all/ })).not.toBeInTheDocument();
  });

  it('shows a refused retry beside the button, keeps the dialog open, and reads the page again when closed', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('A charge is no longer waiting; reload it', 'VALIDATION_ERROR', 400)
    );
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);

    await user.click(screen.getByRole('button', { name: 'Try now' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Try now' }));

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'A charge is no longer waiting; reload it'
    );
    expect(screen.queryByTestId('retry-results')).not.toBeInTheDocument();
    expect(mockRefresh).not.toHaveBeenCalled();
    // The refusal says the list is stale: closing reads it again.
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('closes without a request or a refresh when cancelled', async () => {
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);
    await user.click(screen.getByRole('button', { name: 'Try now' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(apiClient.post).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('lists nothing when the answer is not one it can read, and still refreshes on close', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ unexpected: true });
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);
    await user.click(screen.getByRole('button', { name: 'Try now' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Try now' }));
    const results = await within(dialog()).findByTestId('retry-results');
    expect(within(results).queryAllByRole('listitem')).toHaveLength(0);
    expect(results).toHaveTextContent('Tried, but the answer could not be read.');
    await user.click(within(dialog()).getByRole('button', { name: 'Done' }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('explains the outcomes in a help popover', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      retried: [{ costLogId: 'cost-1', outcome: 'already_charged' }],
    });
    const user = userEvent.setup();
    renderWaiting([waiting('cost-1')]);
    await user.click(screen.getByRole('button', { name: 'Try now' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Try now' }));
    await within(dialog()).findByTestId('retry-results');
    await user.click(within(dialog()).getByRole('button', { name: 'More information' }));
    expect(
      await screen.findByText(/Already charged: the sweep charged it first/)
    ).toBeInTheDocument();
  });
});
