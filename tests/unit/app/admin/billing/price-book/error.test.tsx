// @vitest-environment happy-dom

/**
 * The price list page's error boundary and loading outline (§144 t-1223).
 * The boundary delegates to the shared RouteErrorBoundary, so what is pinned
 * here is what it hands over: the admin tag, the page's own words, and a way
 * back to the list.
 *
 * @see app/admin/billing/price-book/error.tsx
 * @see app/admin/billing/price-book/loading.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const boundary = vi.hoisted(() => vi.fn());
vi.mock('@/components/errors/route-error-boundary', () => ({
  RouteErrorBoundary: (props: {
    title: string;
    description: string;
    fallback: { label: string; href: string };
  }) => {
    boundary(props);
    return (
      <div data-testid="boundary">
        <h2>{props.title}</h2>
        <p>{props.description}</p>
        <a href={props.fallback.href}>{props.fallback.label}</a>
      </div>
    );
  },
}));

import PriceBookError from '@/app/admin/billing/price-book/error';
import PriceBookLoading from '@/app/admin/billing/price-book/loading';

describe('PriceBookError', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hands the shared boundary the error, the retry, its own name and the admin tag', () => {
    const error = Object.assign(new Error('boom'), { digest: 'abc' });
    const retry = vi.fn();

    render(<PriceBookError error={error} retry={retry} />);

    expect(boundary).toHaveBeenCalledWith(
      expect.objectContaining({
        error,
        retry,
        boundaryName: 'PriceBookError',
        tag: 'admin',
      })
    );
  });

  it('says the price list could not be shown, with a way back to the list of versions', () => {
    render(<PriceBookError error={new Error('boom')} retry={vi.fn()} />);

    expect(screen.getByText('The price list could not be shown')).toBeInTheDocument();
    expect(
      screen.getByText(/Something went wrong while showing the price list/)
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the price list' })).toHaveAttribute(
      'href',
      '/admin/billing/price-book'
    );
  });
});

describe('PriceBookLoading', () => {
  it('is a busy outline: a heading, a card and a four-row table, with no text to read', () => {
    const { container } = render(<PriceBookLoading />);

    expect(container.firstElementChild).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThanOrEqual(7);
    expect(container.textContent).toBe('');
  });
});
