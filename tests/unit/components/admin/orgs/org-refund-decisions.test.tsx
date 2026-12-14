// @vitest-environment happy-dom

/**
 * OrgRefundDecisions (§144 t-1239): the refunds and lost disputes waiting on
 * staff on the org page. One line per undecided record saying what was
 * refunded of which pack and when, and how many of its credits are unused,
 * with three acts (remove the unused credits, remove another amount, leave
 * the balance alone); each refund that failed after credits were removed for
 * it, with the amount, to give back or leave. Nothing shows while nothing
 * waits.
 *
 * @see components/admin/orgs/org-refund-decisions.tsx
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OrgRefundDecisions } from '@/components/admin/orgs/org-refund-decisions';
import type { StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
import { apiClient } from '@/lib/api/client';
import { testFormatter } from '@/tests/helpers/i18n';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
  APIClientError: class APIClientError extends Error {},
}));

const mockRefresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

const ORG = 'cmorg000000000000000acme1';
const URL = `/api/v1/admin/orgs/${ORG}/balance/refund-decisions`;
const CREDITS = { unit: { singular: 'credit', plural: 'credits' }, currency: 'gbp' };
const M = '000000';

type RefundRecord = StaffBalanceJson['refundRecords'][number];

function record(overrides: Partial<RefundRecord> = {}): RefundRecord {
  return {
    id: 'rev-1',
    kind: 'REFUND',
    amountMinor: '2000',
    currency: 'gbp',
    reason: null,
    note: null,
    learnedAt: '2026-12-12T09:30:00.000Z',
    failedAt: null,
    removedMicros: null,
    payment: {
      id: 'pay-1',
      packKey: 'starter',
      topUp: false,
      currency: 'gbp',
      amountMinor: '4000',
    },
    credits: {
      packMicros: `500${M}`,
      unusedMicros: `300${M}`,
      usedMicros: `200${M}`,
      expiredMicros: '0',
      removedMicros: '0',
      removableMicros: `500${M}`,
    },
    ...overrides,
  };
}

function renderList(records: RefundRecord[], mayChange = true) {
  return render(
    <OrgRefundDecisions
      orgId={ORG}
      records={records}
      measure={CREDITS}
      balanceMicros={`1240${M}`}
      mayChange={mayChange}
    />
  );
}

const dialog = () => screen.getByRole('dialog');
const short = (iso: string) => testFormatter().dateTime(new Date(iso), 'short');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.post).mockResolvedValue({});
});

describe('OrgRefundDecisions', () => {
  it('renders nothing while nothing waits', () => {
    const { container } = renderList([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('says what was refunded of which pack and when, and how many credits are unused', () => {
    renderList([record({ reason: 'requested_by_customer', note: 'goodwill' })]);

    expect(
      screen.getByRole('heading', { name: '1 refund waiting for a decision' })
    ).toBeInTheDocument();
    const line = screen.getByTestId('org-refund-record');
    expect(line).toHaveTextContent(
      `£20.00 of the £40.00 starter pack was refunded on ${short('2026-12-12T09:30:00.000Z')}. 300 of its 500 credits are unused.`
    );
    expect(line).toHaveTextContent('At most 500 credits can be removed');
    expect(line).toHaveTextContent(
      'The payment provider’s reason: requested_by_customer. Its note: goodwill.'
    );
    for (const name of [
      'Remove the unused credits',
      'Remove another amount',
      'Leave the balance alone',
    ]) {
      expect(within(line).getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('words a lost dispute, a top-up, and a pack with nothing left to remove', () => {
    renderList([
      record({
        id: 'rev-2',
        kind: 'DISPUTE',
        amountMinor: '4000',
        payment: {
          id: 'pay-2',
          packKey: 'starter',
          topUp: true,
          currency: 'gbp',
          amountMinor: '4000',
        },
        credits: { ...record().credits!, unusedMicros: '0', removableMicros: '0' },
      }),
      record({ id: 'rev-3', credits: null }),
    ]);
    const [dispute, bare] = screen.getAllByTestId('org-refund-record');
    expect(dispute).toHaveTextContent(
      `A dispute of £40.00 on the £40.00 starter (top-up) pack was lost on ${short('2026-12-12T09:30:00.000Z')}.`
    );
    expect(dispute).toHaveTextContent('None of its credits can be removed');
    // Nothing can be removed: only leaving the balance alone is offered.
    expect(
      within(dispute)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Leave the balance alone']);
    expect(within(bare).getAllByRole('button')).toHaveLength(1);
  });

  it('removes the unused credits from the pack only, with a reason, then refreshes', async () => {
    const user = userEvent.setup();
    renderList([record()]);

    await user.click(screen.getByRole('button', { name: 'Remove the unused credits' }));
    expect(dialog()).toHaveTextContent('Removes 300 credits from what is left of the pack');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), ' Unused pack ');
    await user.click(within(dialog()).getByRole('button', { name: 'Remove credits' }));

    expect(apiClient.post).toHaveBeenCalledWith(URL, {
      body: {
        recordId: 'rev-1',
        decision: 'remove',
        amountMicros: `300${M}`,
        reach: 'pack',
        reason: 'Unused pack',
      },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('offers the unused credits no more than what can be removed', async () => {
    const user = userEvent.setup();
    renderList([
      record({
        credits: { ...record().credits!, unusedMicros: `300${M}`, removableMicros: `120${M}` },
      }),
    ]);
    await user.click(screen.getByRole('button', { name: 'Remove the unused credits' }));
    expect(dialog()).toHaveTextContent('Removes 120 credits');
  });

  it('removes another amount, never past what can be removed', async () => {
    const user = userEvent.setup();
    renderList([record()]);

    await user.click(screen.getByRole('button', { name: 'Remove another amount' }));
    const amount = within(dialog()).getByRole('textbox', { name: /Amount in credits/ });
    await user.type(amount, '600');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Half refund');
    await user.click(within(dialog()).getByRole('button', { name: 'Remove credits' }));
    expect(apiClient.post).not.toHaveBeenCalled();
    expect(dialog()).toHaveTextContent('At most 500 credits can be removed');

    await user.clear(amount);
    await user.type(amount, '150');
    await user.click(within(dialog()).getByRole('button', { name: 'Remove credits' }));
    expect(apiClient.post).toHaveBeenCalledWith(URL, {
      body: {
        recordId: 'rev-1',
        decision: 'remove',
        amountMicros: `150${M}`,
        reach: 'balance',
        reason: 'Half refund',
      },
    });
  });

  it('refuses no amount, and no reason, before posting', async () => {
    const user = userEvent.setup();
    renderList([record()]);
    await user.click(screen.getByRole('button', { name: 'Remove another amount' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '0');
    await user.click(within(dialog()).getByRole('button', { name: 'Remove credits' }));
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('leaves the balance alone with a reason', async () => {
    const user = userEvent.setup();
    renderList([record()]);
    await user.click(screen.getByRole('button', { name: 'Leave the balance alone' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Goodwill');
    await user.click(within(dialog()).getByRole('button', { name: 'Leave it' }));
    expect(apiClient.post).toHaveBeenCalledWith(URL, {
      body: { recordId: 'rev-1', decision: 'keep', reason: 'Goodwill' },
    });
  });

  it('shows a failed refund with what was removed, to give back or leave', async () => {
    const user = userEvent.setup();
    renderList([
      record({
        id: 'rev-9',
        failedAt: '2026-12-13T10:00:00.000Z',
        removedMicros: `40${M}`,
      }),
    ]);
    expect(
      screen.queryByRole('heading', { name: /waiting for a decision/ })
    ).not.toBeInTheDocument();
    const line = screen.getByTestId('org-refund-failed');
    expect(line).toHaveTextContent(
      `A refund of £20.00 on the starter pack failed or was cancelled at the payment provider on ${short('2026-12-13T10:00:00.000Z')}, after 40 credits were removed for it.`
    );

    await user.click(within(line).getByRole('button', { name: 'Give the credits back' }));
    const amount = within(dialog()).getByRole('textbox', { name: /Amount in credits/ });
    expect(amount).toHaveValue('40');
    await user.clear(amount);
    await user.type(amount, '41');
    await user.click(within(dialog()).getByRole('button', { name: 'Give back' }));
    expect(apiClient.post).not.toHaveBeenCalled();
    expect(dialog()).toHaveTextContent('At most 40 credits can be given back');
    await user.clear(amount);
    await user.type(amount, '40');
    await user.click(within(dialog()).getByRole('button', { name: 'Give back' }));
    expect(apiClient.post).toHaveBeenCalledWith(URL, {
      body: {
        recordId: 'rev-9',
        decision: 'settle_failure',
        giveBackMicros: `40${M}`,
        reason: 'Refund rev-9 failed at the payment provider: credits given back',
      },
    });
  });

  it('leaves the balance alone after a failed refund, giving back nothing', async () => {
    const user = userEvent.setup();
    renderList([record({ failedAt: '2026-12-13T10:00:00.000Z', removedMicros: `40${M}` })]);
    await user.click(screen.getByRole('button', { name: 'Leave the balance alone' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Paid by transfer');
    await user.click(within(dialog()).getByRole('button', { name: 'Leave it' }));
    expect(apiClient.post).toHaveBeenCalledWith(URL, {
      body: {
        recordId: 'rev-1',
        decision: 'settle_failure',
        giveBackMicros: '0',
        reason: 'Paid by transfer',
      },
    });
  });

  it('shows a failed save beside the button, and keeps the dialog open', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockRejectedValue(
      new Error('That refund’s credits were already decided')
    );
    renderList([record()]);
    await user.click(screen.getByRole('button', { name: 'Leave the balance alone' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Goodwill');
    await user.click(within(dialog()).getByRole('button', { name: 'Leave it' }));
    expect(dialog()).toBeVisible();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('offers no act to staff who may not decide, and says where to', () => {
    renderList(
      [record(), record({ id: 'rev-9', failedAt: '2026-12-13T10:00:00.000Z', removedMicros: '1' })],
      false
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('Decide them from the install organisation.')).toBeInTheDocument();
  });

  it('says when the list shows only the oldest 100', () => {
    renderList(
      Array.from({ length: 100 }, (_, i) => record({ id: `rev-${i}` })),
      false
    );
    expect(screen.getByText('Showing the 100 waiting longest.')).toBeInTheDocument();
  });
});
