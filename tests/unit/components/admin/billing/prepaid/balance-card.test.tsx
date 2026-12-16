// @vitest-environment happy-dom

/**
 * PrepaidBalanceCard (§144 t-1219, design A1 and A3).
 *
 * Pinned: the balance in the app's unit, the worth line only when
 * the server sent `worth`, the next expiry summing the lots that lapse on the
 * same day, the paused notice over the low one, the low notice only while
 * automatic top-up is not on, and the buy link only for a viewer the server
 * says may buy. The card is given everything: it makes no request.
 *
 * @see components/admin/billing/prepaid/balance-card.tsx
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import {
  PrepaidBalanceCard,
  isLowBalance,
  measureOf,
} from '@/components/admin/billing/prepaid/balance-card';
import { apiClient } from '@/lib/api/client';
import {
  credits,
  makeBalance,
  makeLot,
  makeTopUp,
  makeTopUpOn,
} from '@/tests/helpers/prepaid-billing';

describe('PrepaidBalanceCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the balance in the app’s unit, and makes no request by itself', () => {
    render(<PrepaidBalanceCard balance={makeBalance()} topUp={makeTopUp()} />);

    expect(screen.getByTestId('prepaid-balance-amount')).toHaveTextContent('1,240 credits');
    expect(apiClient.get).not.toHaveBeenCalled();
    expect(apiClient.post).not.toHaveBeenCalled();
    expect(apiClient.put).not.toHaveBeenCalled();
    expect(apiClient.delete).not.toHaveBeenCalled();
  });

  it('says what the balance is worth when the server sent it, and not otherwise', () => {
    const { unmount } = render(<PrepaidBalanceCard balance={makeBalance()} topUp={null} />);
    expect(screen.getByTestId('prepaid-balance-worth')).toHaveTextContent('Worth about £99.20.');
    unmount();

    const balance = makeBalance();
    delete balance.worth;
    render(<PrepaidBalanceCard balance={balance} topUp={null} />);

    expect(screen.queryByTestId('prepaid-balance-worth')).not.toBeInTheDocument();
    expect(screen.queryByText(/Worth about/)).not.toBeInTheDocument();
  });

  it('leaves the worth line out when the server sent null', () => {
    render(<PrepaidBalanceCard balance={makeBalance({ worth: null })} topUp={null} />);

    expect(screen.queryByText(/Worth about/)).not.toBeInTheDocument();
  });

  describe('the next expiry', () => {
    it('sums the lots that lapse on the earliest day, whatever order they come in', () => {
      const balance = makeBalance({
        lots: [
          makeLot({
            id: 'later',
            remainingMicros: credits(7),
            expiresAt: '2026-12-20T10:00:00.000Z',
          }),
          makeLot({ id: 'never', remainingMicros: credits(11), expiresAt: null }),
          makeLot({ id: 'a', remainingMicros: credits(2), expiresAt: '2026-12-05T10:00:00.000Z' }),
          makeLot({ id: 'b', remainingMicros: credits(3), expiresAt: '2026-12-05T18:00:00.000Z' }),
        ],
      });

      render(<PrepaidBalanceCard balance={balance} topUp={null} />);

      expect(screen.getByText(/of this expire on/)).toHaveTextContent(
        '5 credits of this expire on Dec 5, 2026. The ones that expire soonest are used first.'
      );
    });

    it('says nothing when no lot expires', () => {
      render(<PrepaidBalanceCard balance={makeBalance({ lots: [makeLot()] })} topUp={null} />);

      expect(screen.queryByText(/of this expire on/)).not.toBeInTheDocument();
    });
  });

  describe('notices', () => {
    it('says AI work is paused, as an alert, below the reserve', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({
            belowReserve: true,
            balanceMicros: credits(2),
            // Also below the low level: paused must win, not both.
            lowBalanceMicros: credits(10),
          })}
          topUp={null}
        />
      );

      expect(screen.getByRole('alert')).toHaveTextContent('AI work is paused: 2 credits left');
      expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
    });

    it('says the balance is low, as a status, below the low level with top-up off', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({ balanceMicros: credits(8) })}
          topUp={makeTopUp()}
        />
      );

      const notice = screen.getByRole('status');
      expect(notice).toHaveTextContent('Your balance is low: 8 credits');
      expect(notice).toHaveTextContent('falls below 5 credits');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('does not say low while automatic top-up is on', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({ balanceMicros: credits(8) })}
          topUp={makeTopUpOn()}
        />
      );

      expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
    });

    it('shows no top-up summary when told not to, yet still counts top-up as on for the low notice', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({ balanceMicros: credits(1) })}
          topUp={makeTopUpOn()}
          showTopUpSummary={false}
          topUpHref="#top-up"
        />
      );

      expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Automatic top-up is/)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'See the settings' })).not.toBeInTheDocument();
    });

    it('never says low when the app set no low level', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({ balanceMicros: credits(1), lowBalanceMicros: null })}
          topUp={makeTopUp()}
        />
      );

      expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
    });

    it('does not say low at exactly the low level', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({ balanceMicros: credits(10) })}
          topUp={makeTopUp()}
        />
      );

      expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
    });
  });

  describe('the buy link', () => {
    const low = () => makeBalance({ balanceMicros: credits(8) });

    it('shows beside a low balance for a viewer who may buy', () => {
      render(<PrepaidBalanceCard balance={low()} topUp={null} buyHref="#buy" />);

      expect(screen.getByRole('link', { name: 'Add to your balance' })).toHaveAttribute(
        'href',
        '#buy'
      );
    });

    it('shows beside the paused notice for a viewer who may buy', () => {
      render(
        <PrepaidBalanceCard
          balance={makeBalance({ belowReserve: true, balanceMicros: credits(1) })}
          topUp={null}
          buyHref="#buy"
        />
      );

      expect(screen.getByRole('link', { name: 'Add to your balance' })).toBeInTheDocument();
    });

    it('is absent when the server says the viewer may not change billing', () => {
      render(
        <PrepaidBalanceCard balance={{ ...low(), mayChange: false }} topUp={null} buyHref="#buy" />
      );

      expect(screen.getByText(/Your balance is low/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Add to your balance' })).not.toBeInTheDocument();
    });

    it('is absent when the page gives no place to buy', () => {
      render(<PrepaidBalanceCard balance={low()} topUp={null} />);

      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });
  });

  describe('the top-up summary', () => {
    it('says it is off, and links to the settings', () => {
      render(
        <PrepaidBalanceCard balance={makeBalance()} topUp={makeTopUp()} topUpHref="#top-up" />
      );

      expect(screen.getByText('Automatic top-up is off')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'See the settings' })).toHaveAttribute(
        'href',
        '#top-up'
      );
    });

    it('says it is on, with the threshold and the pack it buys', () => {
      render(<PrepaidBalanceCard balance={makeBalance()} topUp={makeTopUpOn()} />);

      expect(screen.getByText('Automatic top-up is on')).toBeInTheDocument();
      expect(
        screen.getByText(
          'When the balance falls below 20 credits, the Starter pack is bought for you.'
        )
      ).toBeInTheDocument();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it.each(['paused', 'card_needed', 'at_maximum', 'needs_customer'] as const)(
      'does not say it is on when it cannot top up (%s)',
      (state) => {
        render(<PrepaidBalanceCard balance={makeBalance()} topUp={makeTopUpOn({ state })} />);

        expect(
          screen.getByText('Automatic top-up is on, but cannot top up right now')
        ).toBeInTheDocument();
        expect(screen.queryByText('Automatic top-up is on')).not.toBeInTheDocument();
      }
    );

    it('does not say it is on when the billing currency changed and the job has not paused yet (t-1246)', () => {
      const notYet = {
        pausedAt: null,
        currency: 'gbp',
        agreedMinor: '1000',
        currentMinor: null,
        cause: 'currency' as const,
        packLabel: 'Starter',
      };
      render(
        <PrepaidBalanceCard
          balance={makeBalance()}
          topUp={makeTopUpOn({ state: 'price_rose', priceRise: notYet, currency: 'usd' })}
        />
      );

      expect(
        screen.getByText('Automatic top-up is on, but cannot top up right now')
      ).toBeInTheDocument();
      expect(screen.queryByText('Automatic top-up is on')).not.toBeInTheDocument();
    });

    it('says it is on while a top-up is on its way', () => {
      render(
        <PrepaidBalanceCard balance={makeBalance()} topUp={makeTopUpOn({ state: 'in_flight' })} />
      );

      expect(screen.getByText('Automatic top-up is on')).toBeInTheDocument();
    });

    it('is left out with no top-up view', () => {
      render(<PrepaidBalanceCard balance={makeBalance()} topUp={null} />);

      expect(screen.queryByText(/Automatic top-up is/)).not.toBeInTheDocument();
    });
  });
});

describe('measureOf and isLowBalance', () => {
  it('reads the measure from the balance’s unit and currency', () => {
    expect(measureOf(makeBalance())).toEqual({
      unit: { key: 'credit', singular: 'credit', plural: 'credits' },
      currency: 'gbp',
    });
  });

  it('counts a missing top-up view as top-up not being on', () => {
    expect(isLowBalance(makeBalance({ balanceMicros: credits(1) }), null)).toBe(true);
    expect(isLowBalance(makeBalance({ balanceMicros: credits(1) }), makeTopUpOn())).toBe(false);
  });
});

describe('PrepaidBalanceCard: a viewer the server says may not buy (t-1228)', () => {
  // The card reads only the server's `mayChange`, which is
  // `assertMayChangeBilling()`'s answer under Sunrise's rule and under an
  // app's own: the same props, whichever rule gave them.
  it('tells them top-up is off without telling them to turn it on', () => {
    render(
      <PrepaidBalanceCard
        balance={makeBalance({ mayChange: false, balanceMicros: credits(8) })}
        topUp={makeTopUp({ mayChange: false })}
        topUpHref="#top-up"
        buyHref="#buy"
      />
    );

    expect(screen.getByText('Automatic top-up is off')).toBeInTheDocument();
    expect(
      screen.getByText('When it is on, a pack is bought whenever the balance runs low.')
    ).toBeInTheDocument();
    const text = screen.getByTestId('prepaid-balance').textContent ?? '';
    expect(text).not.toMatch(/turn it on|owner|add to your balance/i);
  });

  it('tells a viewer who may buy to turn it on, as before', () => {
    render(<PrepaidBalanceCard balance={makeBalance()} topUp={makeTopUp()} />);

    expect(
      screen.getByText('Turn it on to buy a pack for you whenever the balance runs low.')
    ).toBeInTheDocument();
  });
});

describe('PrepaidBalanceCard: top-up off and not offered (t-1228 review)', () => {
  it('does not tell even a buyer to turn on top-up that cannot be offered', () => {
    render(
      <PrepaidBalanceCard
        balance={makeBalance()}
        topUp={makeTopUp({ available: false })}
        topUpHref="#top-up"
      />
    );

    expect(screen.queryByText(/Turn it on/)).not.toBeInTheDocument();
    expect(
      screen.getByText('When it is on, a pack is bought whenever the balance runs low.')
    ).toBeInTheDocument();
  });
});
