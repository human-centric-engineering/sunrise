// @vitest-environment happy-dom

/**
 * OrgAiBalance (§144 t-1219, design B2) — an org's AI balance for platform
 * staff: the balance and what it is worth, one line on automatic top-up, the
 * staff acts (only when the server says staff may use them), where the
 * balance came from, and every movement with its cost and markup.
 *
 * @see components/admin/orgs/org-ai-balance.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OrgAiBalance, type OrgAiBalanceLinks } from '@/components/admin/orgs/org-ai-balance';
import type {
  PeriodChargesJson,
  StaffBalanceJson,
  TopUpJson,
} from '@/components/admin/billing/prepaid/types';
import { testFormatter } from '@/tests/helpers/i18n';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
  APIClientError: class APIClientError extends Error {},
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const ORG = 'cmorg000000000000000acme1';

type Lot = StaffBalanceJson['lots'][number];
type Entry = StaffBalanceJson['entries'][number];

/** A date as the page words it, from the same formats the page reads. */
const short = (iso: string) => testFormatter().dateTime(new Date(iso), 'short');
const dateTime = (iso: string) => testFormatter().dateTime(new Date(iso), 'dateTime');

function balance(overrides: Partial<StaffBalanceJson> = {}): StaffBalanceJson {
  return {
    orgId: ORG,
    mayChange: true,
    way: 'prepaid_unit',
    unit: { key: 'credit', singular: 'credit', plural: 'credits' },
    account: {
      currency: 'gbp',
      balanceMicros: '1240500000',
      chargedThrough: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-06-01T00:00:00.000Z',
    },
    spendableMicros: '1240500000',
    currency: 'gbp',
    reserveMicros: '5000000',
    orgSeesGrantReason: true,
    worth: { currency: 'gbp', unitValueMicros: '10000', amountMinor: '1240' },
    lots: [],
    waitingCharges: [],
    waitingChargesTotal: 0,
    waitingNotRetried: null,
    entries: [],
    nextCursor: null,
    ...overrides,
  };
}

function lot(overrides: Partial<Lot> = {}): Lot {
  return {
    id: 'lot-1',
    kind: 'GRANT',
    amountMicros: '100000000',
    remainingMicros: '40000000',
    moneyValueMinor: '0',
    currency: null,
    expiresAt: null,
    priceBookVersionId: null,
    planKey: null,
    periodStart: null,
    reference: null,
    reason: null,
    createdAt: '2026-11-10T12:00:00.000Z',
    payment: null,
    ...overrides,
  };
}

function payment(
  overrides: Partial<NonNullable<Lot['payment']>> = {}
): NonNullable<Lot['payment']> {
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
    refundFailedMicros: null,
    refundFailedMinor: null,
    refundFailedAt: null,
    updatedAt: '2026-11-12T12:00:00.000Z',
    ...overrides,
  };
}

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: 'e1',
    kind: 'USAGE',
    amountMicros: '-1500000',
    balanceAfterMicros: '98500000',
    movementId: 'm1',
    part: 0,
    lotId: 'lot-1',
    settledMicros: null,
    costLogId: null,
    activityKey: null,
    operation: null,
    idempotencyKey: null,
    reason: null,
    reversesEntryId: null,
    priceBookVersionId: null,
    ruleKey: null,
    tierKey: null,
    markupBps: null,
    usedFallback: false,
    lateVersion: false,
    ownKey: false,
    notCharged: null,
    occurredAt: '2026-12-02T10:15:00.000Z',
    createdAt: '2026-12-02T10:15:00.000Z',
    costUsd: null,
    ...overrides,
  };
}

function topUp(overrides: Partial<TopUpJson> = {}): TopUpJson {
  return {
    available: true,
    unavailable: null,
    state: 'on',
    settings: {
      enabled: true,
      thresholdMicros: '20000000',
      packKey: 'medium',
      monthlyMaximumMinor: '5000',
      maximumIncludesTax: false,
      pausedAt: null,
      dueAt: null,
    },
    inFlight: null,
    month: {
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      chargedMinor: '0',
      maximumMinor: '5000',
    },
    consent: {
      id: 'c1',
      agreedAt: '2026-12-01T09:00:00.000Z',
      userId: 'u1',
      text: 'terms',
      locale: 'en',
    },
    priceRise: null,
    packs: [
      {
        key: 'medium',
        label: 'Medium pack',
        currency: 'gbp',
        priceMinor: '4000',
        taxInclusive: false,
        micros: '100000000',
      },
    ],
    currency: 'gbp',
    terms: null,
    termsUnavailable: null,
    agreedBy: 'Ana Owner',
    mayChange: true,
    ...overrides,
  };
}

function charges(overrides: Partial<PeriodChargesJson> = {}): PeriodChargesJson {
  return {
    way: 'postpaid',
    currency: 'gbp',
    period: {
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      fromSubscription: true,
    },
    chargedMicros: '12340000',
    chargedMinor: '1234',
    charges: [],
    more: false,
    ...overrides,
  };
}

const LINKS: OrgAiBalanceLinks = {
  groups: {
    all: '/admin/orgs/x#ai-balance',
    ai_use: '/admin/orgs/x?ledger=ai_use#ai-balance',
    purchases: '/admin/orgs/x?ledger=purchases#ai-balance',
    grants_adjustments: '/admin/orgs/x?ledger=grants_adjustments#ai-balance',
    expiry: '/admin/orgs/x?ledger=expiry#ai-balance',
    refunds_disputes: '/admin/orgs/x?ledger=refunds_disputes#ai-balance',
  },
  older: null,
  newest: null,
  csv: '/api/v1/admin/billing/ledger/export?orgId=x',
};

function renderBalance(
  props: {
    balance?: StaffBalanceJson;
    topUp?: TopUpJson | null;
    charges?: PeriodChargesJson | null;
    group?: Parameters<typeof OrgAiBalance>[0]['group'];
    links?: OrgAiBalanceLinks;
  } = {}
) {
  return render(
    <OrgAiBalance
      orgId={ORG}
      balance={props.balance ?? balance()}
      topUp={props.topUp === undefined ? topUp() : props.topUp}
      charges={props.charges === undefined ? null : props.charges}
      group={props.group ?? null}
      links={props.links ?? LINKS}
    />
  );
}

/** The rows of the table under a heading, as their cell texts. */
function rowsUnder(heading: string): string[][] {
  const section = screen.getByRole('heading', { name: heading }).closest('section');
  if (!section) throw new Error(`no section for ${heading}`);
  return within(section)
    .getAllByRole('row')
    .slice(1)
    .map((r) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent ?? '')
    );
}

describe('OrgAiBalance: the balance card', () => {
  it('shows the balance in the unit, what it is worth, the currency and the reserve', () => {
    renderBalance();

    expect(screen.getByTestId('staff-balance-amount')).toHaveTextContent('1,240.5 credits');
    expect(screen.getByText('Worth about £12.40 to the org.')).toBeInTheDocument();
    expect(screen.getByText(/Billed in GBP/)).toBeInTheDocument();
    expect(screen.getByText(/New work is refused below 5 credits/)).toBeInTheDocument();
  });

  it('leaves out the worth when there is none', () => {
    renderBalance({ balance: balance({ worth: null }) });

    expect(screen.queryByText(/Worth about/)).not.toBeInTheDocument();
  });

  it('shows zero for an org with no account yet', () => {
    renderBalance({
      balance: balance({ account: null, spendableMicros: '0', currency: null, worth: null }),
    });

    expect(screen.getByTestId('staff-balance-amount')).toHaveTextContent('0 credits');
    expect(screen.getByText(/Billed in/)).toBeInTheDocument();
  });

  it('shows a balance held in money as money, with no unit', () => {
    renderBalance({
      balance: balance({
        way: 'prepaid_money',
        unit: null,
        worth: null,
        account: {
          currency: 'gbp',
          balanceMicros: '99200000',
          chargedThrough: '2026-12-01T00:00:00.000Z',
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        spendableMicros: '99200000',
        reserveMicros: '1000000',
      }),
    });

    expect(screen.getByTestId('staff-balance-amount')).toHaveTextContent('£99.20');
    expect(screen.getByText(/New work is refused below £1\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/credits/)).not.toBeInTheDocument();
  });

  it('shows the three staff acts when the server says staff may use them', () => {
    renderBalance();

    expect(screen.getByRole('button', { name: 'Grant credits' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Adjust' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Record an offline purchase' })).toBeVisible();
    expect(
      screen.queryByText(/can only be made from the install organisation/)
    ).not.toBeInTheDocument();
  });

  it('shows no act, and says where to make them, when the server says staff may not', () => {
    renderBalance({ balance: balance({ mayChange: false }) });

    expect(screen.queryByRole('button', { name: 'Grant credits' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Adjust' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Record an offline purchase' })
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Grants, adjustments and offline purchases can only be made from the install organisation.'
      )
    ).toBeInTheDocument();
    // The numbers are still there to read.
    expect(screen.getByTestId('staff-balance-amount')).toHaveTextContent('1,240.5 credits');
  });

  it('cannot record an offline purchase before the org has a billing currency', () => {
    renderBalance({ balance: balance({ currency: null }) });

    expect(screen.getByRole('button', { name: 'Grant credits' })).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Record an offline purchase' })
    ).not.toBeInTheDocument();
  });

  it('passes the display setting for the reason to the grant form', async () => {
    const user = userEvent.setup();
    renderBalance({ balance: balance({ orgSeesGrantReason: false }) });

    await user.click(screen.getByRole('button', { name: 'Grant credits' }));

    expect(
      within(screen.getByRole('dialog')).getByText(
        'The org does not see this reason: the app hides it.'
      )
    ).toBeInTheDocument();
  });
});

describe('OrgAiBalance: the automatic top-up line', () => {
  const line = () => screen.getByTestId('staff-top-up-line');

  it('says why it is paused when the pack’s price rose above the price agreed (t-1229)', () => {
    renderBalance({ topUp: topUp({ state: 'price_rose' }) });

    expect(line()).toHaveTextContent(
      'Automatic top-up is on (paused because the pack’s price rose above the price agreed): below 20 credits it buys Medium pack, at most £50.00 a month.'
    );
  });

  it('says it is on, with its terms and who agreed to them', () => {
    renderBalance({ topUp: topUp() });

    expect(line()).toHaveTextContent(
      'Automatic top-up is on (working): below 20 credits it buys Medium pack, at most £50.00 a month.'
    );
    expect(line()).toHaveTextContent(`Ana Owner agreed on ${short('2026-12-01T09:00:00.000Z')}.`);
  });

  it('names a consent whose agreeing account is gone', () => {
    renderBalance({ topUp: topUp({ agreedBy: null }) });

    expect(line()).toHaveTextContent('Someone whose account is gone agreed on');
  });

  it('says the state when top-up is on but not working', () => {
    renderBalance({ topUp: topUp({ state: 'paused' }) });

    expect(line()).toHaveTextContent('Automatic top-up is on (paused)');
  });

  it('shows the pack key when the pack is no longer on sale, and a dash for unset terms', () => {
    renderBalance({
      topUp: topUp({
        packs: [],
        settings: { ...topUp().settings, thresholdMicros: null, monthlyMaximumMinor: null },
      }),
    });

    expect(line()).toHaveTextContent('below — it buys medium, at most — a month.');
  });

  it('says it is off, with no agreement shown', () => {
    renderBalance({ topUp: topUp({ state: 'off', consent: null }) });

    expect(line()).toHaveTextContent('Automatic top-up is off.');
    expect(line()).not.toHaveTextContent('agreed');
  });

  it('says so when it could not be loaded', () => {
    renderBalance({ topUp: null });

    expect(line()).toHaveTextContent('Automatic top-up could not be loaded.');
  });
});

describe('OrgAiBalance: where the balance came from', () => {
  it('says nothing has been added when there are no lots', () => {
    renderBalance();

    expect(screen.getByText('Nothing has been added yet.')).toBeInTheDocument();
  });

  it('shows each lot with its kind, amount, what is left, what was paid and when it expires', () => {
    renderBalance({
      balance: balance({
        lots: [
          lot({
            id: 'p',
            kind: 'PURCHASE',
            amountMicros: '100000000',
            remainingMicros: '100000000',
            currency: 'gbp',
            moneyValueMinor: '4000',
            payment: payment({ topUp: true }),
            expiresAt: '2027-12-09T12:00:00.000Z',
          }),
          lot({ id: 'a', kind: 'ALLOWANCE', planKey: 'pro', amountMicros: '50000000' }),
          lot({ id: 'g', kind: 'GRANT', reason: 'Goodwill' }),
          lot({
            id: 'o',
            kind: 'OFFLINE_PURCHASE',
            reference: 'INV-77',
            currency: 'gbp',
            moneyValueMinor: '4000',
          }),
          lot({ id: 'j', kind: 'ADJUSTMENT', reason: 'Fix' }),
        ],
      }),
    });

    const rows = rowsUnder('Where the balance came from');
    const created = short('2026-11-10T12:00:00.000Z');
    expect(rows).toEqual([
      [
        created,
        'Pack medium (automatic top-up)',
        '100 credits',
        '100 credits',
        '£40.00 + £8.00 tax',
        short('2027-12-09T12:00:00.000Z'),
      ],
      [created, 'Plan pro', '50 credits', '40 credits', 'None', 'Never'],
      [created, 'Grant: Goodwill', '100 credits', '40 credits', 'None', 'Never'],
      [
        created,
        'Offline purchase, reference INV-77',
        '100 credits',
        '40 credits',
        '£40.00',
        'Never',
      ],
      [created, 'Adjustment: Fix', '100 credits', '40 credits', 'None', 'Never'],
    ]);
  });

  it('shows a dash for a lot kind that lacks its detail', () => {
    renderBalance({
      balance: balance({
        lots: [
          lot({ id: 'g', kind: 'GRANT', reason: null }),
          lot({ id: 'a', kind: 'ALLOWANCE', planKey: null }),
          lot({ id: 'o', kind: 'OFFLINE_PURCHASE', reference: null }),
        ],
      }),
    });

    const kinds = rowsUnder('Where the balance came from').map((r) => r[1]);
    expect(kinds).toEqual(['Grant: —', 'Plan —', 'Offline purchase, reference —']);
  });

  it('shows no money for an offline purchase with no currency', () => {
    renderBalance({
      balance: balance({
        lots: [lot({ kind: 'OFFLINE_PURCHASE', reference: 'R', currency: null })],
      }),
    });

    expect(rowsUnder('Where the balance came from')[0][4]).toBe('None');
  });

  it('tags a refunded purchase, from its status or from money refunded', () => {
    renderBalance({
      balance: balance({
        lots: [
          lot({
            id: 'r1',
            kind: 'PURCHASE',
            currency: 'gbp',
            payment: payment({ status: 'REFUNDED', updatedAt: '2026-11-20T12:00:00.000Z' }),
          }),
          lot({
            id: 'r2',
            kind: 'PURCHASE',
            currency: 'gbp',
            payment: payment({ refundedMinor: '500', updatedAt: '2026-11-21T12:00:00.000Z' }),
          }),
          lot({ id: 'ok', kind: 'PURCHASE', currency: 'gbp', payment: payment() }),
        ],
      }),
    });

    const kinds = rowsUnder('Where the balance came from').map((r) => r[1]);
    expect(kinds[0]).toContain(`Refunded, taken back ${short('2026-11-20T12:00:00.000Z')}`);
    expect(kinds[1]).toContain(`Refunded, taken back ${short('2026-11-21T12:00:00.000Z')}`);
    expect(kinds[2]).not.toContain('Refunded');
    expect(kinds[2]).not.toContain('Dispute');
  });

  it('tags an open, won and lost dispute, each with its date', () => {
    renderBalance({
      balance: balance({
        lots: [
          lot({
            id: 'd1',
            kind: 'PURCHASE',
            currency: 'gbp',
            payment: payment({ dispute: 'OPEN', updatedAt: '2026-11-22T12:00:00.000Z' }),
          }),
          lot({
            id: 'd2',
            kind: 'PURCHASE',
            currency: 'gbp',
            payment: payment({
              dispute: 'WON',
              disputeAppliedAt: '2026-11-23T12:00:00.000Z',
            }),
          }),
          lot({
            id: 'd3',
            kind: 'PURCHASE',
            currency: 'gbp',
            payment: payment({
              dispute: 'LOST',
              disputeAppliedAt: '2026-11-24T12:00:00.000Z',
            }),
          }),
        ],
      }),
    });

    const kinds = rowsUnder('Where the balance came from').map((r) => r[1]);
    expect(kinds[0]).toContain(`Disputed ${short('2026-11-22T12:00:00.000Z')}`);
    expect(kinds[1]).toContain(`Dispute won ${short('2026-11-23T12:00:00.000Z')}`);
    expect(kinds[2]).toContain(`Dispute lost, taken back ${short('2026-11-24T12:00:00.000Z')}`);
  });
});

describe('OrgAiBalance: a pack refund that failed at the provider (t-1232)', () => {
  it('shows a line in the balance section for a marked payment, and none otherwise', () => {
    const marked = payment({
      refundFailedMicros: '40000000',
      refundFailedMinor: '4000',
      refundFailedAt: '2026-12-10T09:30:00.000Z',
    });
    const { unmount } = renderBalance({
      balance: balance({ lots: [lot({ kind: 'PURCHASE', payment: marked })] }),
    });

    expect(screen.getByTestId('org-refund-failures')).toHaveTextContent(
      'Refunds that failed at the payment provider'
    );
    expect(screen.getByRole('button', { name: 'Give the credits back' })).toBeInTheDocument();
    unmount();

    renderBalance({ balance: balance({ lots: [lot({ kind: 'PURCHASE', payment: payment() })] }) });
    expect(screen.queryByTestId('org-refund-failures')).not.toBeInTheDocument();
  });
});

describe('OrgAiBalance: every movement', () => {
  it('says there are none when the list is empty', () => {
    renderBalance();

    expect(screen.getByText('No movements of this kind.')).toBeInTheDocument();
  });

  it('shows what each AI use cost the platform and the markup, which only staff see', () => {
    renderBalance({
      balance: balance({
        entries: [
          entry({
            id: 'u1',
            activityKey: 'chat',
            costUsd: '0.012345',
            markupBps: 2000,
            amountMicros: '-1500000',
            balanceAfterMicros: '98500000',
          }),
        ],
      }),
    });

    expect(
      screen.getByText('Cost and markup are for staff only. The org never sees them.')
    ).toBeInTheDocument();
    expect(rowsUnder('Every movement')).toEqual([
      [
        dateTime('2026-12-02T10:15:00.000Z'),
        'AI use',
        'chat',
        '$0.012345',
        '20%',
        '−1.5 credits',
        '98.5 credits',
      ],
    ]);
  });

  it('words the markup on the org’s own key as a fee', () => {
    renderBalance({
      balance: balance({
        entries: [entry({ markupBps: 525, ownKey: true, costUsd: '0.5' })],
      }),
    });

    const [row] = rowsUnder('Every movement');
    expect(row[4]).toBe('5.25% fee');
  });

  it('shows dashes for a movement with no cost, markup or detail', () => {
    renderBalance({
      balance: balance({ entries: [entry({ kind: 'EXPIRY', costUsd: null, markupBps: null })] }),
    });

    const [row] = rowsUnder('Every movement');
    expect(row.slice(1, 5)).toEqual(['Expiry', '—', '—', '—']);
  });

  it('joins the activity, the reason and why it was not charged', () => {
    renderBalance({
      balance: balance({
        entries: [
          entry({ id: 'a', operation: 'embed', reason: 'Retry', notCharged: 'own key' }),
          entry({ id: 'b', activityKey: 'chat', operation: 'ignored' }),
        ],
      }),
    });

    const details = rowsUnder('Every movement').map((r) => r[2]);
    expect(details).toEqual(['embed · Retry · own key', 'chat']);
  });

  it('shows an addition with a plus sign and green, a use in neither', () => {
    renderBalance({
      balance: balance({
        entries: [
          entry({
            id: 'add',
            kind: 'GRANT',
            amountMicros: '500000000',
            balanceAfterMicros: '500000000',
          }),
          entry({ id: 'use', amountMicros: '-250000' }),
        ],
      }),
    });

    const section = screen.getByRole('heading', { name: 'Every movement' }).closest('section')!;
    const rows = within(section).getAllByRole('row').slice(1);
    const addition = within(rows[0]).getByText('+500 credits');
    const use = within(rows[1]).getByText('−0.25 credits');
    expect(addition).toHaveClass('text-green-700');
    expect(use).not.toHaveClass('text-green-700');
  });

  it('names every kind of movement', () => {
    const kinds: Entry['kind'][] = [
      'PURCHASE',
      'OFFLINE_PURCHASE',
      'ALLOWANCE',
      'GRANT',
      'USAGE',
      'ACTIVITY',
      'ADJUSTMENT',
      'ACTIVITY_REVERSED',
      'EXPIRY',
      'REFUND',
      'DISPUTE',
      'SHORTFALL_SETTLED',
    ];
    renderBalance({
      balance: balance({ entries: kinds.map((kind, i) => entry({ id: `k${i}`, kind })) }),
    });

    expect(rowsUnder('Every movement').map((r) => r[1])).toEqual([
      'Purchase',
      'Offline purchase',
      'Plan allowance',
      'Grant',
      'AI use',
      'App activity',
      'Adjustment',
      'Activity reversed',
      'Expiry',
      'Refund',
      'Dispute',
      'Shortfall settled',
    ]);
  });

  describe('filter, download and paging links', () => {
    const nav = () => screen.getByRole('navigation', { name: 'Filter by kind' });

    it('links each filter to the page for that kind, marking All as current by default', () => {
      renderBalance();

      const links = within(nav()).getAllByRole('link');
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
        ['All', LINKS.groups.all],
        ['AI use', LINKS.groups.ai_use],
        ['Purchases', LINKS.groups.purchases],
        ['Grants and adjustments', LINKS.groups.grants_adjustments],
        ['Expiry', LINKS.groups.expiry],
        ['Refunds and disputes', LINKS.groups.refunds_disputes],
      ]);
      expect(within(nav()).getByRole('link', { name: 'All' })).toHaveAttribute(
        'aria-current',
        'true'
      );
      expect(links.filter((a) => a.hasAttribute('aria-current'))).toHaveLength(1);
    });

    it('marks only the filtered kind as current', () => {
      renderBalance({ group: 'purchases' });

      const current = within(nav())
        .getAllByRole('link')
        .filter((a) => a.getAttribute('aria-current') === 'true');
      expect(current.map((a) => a.textContent)).toEqual(['Purchases']);
    });

    it('links the CSV download', () => {
      renderBalance();

      expect(screen.getByRole('link', { name: 'Download as CSV' })).toHaveAttribute(
        'href',
        LINKS.csv
      );
    });

    it('links to older and newest movements only when there are some', () => {
      const { unmount } = renderBalance();
      expect(screen.queryByRole('link', { name: 'Older' })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Newest' })).not.toBeInTheDocument();
      unmount();

      renderBalance({ links: { ...LINKS, older: '/older', newest: '/newest' } });
      expect(screen.getByRole('link', { name: 'Older' })).toHaveAttribute('href', '/older');
      expect(screen.getByRole('link', { name: 'Newest' })).toHaveAttribute('href', '/newest');
    });
  });
});

describe('OrgAiBalance: postpaid', () => {
  const POSTPAID = () =>
    balance({
      way: 'postpaid',
      unit: null,
      account: null,
      worth: null,
      reserveMicros: '0',
      entries: [entry({ id: 'p1', amountMicros: '-1500000', balanceAfterMicros: '0' })],
    });

  it('reads "AI use this period" with the charges so far and the invoice date', () => {
    renderBalance({ balance: POSTPAID(), topUp: null, charges: charges() });

    const card = within(screen.getByTestId('staff-postpaid'));
    expect(card.getByText('AI use this period')).toBeInTheDocument();
    expect(card.getByText('£12.34')).toBeInTheDocument();
    expect(
      card.getByText(
        `Before tax. Added to the org's invoice on ${short('2027-01-01T00:00:00.000Z')}.`
      )
    ).toBeInTheDocument();
    expect(screen.queryByTestId('staff-balance-amount')).not.toBeInTheDocument();
  });

  it('says the month is calendar when the org has no subscription period', () => {
    renderBalance({
      balance: POSTPAID(),
      topUp: null,
      charges: charges({ period: { ...charges().period, fromSubscription: false } }),
    });

    expect(
      screen.getByText('Before tax, this calendar month. The org has no subscription period.')
    ).toBeInTheDocument();
  });

  it('says so when the period’s charges could not be loaded', () => {
    renderBalance({ balance: POSTPAID(), topUp: null, charges: null });

    expect(screen.getByRole('alert')).toHaveTextContent(
      "This period's AI use could not be loaded."
    );
  });

  it('has no acts, no top-up line, no lots and no balance-after column, even when staff may change things', () => {
    renderBalance({ balance: { ...POSTPAID(), mayChange: true }, topUp: null, charges: charges() });

    expect(screen.queryByRole('button', { name: 'Grant credits' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Adjust' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Record an offline purchase' })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/can only be made from the install organisation/)
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('staff-top-up-line')).not.toBeInTheDocument();
    expect(screen.queryByText('Where the balance came from')).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Balance after' })).not.toBeInTheDocument();
  });

  it('still lists every movement, with its cost and markup', () => {
    renderBalance({
      balance: {
        ...POSTPAID(),
        entries: [entry({ id: 'p1', costUsd: '0.01', markupBps: 1000, amountMicros: '-1500000' })],
      },
      topUp: null,
      charges: charges(),
    });

    const [row] = rowsUnder('Every movement');
    expect(row).toHaveLength(6);
    expect(row.slice(3, 5)).toEqual(['$0.01', '10%']);
  });
});

describe('OrgAiBalance: AI charges waiting (t-1233)', () => {
  const charge = {
    costLogId: 'cost-1',
    operation: 'chat',
    activityKey: null,
    occurredAt: '2026-12-09T09:30:00.000Z',
    firstFailedAt: '2026-12-09T09:31:00.000Z',
    lastFailedAt: '2026-12-10T09:31:00.000Z',
    lastError: 'P2034',
    costRowMissing: false,
  };

  it('lists them from the balance it was given, under a prepaid way', () => {
    renderBalance({ balance: balance({ waitingCharges: [charge], waitingChargesTotal: 1 }) });
    expect(screen.getByTestId('org-waiting-charges')).toHaveTextContent('1 AI charge waiting');
  });

  it('lists them under postpaid too', () => {
    renderBalance({
      balance: balance({ way: 'postpaid', waitingCharges: [charge], waitingChargesTotal: 1 }),
    });
    expect(screen.getByTestId('org-waiting-charges')).toBeInTheDocument();
  });

  it('shows nothing for them while none waits', () => {
    renderBalance();
    expect(screen.queryByTestId('org-waiting-charges')).not.toBeInTheDocument();
  });
});
