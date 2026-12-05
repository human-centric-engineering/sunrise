// @vitest-environment happy-dom

/**
 * AdminTierGate — the tier check on in-app navigation (§111 t-810)
 *
 * The admin layout decides on a full load; this decides on every navigation
 * after it, because Next.js does not re-render a layout then. An org viewer
 * landing on a page that is not org-tier gets nothing rendered and a replace
 * to the landing route; a platform viewer passes through everywhere.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const nav = vi.hoisted(() => ({ pathname: '/admin/overview', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ replace: nav.replace }),
}));

// The fork's page scaffold. The gate must never run it: it judges by the list
// the layout handed down (t-817), so the browser builds no list of its own.
const fork = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock('@/lib/app/admin-tier', () => ({
  initAppOrgTierAdminPages: fork.init,
}));

import { AdminTierGate } from '@/components/admin/admin-tier-gate';
import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';
import type { AdminReach } from '@/lib/auth/admin-tier';

/** An org OWNER/ADMIN as the layout works them out: the org tier, and no named tier registered. */
const ORG_REACH: AdminReach = { tiers: ['org'], landing: null };

const PAGES = ['/admin/orchestration/agents/[id]'];
const page = <div data-testid="page">page</div>;

beforeEach(() => {
  nav.replace.mockClear();
  fork.init.mockClear();
});

describe('AdminTierGate', () => {
  it('renders an org-tier page for an org viewer, and does not navigate', () => {
    nav.pathname = '/admin/orchestration/agents/agent-1';
    render(
      <AdminTierGate reach={ORG_REACH} orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
  });

  it('renders nothing for an org viewer on a platform page, and sends them to the landing route', () => {
    nav.pathname = '/admin/users';
    render(
      <AdminTierGate reach={ORG_REACH} orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });

  it('passes a platform viewer through on any page', () => {
    nav.pathname = '/admin/users';
    render(
      <AdminTierGate reach="platform" orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
  });
});

describe('AdminTierGate on the access explainer, open to every admin viewer (t-1091)', () => {
  it.each([
    ['an org admin', ORG_REACH],
    ['a named-tier holder', { tiers: ['page_designs'], landing: null }],
  ])('renders it for %s navigating in from another page', (_l, reach) => {
    nav.pathname = '/admin/access';
    render(
      <AdminTierGate reach={reach} orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
  });

  it('sends a viewer admitted to no tier away from it', () => {
    nav.pathname = '/admin/access';
    render(
      <AdminTierGate reach={{ tiers: [], landing: null }} orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });
});

describe('AdminTierGate on a page the fork lists in lib/app/admin-tier.ts (t-817)', () => {
  // The layout reads the whole list on the server, the fork's pages included,
  // and hands it here; that half is proved in tests/unit/app/admin/layout.test.tsx.
  const FORK_PAGE = '/admin/reports';

  beforeEach(() => {
    nav.pathname = FORK_PAGE;
  });

  it('renders it for an org viewer when the list it is handed has it, without running the fork’s init', () => {
    render(
      <AdminTierGate reach={ORG_REACH} orgTierPages={[...PAGES, FORK_PAGE]}>
        {page}
      </AdminTierGate>
    );

    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
    expect(fork.init).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the browser must build no list of its own;
  });

  it('sends an org viewer away when the list it is handed does not have it — the layout’s list, not one built here', () => {
    render(
      <AdminTierGate reach={ORG_REACH} orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
    expect(fork.init).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the browser must build no list of its own;
  });
});

describe('AdminTierGate on a page the fork opens to every admin viewer (#1456)', () => {
  // The layout reads core's list and the fork's on the server and hands them here; the browser
  // registers nothing, so the gate opens the fork's page only from the list it is handed.
  const HOME = '/admin/home';
  const EVERY_VIEWER = ['/admin/access', HOME];

  beforeEach(() => {
    nav.pathname = HOME;
  });

  it.each([
    ['an org admin', ORG_REACH],
    ['a member given Results alone', { tiers: ['analyst'], landing: '/admin/results' }],
    ['an agency person', { tiers: ['page_designs'], landing: '/admin/designs' }],
  ] satisfies [string, AdminReach][])(
    'renders it for %s when the list it is handed has it',
    (_l, reach) => {
      render(
        <AdminTierGate reach={reach} orgTierPages={PAGES} everyViewerPages={EVERY_VIEWER}>
          {page}
        </AdminTierGate>
      );

      expect(screen.getByTestId('page')).toBeInTheDocument();
      expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
      expect(fork.init).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the browser must build no list of its own;
    }
  );

  it('sends a viewer admitted to no tier away from it', () => {
    render(
      <AdminTierGate
        reach={{ tiers: [], landing: null }}
        orgTierPages={PAGES}
        everyViewerPages={EVERY_VIEWER}
      >
        {page}
      </AdminTierGate>
    );

    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });

  it('sends a holder away when it is handed no list, judging by core’s alone', () => {
    render(
      <AdminTierGate reach={{ tiers: ['analyst'], landing: null }} orgTierPages={PAGES}>
        {page}
      </AdminTierGate>
    );

    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });
});

describe('AdminTierGate for a holder of a fork’s named tier (t-999)', () => {
  const ORG_PAGES = ['/admin/designs', '/admin/designs/[id]', '/admin/designs/settings'];
  const NAMED = [
    { pattern: '/admin/designs', tier: 'page_designs' },
    { pattern: '/admin/designs/[id]', tier: 'page_designs' },
  ];
  const HOLDER: AdminReach = { tiers: ['page_designs'], landing: '/admin/designs' };
  const gate = (reach: AdminReach) =>
    render(
      <AdminTierGate reach={reach} orgTierPages={ORG_PAGES} namedTierPages={NAMED}>
        {page}
      </AdminTierGate>
    );

  it('renders their tier’s page', () => {
    nav.pathname = '/admin/designs/d1';
    gate(HOLDER);
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
  });

  it.each([
    ['the org page beside their [id] pattern', '/admin/designs/settings'],
    ['a platform page', '/admin/users'],
  ])('sends them away from %s', (_l, path) => {
    nav.pathname = path;
    gate(HOLDER);
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });

  it('lets them through /admin only when their tier names a landing', () => {
    nav.pathname = '/admin';
    gate(HOLDER);
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });

  it('turns them away from /admin with no landing to be sent to', () => {
    nav.pathname = '/admin';
    gate({ tiers: ['page_designs'], landing: null });
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });
});

describe('AdminTierGate on a page that requires a switch (t-1034)', () => {
  const LEADS = ['/admin/leads/[id]'];
  const REQUIRED = [{ pattern: '/admin/leads/[id]', requires: 'lead_gen' }];

  it('renders it for an org viewer whose org has the switch', () => {
    nav.pathname = '/admin/leads/l1';
    const reach: AdminReach = {
      tiers: ['org'],
      landing: null,
      switchesMet: [{ tier: 'org', requires: 'lead_gen' }],
    };
    render(
      <AdminTierGate reach={reach} orgTierPages={LEADS} pageRequirements={REQUIRED}>
        {page}
      </AdminTierGate>
    );
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the admitted path must not navigate;
  });

  it('refuses it to one whose org lacks it, and sends them to the landing route', () => {
    nav.pathname = '/admin/leads/l1';
    render(
      <AdminTierGate reach={ORG_REACH} orgTierPages={LEADS} pageRequirements={REQUIRED}>
        {page}
      </AdminTierGate>
    );
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });

  it("shows a page whose switch the app locks as locked, with the app's words, and never the page (t-1053)", () => {
    nav.pathname = '/admin/leads/l1';
    render(
      <AdminTierGate
        reach={ORG_REACH}
        orgTierPages={LEADS}
        pageRequirements={REQUIRED}
        lockedSwitches={[
          {
            requires: 'lead_gen',
            label: 'Lead generation',
            message: 'Lead generation comes with the Growth plan.',
            upgradeUrl: 'https://example.com/plans',
          },
        ]}
      >
        {page}
      </AdminTierGate>
    );
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a locked page stays put to say why;
    expect(
      screen.getByRole('heading', { name: 'Lead generation is not available' })
    ).toBeInTheDocument();
    expect(screen.getByText('Lead generation comes with the Growth plan.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'How to get Lead generation' })).toHaveAttribute(
      'href',
      'https://example.com/plans'
    );
    // Where the viewer finds out who can open what, and why (t-1091).
    expect(screen.getByRole('link', { name: 'See roles and access' })).toHaveAttribute(
      'href',
      '/admin/access'
    );
  });

  it('does not lock a page closed for a reason other than its switch', () => {
    nav.pathname = '/admin/leads/l1';
    render(
      <AdminTierGate
        reach={{ tiers: [], landing: null }}
        orgTierPages={LEADS}
        pageRequirements={REQUIRED}
        lockedSwitches={[
          { requires: 'lead_gen', label: 'Lead generation', message: 'x', upgradeUrl: null },
        ]}
      >
        {page}
      </AdminTierGate>
    );
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(nav.replace).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
  });

  it('lets a platform viewer through', () => {
    nav.pathname = '/admin/leads/l1';
    render(
      <AdminTierGate reach="platform" orgTierPages={LEADS} pageRequirements={REQUIRED}>
        {page}
      </AdminTierGate>
    );
    expect(screen.getByTestId('page')).toBeInTheDocument();
  });
});
