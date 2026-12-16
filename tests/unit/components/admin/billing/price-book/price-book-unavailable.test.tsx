// @vitest-environment happy-dom

/**
 * PriceBookUnavailable (§144 t-1223) — what the page says in place of a price
 * list: AI charging is off (409), not platform staff (403), or a failure.
 *
 * @see components/admin/billing/price-book/price-book-unavailable.tsx
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { PriceBookUnavailable } from '@/components/admin/billing/price-book/price-book-unavailable';

describe('PriceBookUnavailable', () => {
  it('says AI charging is off, and where the app turns it on, on a 409', () => {
    render(
      <PriceBookUnavailable failure={{ kind: 'failed', status: 409, code: 'ai_charging_off' }} />
    );

    // The header strip names the page (#1444); this notice draws no title.
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(
      screen.getByText('AI use is not charged on this install, so there is no price list to set.')
    ).toBeInTheDocument();
    expect(screen.getByText(/setAiCharging\(\)/)).toBeInTheDocument();
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
  });

  it('says only platform staff can see it on a 403', () => {
    render(<PriceBookUnavailable failure={{ kind: 'failed', status: 403, code: 'FORBIDDEN' }} />);

    expect(screen.getByText('Only platform staff can see the price list.')).toBeInTheDocument();
    expect(screen.queryByText(/AI use is not charged/)).not.toBeInTheDocument();
  });

  it('says it could not be loaded on any other status, as an error', () => {
    render(<PriceBookUnavailable failure={{ kind: 'failed', status: 500, code: null }} />);

    const message = screen.getByText('The price list could not be loaded. Try again in a moment.');
    expect(message).toHaveClass('text-destructive');
    expect(screen.queryByText(/AI use is not charged/)).not.toBeInTheDocument();
  });

  it('treats no response at all as a load failure, not as charging being off', () => {
    render(<PriceBookUnavailable failure={{ kind: 'failed', status: null, code: null }} />);

    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText(/AI use is not charged/)).not.toBeInTheDocument();
  });

  it('treats a not-found failure as a load failure (it is read as a 404)', () => {
    render(<PriceBookUnavailable failure={{ kind: 'not_found' }} />);

    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
  });
});
