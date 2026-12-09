// @vitest-environment happy-dom

/**
 * OrgAiBilling (§144 t-1219, design A): the four pieces arranged as Sunrise
 * draws them, and what each display setting the server applies changes.
 *
 * Pinned: the sections the server lists are the sections shown, in the page's
 * order; a viewer the server says may not buy sees no buy or top-up controls
 * whatever role they hold; a worth, a grant's reason or a low level the app
 * turned off is simply not there; postpaid shows the period in place of a
 * balance; nothing is requested by the arrangement itself.
 *
 * @see components/admin/billing/prepaid/org-ai-billing.tsx
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import {
  OrgAiBilling,
  type OrgAiBillingData,
} from '@/components/admin/billing/prepaid/org-ai-billing';
import type { OrgBalanceJson } from '@/components/admin/billing/prepaid/types';
import { apiClient } from '@/lib/api/client';
import {
  credits,
  makeBalance,
  makeCharges,
  makeEntry,
  makeTopUp,
  makeTopUpOn,
} from '@/tests/helpers/prepaid-billing';

function renderPrepaid(
  balance: OrgBalanceJson | null,
  topUp = makeTopUp(),
  extra: { planLabels?: Record<string, string> } = {}
) {
  const data: OrgAiBillingData = { way: 'prepaid', balance, topUp };
  return render(<OrgAiBilling orgId="org-1" orgName="Acme" data={data} {...extra} />);
}

const PIECES = ['prepaid-balance', 'prepaid-packs', 'prepaid-top-up', 'prepaid-activity'] as const;

describe('OrgAiBilling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows all four pieces, in order, when the server lists every section', () => {
    renderPrepaid(makeBalance());

    const shown = PIECES.map((id) => screen.getByTestId(id));
    for (let i = 1; i < shown.length; i++) {
      expect(
        shown[i - 1].compareDocumentPosition(shown[i]) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
    expect(apiClient.get).not.toHaveBeenCalled();
  });

  it('shows only the sections the server lists', () => {
    renderPrepaid(makeBalance({ sections: ['balance', 'activity'] }));

    expect(screen.getByTestId('prepaid-balance')).toBeInTheDocument();
    expect(screen.getByTestId('prepaid-activity')).toBeInTheDocument();
    expect(screen.queryByTestId('prepaid-packs')).not.toBeInTheDocument();
    expect(screen.queryByTestId('prepaid-top-up')).not.toBeInTheDocument();
  });

  it('leaves the top-up summary out of the balance when the top-up section is not shown', () => {
    renderPrepaid(makeBalance({ sections: ['balance'] }), makeTopUpOn());

    expect(screen.getByTestId('prepaid-balance')).toBeInTheDocument();
    expect(screen.queryByText(/Automatic top-up is/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'See the settings' })).not.toBeInTheDocument();
  });

  it('says no low-balance notice and shows no top-up summary when top-up is on but its section is not shown', () => {
    // Top-up on means the balance is topped up for them: "low" must stay quiet
    // even with the section hidden, which is why the loaded top-up is still
    // handed to the card.
    renderPrepaid(makeBalance({ sections: ['balance'], balanceMicros: credits(1) }), makeTopUpOn());

    expect(screen.getByTestId('prepaid-balance')).toBeInTheDocument();
    expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Automatic top-up is/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'See the settings' })).not.toBeInTheDocument();
  });

  it('says the balance is low, with no top-up summary, when top-up is off and its section is not shown', () => {
    renderPrepaid(makeBalance({ sections: ['balance'], balanceMicros: credits(1) }), makeTopUp());

    expect(screen.getByText('Your balance is low: 1 credit')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'See the settings' })).not.toBeInTheDocument();
  });

  it('links the balance to the top-up settings only while that section is shown', () => {
    renderPrepaid(makeBalance({ sections: ['balance', 'topUp'] }));

    expect(screen.getByRole('link', { name: 'See the settings' })).toHaveAttribute(
      'href',
      '#top-up'
    );
  });

  it('says the balance could not be loaded, and shows no piece, when there is none', () => {
    renderPrepaid(null);

    expect(screen.getByRole('alert')).toHaveTextContent('Your AI balance could not be loaded');
    for (const id of PIECES) expect(screen.queryByTestId(id)).not.toBeInTheDocument();
  });

  it('says top-up could not be loaded in its own section when only that read failed', () => {
    render(
      <OrgAiBilling
        orgId="org-1"
        orgName="Acme"
        data={{ way: 'prepaid', balance: makeBalance(), topUp: null }}
      />
    );

    expect(screen.getByTestId('prepaid-balance')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Automatic top-up could not be loaded');
  });

  it('gives the activity the plan and pack names, so a row reads in words', () => {
    renderPrepaid(
      makeBalance({
        entries: [
          makeEntry({
            id: 'a',
            kind: 'ALLOWANCE',
            amountMicros: credits(100),
            source: {
              lotKind: 'ALLOWANCE',
              planKey: 'team',
              periodStart: '2026-11-01T00:00:00.000Z',
              packKey: null,
              topUp: false,
              paidMinor: null,
              taxMinor: null,
              currency: null,
            },
          }),
          makeEntry({
            id: 'b',
            kind: 'PURCHASE',
            amountMicros: credits(100),
            source: {
              lotKind: 'PURCHASE',
              planKey: null,
              periodStart: null,
              packKey: 'starter',
              topUp: true,
              paidMinor: null,
              taxMinor: null,
              currency: null,
            },
          }),
        ],
      }),
      makeTopUp(),
      { planLabels: { team: 'Team' } }
    );

    expect(screen.getByText('Included with your Team plan for November 2026')).toBeInTheDocument();
    // The pack's name comes from the balance's own packs.
    expect(screen.getByText('Automatic top-up: Starter pack')).toBeInTheDocument();
  });

  it('passes the paging links through to the activity', () => {
    render(
      <OrgAiBilling
        orgId="org-1"
        orgName="Acme"
        data={{
          way: 'prepaid',
          balance: makeBalance({ entries: [makeEntry()] }),
          topUp: makeTopUp(),
        }}
        olderHref="/admin/billing?activity=c2#activity"
        newestHref="/admin/billing#activity"
      />
    );

    expect(screen.getByRole('link', { name: 'Show older activity' })).toHaveAttribute(
      'href',
      '/admin/billing?activity=c2#activity'
    );
    expect(screen.getByRole('link', { name: 'Back to the newest' })).toBeInTheDocument();
  });

  describe('no screen tests a role: controls follow the server’s answer', () => {
    it('shows buy and top-up controls when the server says the viewer may change billing', () => {
      renderPrepaid(makeBalance({ mayChange: true }), makeTopUp({ mayChange: true }));

      expect(screen.getByRole('button', { name: 'Buy Starter' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Turn on automatic top-up' })).toBeInTheDocument();
    });

    it('shows none of them, though every section still reads, when it says not', () => {
      renderPrepaid(
        makeBalance({ mayChange: false, balanceMicros: credits(3) }),
        makeTopUp({ mayChange: false })
      );

      expect(screen.queryByTestId('prepaid-packs')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(screen.getByTestId('prepaid-top-up')).toBeInTheDocument();
      expect(screen.getByTestId('prepaid-balance')).toBeInTheDocument();
      // The low notice reads, but offers no way to buy.
      expect(screen.getByText(/Your balance is low/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Add to your balance' })).not.toBeInTheDocument();
    });

    it('offers the low notice’s buy link only while the packs section is shown', () => {
      renderPrepaid(makeBalance({ sections: ['balance'], balanceMicros: credits(3) }), makeTopUp());

      expect(screen.getByText(/Your balance is low/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Add to your balance' })).not.toBeInTheDocument();
    });

    it('links the low notice to the packs while they are shown', () => {
      renderPrepaid(makeBalance({ balanceMicros: credits(3) }), makeTopUp());

      expect(screen.getByRole('link', { name: 'Add to your balance' })).toHaveAttribute(
        'href',
        '#buy'
      );
    });
  });

  describe('display settings change what the page shows', () => {
    it('shows no worth when the app turned it off, so the field is not in the answer', () => {
      const balance = makeBalance();
      delete balance.worth;

      renderPrepaid(balance);

      expect(screen.getByTestId('prepaid-balance-amount')).toHaveTextContent('1,240 credits');
      expect(screen.queryByText(/Worth about/)).not.toBeInTheDocument();
    });

    it('shows the worth when it is sent', () => {
      renderPrepaid(makeBalance());

      expect(screen.getByText('Worth about £99.20.')).toBeInTheDocument();
    });

    it('reads a grant as “Added by our team” alone when no reason was sent', () => {
      renderPrepaid(
        makeBalance({
          entries: [
            makeEntry({ kind: 'GRANT', amountMicros: credits(10), reason: null, label: 'Grant' }),
          ],
        })
      );

      expect(screen.getByText('Added by our team')).toBeInTheDocument();
      expect(screen.queryByText(/Added by our team:/)).not.toBeInTheDocument();
    });

    it('reads a grant with its reason when one was sent', () => {
      renderPrepaid(
        makeBalance({
          entries: [makeEntry({ kind: 'GRANT', amountMicros: credits(10), reason: 'Goodwill' })],
        })
      );

      expect(screen.getByText('Added by our team: Goodwill')).toBeInTheDocument();
    });

    it('never says the balance is low when the app set no low level', () => {
      renderPrepaid(makeBalance({ balanceMicros: credits(1), lowBalanceMicros: null }));

      expect(screen.queryByText(/Your balance is low/)).not.toBeInTheDocument();
    });

    it('says the balance is low under the app’s level', () => {
      renderPrepaid(makeBalance({ balanceMicros: credits(1) }));

      expect(screen.getByText('Your balance is low: 1 credit')).toBeInTheDocument();
    });

    it('leaves out each section the app did not list', () => {
      renderPrepaid(makeBalance({ sections: ['packs', 'topUp'] }));

      expect(screen.queryByTestId('prepaid-balance')).not.toBeInTheDocument();
      expect(screen.queryByTestId('prepaid-activity')).not.toBeInTheDocument();
      expect(screen.getByTestId('prepaid-packs')).toBeInTheDocument();
      expect(screen.getByTestId('prepaid-top-up')).toBeInTheDocument();
    });
  });

  describe('under postpaid', () => {
    it('shows the period’s charges in place of a balance, with no packs or top-up', () => {
      render(
        <OrgAiBilling
          orgId="org-1"
          orgName="Acme"
          data={{ way: 'postpaid', charges: makeCharges() }}
        />
      );

      expect(screen.getByTestId('postpaid-use')).toBeInTheDocument();
      for (const id of PIECES) expect(screen.queryByTestId(id)).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('says the period could not be loaded when there are no charges to show', () => {
      render(
        <OrgAiBilling orgId="org-1" orgName="Acme" data={{ way: 'postpaid', charges: null }} />
      );

      expect(screen.getByRole('alert')).toHaveTextContent(
        "This period's AI use could not be loaded"
      );
      expect(screen.queryByTestId('postpaid-use')).not.toBeInTheDocument();
    });
  });
});
