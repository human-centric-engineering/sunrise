// @vitest-environment happy-dom

/**
 * PostpaidUseSection (§144 t-1219, design A4).
 *
 * Pinned: what has been charged so far this period in the org's currency,
 * the dates it covers (the period's end is exclusive), the invoice line for
 * an org on a subscription and the plain "this calendar month" line for one
 * without, and the recent charges with the period's total so far. No balance
 * is shown and no pack or top-up control exists.
 *
 * @see components/admin/billing/prepaid/postpaid-section.tsx
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import { PostpaidUseSection } from '@/components/admin/billing/prepaid/postpaid-section';
import { makeCharges } from '@/tests/helpers/prepaid-billing';

describe('PostpaidUseSection', () => {
  it('shows the period’s charges so far in money, and the dates it covers', () => {
    render(<PostpaidUseSection charges={makeCharges()} />);

    expect(screen.getByTestId('postpaid-amount')).toHaveTextContent('£12.34');
    // The period ends on 1 Jan, exclusive: the last day covered is 31 Dec.
    expect(screen.getByText('From Dec 1, 2026 to Dec 31, 2026, before tax.')).toBeInTheDocument();
  });

  it('says when it is added to the invoice for an org on a subscription', () => {
    render(<PostpaidUseSection charges={makeCharges()} />);

    expect(screen.getByText('Added to your invoice on Jan 1, 2027.')).toBeInTheDocument();
    expect(screen.queryByText(/This calendar month so far/)).not.toBeInTheDocument();
  });

  it('says it is the calendar month, invoiced with the plan, with no subscription', () => {
    const charges = makeCharges();
    render(
      <PostpaidUseSection
        charges={{ ...charges, period: { ...charges.period, fromSubscription: false } }}
      />
    );

    expect(
      screen.getByText('This calendar month so far. It is invoiced with your plan.')
    ).toBeInTheDocument();
    expect(screen.queryByText(/Added to your invoice/)).not.toBeInTheDocument();
  });

  it('says there is no balance to keep topped up', () => {
    render(<PostpaidUseSection charges={makeCharges()} />);

    expect(screen.getByText(/so there is no balance to keep topped up/)).toBeInTheDocument();
  });

  it('lists each charge with the period so far after it, in money', () => {
    const charges = makeCharges();
    render(
      <PostpaidUseSection
        charges={{
          ...charges,
          charges: [
            ...charges.charges,
            {
              id: 'c2',
              label: 'Report run',
              chargeMicros: '0',
              periodSoFarMicros: '12000000',
              occurredAt: '2026-12-01T08:00:00.000Z',
            },
          ],
        }}
      />
    );

    const rows = screen.getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(
      within(rows[0])
        .getAllByRole('cell')
        .map((c) => c.textContent)
    ).toEqual(['Dec 2, 2026, 9:30 AM', 'AI use: Support bot chat', '£0.34', '£12.34']);
    expect(
      within(rows[1])
        .getAllByRole('cell')
        .map((c) => c.textContent)
    ).toEqual(['Dec 1, 2026, 8:00 AM', 'AI use: Report run', '£0.00', '£12.00']);
  });

  it('says so when nothing has been charged this period', () => {
    render(<PostpaidUseSection charges={makeCharges({ charges: [] })} />);

    expect(screen.getByText('No AI use has been charged this period.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('offers no packs and no top-up', () => {
    render(<PostpaidUseSection charges={makeCharges()} />);

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText(/Automatic top-up/)).not.toBeInTheDocument();
  });
});
