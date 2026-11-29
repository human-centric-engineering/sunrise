// @vitest-environment happy-dom

/**
 * Admin — Subdomains page, platform staff's (§140 t-1137).
 *
 * A thin shell over the review queue and the blocked names. Each list that
 * cannot be loaded says so in its own place (#518); a queue longer than one
 * page says how many are left; at `single` it explains and fetches nothing.
 * Only `serverFetch` is faked.
 *
 * @see app/admin/subdomains/page.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

const multi = vi.hoisted(() => ({ on: true }));
vi.mock('@/lib/tenancy/context', () => ({ isMultiTenant: () => multi.on }));

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const tableProps = vi.fn();
const blockedProps = vi.fn();
vi.mock('@/components/admin/subdomains/staff-subdomains-table', () => ({
  StaffSubdomainsTable: (props: unknown) => {
    tableProps(props);
    return <div data-testid="queue" />;
  },
}));
vi.mock('@/components/admin/subdomains/blocked-names', () => ({
  BlockedNames: (props: unknown) => {
    blockedProps(props);
    return <div data-testid="blocked" />;
  },
}));

import SubdomainsPage from '@/app/admin/subdomains/page';
import { serverFetch } from '@/lib/api/server-fetch';
import { apiFailure, apiSuccess } from '@/tests/helpers/api';

const HELD = [{ id: 's-1', name: 'acme-bank' }];
const BLOCKED = [{ id: 'b-1', name: 'bigbank' }];

function answer(queue: Response, blocked: Response) {
  vi.mocked(serverFetch).mockImplementation(async (path: string) =>
    path.includes('/blocked') ? blocked : queue
  );
}

describe('SubdomainsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    multi.on = true;
  });

  it('shows the review queue across every org, and the blocked names', async () => {
    answer(
      apiSuccess(HELD, { page: 1, limit: 100, total: 1, totalPages: 1 }),
      apiSuccess({ blocked: BLOCKED })
    );

    render(await SubdomainsPage());

    const paths = vi.mocked(serverFetch).mock.calls.map(([path]) => path);
    expect(paths).toContain('/api/v1/admin/subdomains?status=HELD_FOR_REVIEW&limit=100');
    expect(paths).toContain('/api/v1/admin/subdomains/blocked');
    expect(tableProps).toHaveBeenCalledWith(expect.objectContaining({ rows: HELD, showOrg: true }));
    expect(blockedProps).toHaveBeenCalledWith({ blocked: BLOCKED });
    expect(screen.queryByText(/Showing the oldest/)).toBeNull();
  });

  it('says how many more await review than one page shows', async () => {
    answer(
      apiSuccess(HELD, { page: 1, limit: 100, total: 130, totalPages: 2 }),
      apiSuccess({ blocked: [] })
    );

    render(await SubdomainsPage());

    expect(
      screen.getByText('Showing the oldest 1 of 130. Review these to see the rest.')
    ).toBeInTheDocument();
  });

  it('says which list could not be loaded, and still shows the other', async () => {
    answer(apiFailure(500), apiSuccess({ blocked: BLOCKED }));

    render(await SubdomainsPage());

    expect(screen.getByRole('alert')).toHaveTextContent('awaiting review could not be loaded');
    expect(screen.queryByTestId('queue')).toBeNull();
    expect(screen.getByTestId('blocked')).toBeInTheDocument();
  });

  it('explains, and fetches nothing, at single', async () => {
    multi.on = false;

    render(await SubdomainsPage());

    expect(screen.getByText(/more than one organisation/)).toBeInTheDocument();
    expect(serverFetch).not.toHaveBeenCalled();
  });
});
