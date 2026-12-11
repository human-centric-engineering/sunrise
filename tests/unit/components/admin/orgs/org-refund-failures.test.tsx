// @vitest-environment happy-dom

/**
 * OrgRefundFailures (§144 t-1232): a pack's refund that failed at the
 * payment provider after the org's balance was reduced for it, on the staff
 * org page. One line per marked payment naming the pack, the amount and the
 * date; staff give the credits back (the adjustment form, filled) or mark it
 * settled another way with a reason; nothing shows while nothing is marked.
 *
 * @see components/admin/orgs/org-refund-failures.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OrgRefundFailures } from '@/components/admin/orgs/org-refund-failures';
import type { BalanceMeasure, StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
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
const FAILED_AT = '2026-12-10T09:30:00.000Z';
const CREDITS: BalanceMeasure = {
  unit: { singular: 'credit', plural: 'credits' },
  currency: 'gbp',
};

type Lot = StaffBalanceJson['lots'][number];
type Payment = NonNullable<Lot['payment']>;

function payment(overrides: Partial<Payment> = {}): Payment {
  return {
    id: 'pay-1',
    packKey: 'medium',
    topUp: false,
    status: 'PAID',
    currency: 'gbp',
    amountMinor: '4000',
    taxMinor: '800',
    refundedMinor: '0',
    dispute: 'NONE',
    disputeAppliedAt: null,
    refundFailedMicros: '40000000',
    refundFailedMinor: '4000',
    refundFailedAt: FAILED_AT,
    updatedAt: FAILED_AT,
    ...overrides,
  };
}

function lot(id: string, pay: Payment | null): Lot {
  return {
    id,
    kind: 'PURCHASE',
    amountMicros: '40000000',
    remainingMicros: '0',
    moneyValueMinor: '4000',
    currency: 'gbp',
    expiresAt: null,
    priceBookVersionId: 'ver-1',
    planKey: null,
    periodStart: null,
    reference: null,
    reason: null,
    createdAt: '2026-11-10T12:00:00.000Z',
    payment: pay,
  };
}

function renderFailures(lots: Lot[], mayChange = true) {
  return render(
    <OrgRefundFailures
      orgId={ORG}
      lots={lots}
      measure={CREDITS}
      balanceMicros="12000000"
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

describe('OrgRefundFailures', () => {
  it('renders nothing while no payment is marked', () => {
    const { container } = renderFailures([
      lot(
        'lot-1',
        payment({ refundFailedMicros: null, refundFailedMinor: null, refundFailedAt: null })
      ),
      lot('lot-2', null),
    ]);

    expect(container).toBeEmptyDOMElement();
  });

  it('names the pack, the amount and the date, and says the balance was reduced for a refund that did not reach the org', () => {
    renderFailures([lot('lot-1', payment())]);

    const line = screen.getByTestId('org-refund-failure');
    expect(line).toHaveTextContent(
      `medium: a refund of £40.00 failed or was cancelled at the payment provider, recorded ${short(FAILED_AT)}.`
    );
    expect(line).toHaveTextContent(
      "The refund's share of the pack, 40 credits, was taken from the org's balance"
    );
  });

  it('shows one line per marked payment, a top-up named as one, and no amount when the provider gave none', () => {
    renderFailures([
      lot('lot-1', payment()),
      lot(
        'lot-2',
        payment({ id: 'pay-2', packKey: 'small', topUp: true, refundFailedMinor: null })
      ),
      lot('lot-3', payment({ id: 'pay-3', refundFailedMicros: null, refundFailedAt: null })),
    ]);

    const lines = screen.getAllByTestId('org-refund-failure');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toHaveTextContent(
      `small (top-up): a refund failed or was cancelled at the payment provider, recorded ${short(FAILED_AT)}.`
    );
  });

  it('offers no action to staff who may not change the balance, and says where to resolve it', () => {
    renderFailures([lot('lot-1', payment())], false);

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('Resolve it from the install organisation.')).toBeInTheDocument();
  });

  it('gives the credits back through the adjustment form, filled with the amount and a reason naming the payment', async () => {
    const user = userEvent.setup();
    renderFailures([lot('lot-1', payment())]);

    await user.click(screen.getByRole('button', { name: 'Give the credits back' }));

    expect(within(dialog()).getByRole('textbox', { name: /Amount in credits/ })).toHaveValue('40');
    expect(within(dialog()).getByRole('textbox', { name: /Reason/ })).toHaveValue(
      'Refund of payment pay-1 failed at the payment provider: credits given back'
    );
    // Giving back only ever adds: the direction is not offered.
    expect(within(dialog()).queryByRole('radio', { name: 'Take away' })).toBeNull();
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/adjustments`, {
      body: {
        amountMicros: '40000000',
        reason: 'Refund of payment pay-1 failed at the payment provider: credits given back',
        refundFailurePaymentId: 'pay-1',
        refundFailureMicros: '40000000',
      },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('refills the give-back form when the mark changes after a refresh (review round 3)', async () => {
    const user = userEvent.setup();
    const view = (micros: string) => (
      <OrgRefundFailures
        orgId={ORG}
        lots={[lot('lot-1', payment({ refundFailedMicros: micros }))]}
        measure={CREDITS}
        balanceMicros="12000000"
        mayChange
      />
    );
    const { rerender } = render(view('40000000'));
    rerender(view('60000000'));

    await user.click(screen.getByRole('button', { name: 'Give the credits back' }));

    expect(within(dialog()).getByRole('textbox', { name: /Amount in credits/ })).toHaveValue('60');
  });

  it('lets staff change the amount given back before saving', async () => {
    const user = userEvent.setup();
    renderFailures([lot('lot-1', payment())]);

    await user.click(screen.getByRole('button', { name: 'Give the credits back' }));
    const amount = within(dialog()).getByRole('textbox', { name: /Amount in credits/ });
    await user.clear(amount);
    await user.type(amount, '24');
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));

    expect(apiClient.post).toHaveBeenCalledWith(
      `${BASE}/balance/adjustments`,
      expect.objectContaining({
        body: expect.objectContaining({
          amountMicros: '24000000',
          refundFailurePaymentId: 'pay-1',
        }),
      })
    );
  });

  it('marks it settled another way with the reason given, then refreshes the page', async () => {
    const user = userEvent.setup();
    renderFailures([lot('lot-1', payment())]);

    await user.click(screen.getByRole('button', { name: 'Mark settled another way' }));
    await user.type(
      within(dialog()).getByRole('textbox', { name: /Reason/ }),
      ' Paid by transfer '
    );
    await user.click(within(dialog()).getByRole('button', { name: 'Mark settled' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/refund-failures`, {
      body: { paymentId: 'pay-1', refundFailureMicros: '40000000', reason: 'Paid by transfer' },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('refuses to settle with no reason, without a request', async () => {
    const user = userEvent.setup();
    renderFailures([lot('lot-1', payment())]);

    await user.click(screen.getByRole('button', { name: 'Mark settled another way' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Mark settled' }));

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Give a reason of up to 500 characters.'
    );
  });

  it('shows a refused save beside the button, and keeps the dialog open', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('That payment has no failed refund to resolve', 'NOT_FOUND', 404)
    );
    const user = userEvent.setup();
    renderFailures([lot('lot-1', payment())]);

    await user.click(screen.getByRole('button', { name: 'Mark settled another way' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Paid');
    await user.click(within(dialog()).getByRole('button', { name: 'Mark settled' }));

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'That payment has no failed refund to resolve'
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('has a help popover on the reason, saying what it is for', async () => {
    const user = userEvent.setup();
    renderFailures([lot('lot-1', payment())]);

    await user.click(screen.getByRole('button', { name: 'Mark settled another way' }));
    await user.click(within(dialog()).getByRole('button', { name: 'More information' }));

    expect(
      await screen.findByText(
        'How the customer was paid instead. Recorded with your name in the audit log.'
      )
    ).toBeInTheDocument();
  });
});
