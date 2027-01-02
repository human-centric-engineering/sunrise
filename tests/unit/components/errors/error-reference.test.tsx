// @vitest-environment happy-dom

/**
 * What a person sees: the reference under a failed save, on a route's error
 * page and on the app's last-resort page.
 *
 * @see components/errors/error-reference.tsx
 * @see lib/hooks/use-error-reference.ts
 */

import { StrictMode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/errors/sentry', () => ({
  trackError: vi.fn(() => 'c'.repeat(32)),
  ErrorSeverity: { Fatal: 'fatal', Error: 'error' },
}));
vi.mock('@/lib/auth/client', () => ({ authClient: { getSession: vi.fn() } }));

import GlobalError from '@/app/global-error';
import { RouteErrorBoundary } from '@/components/errors/route-error-boundary';
import { SaveError } from '@/components/forms/form-error';
import { APIClientError } from '@/lib/api/client';
import { errorReferenceFromDigest } from '@/lib/errors/reference';
import { readSaveError } from '@/lib/errors/save-error';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      Response.json({ success: true, data: { reference: 'K7QM-3XTP' } }, { status: 201 })
    )
  );
  vi.stubGlobal('fetch', fetchMock);
  Element.prototype.scrollIntoView = vi.fn();
});

describe('<SaveError>', () => {
  it('shows the reference of a server failure', () => {
    const error = new APIClientError('Broken', 'INTERNAL_ERROR', 500, undefined, 'K7QM-3XTP');
    render(<SaveError failure={readSaveError(error, { fallback: 'Could not save.' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Reference: K7QM-3XTP');
  });

  it('shows none for a failure the person can fix', () => {
    const error = new APIClientError('Name is taken', 'CONFLICT', 409);
    render(<SaveError failure={readSaveError(error, { fallback: 'Could not save.' })} />);
    expect(screen.queryByText(/Reference/)).not.toBeInTheDocument();
  });
});

const pages = [
  [
    'RouteErrorBoundary',
    'route',
    (error: Error) => (
      <RouteErrorBoundary
        error={error}
        retry={vi.fn()}
        boundaryName="TestError"
        tag="test"
        title="Something went wrong"
        description="An error occurred."
        fallback={{ label: 'Home', href: '/' }}
      />
    ),
  ],
  ['global-error', 'global', (error: Error) => <GlobalError error={error} retry={vi.fn()} />],
] as const;

describe.each(pages)('%s', (_name, boundary, page) => {
  it('shows the logged reference of a page that failed on the server', () => {
    render(page(Object.assign(new Error('x'), { digest: '2338915123' })));
    expect(screen.getByText(errorReferenceFromDigest('2338915123'))).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a browser crash once and shows the reference that comes back', async () => {
    render(<StrictMode>{page(new TypeError('x'))}</StrictMode>);
    expect(await screen.findByText('K7QM-3XTP')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      boundary,
      name: 'TypeError',
      eventId: 'c'.repeat(32),
    });
  });

  it('shows the page without a reference when the report fails', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));
    render(page(new Error('x')));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText(/Reference/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('uses the reference already on an API error that reached the page', () => {
    render(page(new APIClientError('x', 'INTERNAL_ERROR', 500, undefined, 'W4HD-9RCG')));
    expect(screen.getByText('W4HD-9RCG')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
