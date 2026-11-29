// @vitest-environment happy-dom

/**
 * Admin — Domains page (§140 t-1137).
 *
 * A thin shell: what is under test is what it chooses to show. The org's
 * subdomains to the org it acts in; a plain explanation, fetching nothing,
 * at `single` and with no org; and its own alert, never an empty list, when
 * they cannot be loaded (#518). Only `serverFetch` is faked.
 *
 * @see app/admin/domains/page.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/auth/admin-page-viewer', () => ({ requestActingOrg: vi.fn() }));

vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

const multi = vi.hoisted(() => ({ on: true }));
vi.mock('@/lib/tenancy/context', () => ({ isMultiTenant: () => multi.on }));

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const bodyProps = vi.fn();
vi.mock('@/components/admin/domains/org-subdomains', () => ({
  OrgSubdomains: (props: unknown) => {
    bodyProps(props);
    return <div data-testid="org-subdomains" />;
  },
}));

import DomainsPage, { generateMetadata } from '@/app/admin/domains/page';
import { requestActingOrg } from '@/lib/auth/admin-page-viewer';
import { serverFetch } from '@/lib/api/server-fetch';
import { logger } from '@/lib/logging';
import { apiFailure, apiSuccess } from '@/tests/helpers/api';

const ORG = { id: 'org-entered', name: 'Acme' };
const VIEW = {
  orgId: ORG.id,
  subdomains: [{ id: 's-1', name: 'acme' }],
  holds: [],
  used: 1,
  limit: 1,
};

describe('DomainsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    multi.on = true;
  });

  it('titles the page from the catalogue', async () => {
    expect(await generateMetadata()).toEqual({
      title: 'Domains',
      description: "The subdomains this organisation's pages open on.",
    });
  });

  it('shows the org it acts in its subdomains', async () => {
    vi.mocked(requestActingOrg).mockResolvedValue(ORG);
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(VIEW));

    render(await DomainsPage());

    expect(vi.mocked(serverFetch).mock.calls[0][0]).toBe('/api/v1/orgs/org-entered/subdomains');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Domains for Acme');
    expect(bodyProps).toHaveBeenCalledWith({ orgId: ORG.id, data: VIEW });
  });

  it('says it could not load them, never that there are none', async () => {
    vi.mocked(requestActingOrg).mockResolvedValue(ORG);
    vi.mocked(serverFetch).mockResolvedValue(apiFailure(500));

    render(await DomainsPage());

    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.queryByTestId('org-subdomains')).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  it('explains, and fetches nothing, at single', async () => {
    multi.on = false;
    vi.mocked(requestActingOrg).mockResolvedValue(ORG);

    render(await DomainsPage());

    expect(screen.getByText(/more than one organisation/)).toBeInTheDocument();
    expect(serverFetch).not.toHaveBeenCalled();
  });

  it('explains, and fetches nothing, with no org', async () => {
    vi.mocked(requestActingOrg).mockResolvedValue(null);

    render(await DomainsPage());

    expect(screen.getByText(/not acting in an organisation/)).toBeInTheDocument();
    expect(serverFetch).not.toHaveBeenCalled();
  });
});
