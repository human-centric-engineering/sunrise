// @vitest-environment happy-dom

/**
 * Admin — the access explainer page (§143 t-1091).
 *
 * A shell over `GET /api/v1/admin/access`: what the route returns is what it
 * renders, a response that cannot be loaded or does not match the schema is
 * said to be unavailable (and logged), and the org is named only to a viewer
 * who is not the platform. Only `serverFetch` is faked: the real parser,
 * `loadServerData` and the schema run. Who reaches the page is the layout's
 * (`tests/unit/app/admin/layout.test.tsx`); each viewer's slice is the view's
 * and the read model's.
 *
 * @see app/admin/access/page.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/auth/admin-page-viewer', () => ({ requestActingOrg: vi.fn() }));
vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));
// The app's view seam, as a holder a test can fill; it ships `null`.
const seam = vi.hoisted(() => ({
  view: null as AccessExplainerViewComponent | null,
}));
vi.mock('@/lib/app/access-explainer-view', () => ({
  get appAccessExplainerView() {
    return seam.view;
  },
}));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import AccessExplainerPage, { generateMetadata } from '@/app/admin/access/page';
import { requestActingOrg } from '@/lib/auth/admin-page-viewer';
import { serverFetch } from '@/lib/api/server-fetch';
import { logger } from '@/lib/logging';
import { env } from '@/lib/env';
import { apiFailure, apiSuccess } from '@/tests/helpers/api';
import type {
  AccessExplainerViewComponent,
  AccessExplainerViewProps,
} from '@/components/admin/access-explainer/access-explainer-view';

function pageProps(query: Record<string, string | string[] | undefined> = {}) {
  return { searchParams: Promise.resolve(query) };
}

const ORG_VIEW = {
  audience: 'org',
  tenancy: 'multi',
  sections: ['your-access', 'roles'],
  you: {
    audience: 'org',
    orgRole: 'ADMIN',
    tiers: ['org'],
    switchesOn: [],
    switchesUnreadable: false,
    supportEntry: false,
    tierLabels: { org: 'Owners and admins' },
    switchLabels: {},
    anySwitches: false,
  },
  roles: [
    { key: 'admin', kind: 'org-role', label: 'Admin', description: 'Helps run it.', held: true },
  ],
  appSections: [],
};

let previousMode: typeof env.TENANCY_MODE;

beforeEach(() => {
  vi.clearAllMocks();
  seam.view = null;
  previousMode = env.TENANCY_MODE;
  env.TENANCY_MODE = 'multi';
  vi.mocked(requestActingOrg).mockResolvedValue({ id: 'org-1', name: 'Acme' });
});
afterEach(() => {
  env.TENANCY_MODE = previousMode;
});

describe('AccessExplainerPage', () => {
  it('reads the explainer route and renders what it returned, naming the org', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(ORG_VIEW));

    render(await AccessExplainerPage(pageProps()));

    expect(vi.mocked(serverFetch).mock.calls[0][0]).toBe('/api/v1/admin/access');
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Your access in Acme' })).toBeInTheDocument();
    expect(screen.getByText('Your role here: Admin')).toBeInTheDocument();
    // Only the sections the route returned.
    expect(screen.queryByRole('heading', { name: 'Pages by area' })).not.toBeInTheDocument();
  });

  it('leaves the org’s name out, not the page, when the org cannot be read', async () => {
    vi.mocked(requestActingOrg).mockRejectedValue(new Error('db down'));
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(ORG_VIEW));

    render(await AccessExplainerPage(pageProps()));

    expect(screen.getByRole('heading', { name: 'Your access' })).toBeInTheDocument();
    expect(screen.getByText('Your role here: Admin')).toBeInTheDocument();
  });

  it('does not look the org up at single, where there is one', async () => {
    env.TENANCY_MODE = 'single';
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(ORG_VIEW));

    render(await AccessExplainerPage(pageProps()));

    expect(requestActingOrg).not.toHaveBeenCalled(); // test-review:accept no_arg_called — at single the page must not read the org;
    expect(screen.getByRole('heading', { name: 'Your access' })).toBeInTheDocument();
  });

  it('names no org to a platform admin', async () => {
    vi.mocked(serverFetch).mockResolvedValue(
      apiSuccess({
        ...ORG_VIEW,
        audience: 'platform',
        you: { ...ORG_VIEW.you, audience: 'platform', tiers: 'platform' },
      })
    );

    render(await AccessExplainerPage(pageProps()));

    expect(screen.getByRole('heading', { name: 'Your access' })).toBeInTheDocument();
  });

  it('says the explainer is unavailable, and logs, when the route fails', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiFailure(500));

    render(await AccessExplainerPage(pageProps()));

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load roles and access");
    expect(logger.error).toHaveBeenCalled();
  });

  it('treats a response that does not match the schema as a failure, not as an empty page', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess({ ...ORG_VIEW, sections: 'all' }));

    render(await AccessExplainerPage(pageProps()));

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load roles and access");
    expect(logger.error).toHaveBeenCalledWith(
      'access explainer: the response did not match its schema',
      expect.objectContaining({ issues: expect.any(Array) })
    );
  });

  describe('the app’s view (lib/app/access-explainer-view.ts)', () => {
    let received: AccessExplainerViewProps | null;

    beforeEach(() => {
      received = null;
      seam.view = function AppView(props) {
        received = props;
        return <p>App view for {props.orgName ?? 'nobody'}</p>;
      };
    });

    it('draws the response with the app’s view in place of Sunrise’s, passing it the response, org and query', async () => {
      vi.mocked(serverFetch).mockResolvedValue(apiSuccess(ORG_VIEW));

      render(await AccessExplainerPage(pageProps({ tab: 'roles', area: ['a', 'b'] })));

      expect(screen.getByText('App view for Acme')).toBeInTheDocument();
      expect(screen.queryByText('Your role here: Admin')).not.toBeInTheDocument();
      // The page's own line stays; the header strip is its title (#1444).
      expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
      expect(received).toEqual({
        explainer: expect.objectContaining({ audience: 'org', sections: ['your-access', 'roles'] }),
        orgName: 'Acme',
        searchParams: { tab: 'roles', area: ['a', 'b'] },
      });
    });

    it('hands the app’s view no org name for a platform admin, even when an org can be read', async () => {
      vi.mocked(serverFetch).mockResolvedValue(
        apiSuccess({
          ...ORG_VIEW,
          audience: 'platform',
          you: { ...ORG_VIEW.you, audience: 'platform', tiers: 'platform' },
        })
      );

      render(await AccessExplainerPage(pageProps()));

      expect(requestActingOrg).toHaveBeenCalled();
      expect(received?.orgName).toBeNull();
      expect(screen.getByText('App view for nobody')).toBeInTheDocument();
    });

    it('passes the parsed response, not the raw one: fields the schema does not know are dropped', async () => {
      vi.mocked(serverFetch).mockResolvedValue(apiSuccess({ ...ORG_VIEW, notInSchema: true }));

      render(await AccessExplainerPage(pageProps()));

      expect(received?.explainer).not.toHaveProperty('notInSchema');
    });

    it('still says the explainer is unavailable, and never calls the app’s view, when the route fails', async () => {
      vi.mocked(serverFetch).mockResolvedValue(apiFailure(500));

      render(await AccessExplainerPage(pageProps()));

      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load roles and access");
      expect(received).toBeNull();
    });
  });

  it('takes its title from the catalogue', async () => {
    expect(await generateMetadata()).toEqual({
      title: 'Roles and access',
      description: 'The roles in this install and what each one can do.',
    });
  });
});
