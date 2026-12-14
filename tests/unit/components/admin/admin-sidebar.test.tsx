// @vitest-environment happy-dom

/**
 * AdminSidebar Component Tests
 *
 * Covers section rendering, orchestration nav items, active-state
 * highlighting (including the `exact` flag on Dashboard), and the
 * collapse toggle.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';

import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';

import {
  AdminSidebar,
  arrangeNavSections,
  coreNavSections,
  filterNavSections,
  lockedNavItemSwitch,
  PINNED_NAV_SECTION_KEY,
  sectionsForViewer,
  sectionsForMode,
  sectionsForCapabilities,
} from '@/components/admin/admin-sidebar';
import {
  registerNavArrangement,
  registerNavBackLabel,
  registerNavSection,
  __resetNavRegistryForTests,
  type NavSection,
} from '@/lib/admin-nav/registry';
import { AdminMobileNavButton, AdminMobileNavProvider } from '@/components/admin/admin-mobile-nav';
import { ORG_TIER_ADMIN_PAGES, type AdminReach } from '@/lib/auth/admin-tier';

/** An org OWNER/ADMIN as the layout works them out: the org tier, and no named tier registered. */
const ORG_REACH: AdminReach = { tiers: ['org'], landing: null };

const pathnameMock = vi.fn(() => '/admin/overview');

/** The nav items shown at `multi` only: Members (t-813) and Support access (§121 t-823). */
const MULTI_ONLY = [
  '/admin/members',
  '/admin/provider-keys',
  '/admin/support-access',
  '/admin/domains',
  '/admin/subdomains',
];

const routerPush = vi.fn();

vi.mock('next/navigation', () => ({
  usePathname: () => pathnameMock(),
  useRouter: () => ({ push: routerPush }),
}));

function countsResponse(counts: Record<string, number>) {
  return new Response(JSON.stringify({ success: true, data: { counts } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// The sidebar remembers its collapse and open groups in localStorage (#1390),
// so every test starts from nothing stored.
afterEach(() => {
  window.localStorage.clear();
});

const ZERO_COUNTS = {
  paused_for_approval: 0,
  pending: 0,
  running: 0,
};

describe('AdminSidebar', () => {
  let mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    pathnameMock.mockReset();
    pathnameMock.mockReturnValue('/admin/overview');
    mockFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', mockFetch);
    // Default: counts endpoint returns zeros for every requested status.
    mockFetch.mockResolvedValue(countsResponse(ZERO_COUNTS));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    // Clear any app nav sections registered during tests in this suite so
    // they don't bleed into the integration suite below.
    __resetNavRegistryForTests();
  });

  it('renders all four top-level sections', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.getByText('Overview')).toBeInTheDocument();
    expect(screen.getByText('Management')).toBeInTheDocument();
    expect(screen.getByText('AI Orchestration')).toBeInTheDocument();
    expect(screen.getByText('System')).toBeInTheDocument();
  });

  it('renders the canonical orchestration items with correct hrefs', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const expected: Array<{ label: string; href: string }> = [
      { label: 'Dashboard', href: '/admin/orchestration' },
      { label: 'Agents', href: '/admin/orchestration/agents' },
      { label: 'Capabilities', href: '/admin/orchestration/capabilities' },
      { label: 'Providers', href: '/admin/orchestration/providers' },
      { label: 'Workflows', href: '/admin/orchestration/workflows' },
      { label: 'Executions', href: '/admin/orchestration/executions' },
      { label: 'Conversations', href: '/admin/orchestration/conversations' },
      { label: 'Knowledge Base', href: '/admin/orchestration/knowledge' },
      { label: 'Costs & Budget', href: '/admin/orchestration/costs' },
      { label: 'Learning', href: '/admin/orchestration/learn' },
      { label: 'Testing', href: '/admin/orchestration/evaluations' },
    ];

    for (const { href } of expected) {
      const links = screen.getAllByRole('link');
      const link = links.find((el) => el.getAttribute('href') === href);
      expect(link, `link for ${href} not found`).toBeDefined();
    }
  });

  it('lists Organisations under Management, active on an org page (§120 t-745)', () => {
    pathnameMock.mockReturnValue('/admin/orgs/cmorg00000000000000grant');
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const link = screen.getByRole('link', { name: /^organisations$/i });
    expect(link).toHaveAttribute('href', '/admin/orgs');
    expect(link).toHaveAttribute('aria-current', 'page');
  });

  it('highlights the Agents item when on a nested agents route', () => {
    pathnameMock.mockReturnValue('/admin/orchestration/agents/abc123');
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const agentsLink = screen.getByRole('link', { name: /^agents$/i });
    expect(agentsLink).toHaveAttribute('aria-current', 'page');

    // The orchestration "Dashboard" item must NOT be active on a nested route
    // because it has `exact: true`.
    const dashboardLinks = screen.getAllByRole('link', { name: /^dashboard$/i });
    const orchestrationDashboard = dashboardLinks.find(
      (el) => el.getAttribute('href') === '/admin/orchestration'
    );
    expect(orchestrationDashboard, 'link for /admin/orchestration not found').toBeDefined();
    expect(orchestrationDashboard).not.toHaveAttribute('aria-current', 'page');
  });

  it('highlights the orchestration Dashboard on exact match', () => {
    pathnameMock.mockReturnValue('/admin/orchestration');
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const dashboardLinks = screen.getAllByRole('link', { name: /^dashboard$/i });
    const orchestrationDashboard = dashboardLinks.find(
      (el) => el.getAttribute('href') === '/admin/orchestration'
    );
    expect(orchestrationDashboard, 'link for /admin/orchestration not found').toBeDefined();
    expect(orchestrationDashboard).toHaveAttribute('aria-current', 'page');
  });

  it('collapse toggle hides labels but keeps icons', async () => {
    const user = userEvent.setup();
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByText('AI Orchestration')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /collapse sidebar/i }));

    // Section headings hidden when collapsed
    expect(screen.queryByText('AI Orchestration')).not.toBeInTheDocument();

    // Top-level links are still present (so icons + hrefs remain navigable)
    expect(screen.getByRole('link', { name: /settings/i })).toHaveAttribute(
      'href',
      '/admin/orchestration/settings'
    );
  });

  it('shows approval badge when pending approvals exist', async () => {
    mockFetch.mockResolvedValue(countsResponse({ paused_for_approval: 3, pending: 0, running: 0 }));

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    await waitFor(() => {
      expect(screen.getByText('3')).toBeInTheDocument();
    });
  });

  it('sums pending + running for the executions badge', async () => {
    mockFetch.mockResolvedValue(countsResponse({ paused_for_approval: 0, pending: 2, running: 4 }));

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // 2 + 4 = 6 — proves the call site sums the two statuses rather than
    // displaying either alone.
    await waitFor(() => {
      expect(screen.getByText('6')).toBeInTheDocument();
    });
  });

  it('does not show approval badge when count is zero', async () => {
    mockFetch.mockResolvedValue(countsResponse(ZERO_COUNTS));

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalled();
    });
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('issues a single counts request per poll (not one per status)', async () => {
    mockFetch.mockResolvedValue(countsResponse(ZERO_COUNTS));

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // The previous implementation fanned out 3 list-endpoint calls per tick
    // (one per status). The new endpoint collapses them — anything > 1 call
    // on initial mount means the regression is back.
    // Both conditions are asserted inside waitFor so there is no window
    // between "at least one" and "exactly one" where a second tick could fire.
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit?];
    expect(url).toContain('/api/v1/admin/orchestration/executions/counts');
    // Comma is an RFC 3986 sub-delim and is not percent-encoded by template
    // literals — the server splits on raw `,` anyway. Assert the statuses
    // travel together in a single query param rather than as N requests.
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.searchParams.get('statuses')?.split(',').sort()).toEqual([
      'paused_for_approval',
      'pending',
      'running',
    ]);
  });

  it('handles network errors gracefully', async () => {
    // Arrange: simulate a rejected promise (network / CORS / abort)
    mockFetch.mockRejectedValue(new Error('Network error'));

    // Act
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // Assert: fetch was attempted, sidebar still renders, no badge appears
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalled();
    });
    expect(screen.getByText('AI Orchestration')).toBeInTheDocument();
  });

  it('does not update badges when server returns a non-2xx response', async () => {
    // Arrange: simulate a 429 Too Many Requests — the !res.ok guard should
    // short-circuit before any JSON parsing, so badges must stay hidden.
    mockFetch.mockResolvedValue(new Response(null, { status: 429 }));

    // Act
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // Assert: fetch was called, but no numeric badge is rendered
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalled();
    });
    expect(screen.queryByText(/^\d+$/)).toBeNull();
    expect(screen.getByText('AI Orchestration')).toBeInTheDocument();
  });

  it('does not update badges when the response body fails schema validation', async () => {
    // Arrange: a 200 OK response whose `data.counts` contains an unknown status
    // key — the superRefine in executionCountsResponseSchema.safeParse rejects
    // it, so the badge must not render "99" or any garbage value.
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { counts: { not_a_real_status: 99 } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    // Act
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // Assert: fetch was called, the garbage value must never appear, sidebar
    // keeps rendering normally.
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalled();
    });
    expect(screen.queryByText('99')).toBeNull();
    expect(screen.getByText('AI Orchestration')).toBeInTheDocument();
  });
});

// ─── Integration: admin nav registry seam (Seam 4) ───────────────────────────
//
// Proves the end-to-end wiring: registerNavSection() → AdminSidebar renders
// app sections appended after the core sections, in DOM order.

describe('AdminSidebar – nav registry integration (Seam 4)', () => {
  const StubIcon: ComponentType<{ className?: string }> = () => null;

  let mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    pathnameMock.mockReset();
    pathnameMock.mockReturnValue('/admin/overview');
    mockFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { counts: ZERO_COUNTS } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    // Prevent registered app sections from leaking into other tests.
    __resetNavRegistryForTests();
  });

  it('renders an app-registered section title and its nav link', async () => {
    // Arrange — register an app section before the sidebar renders.
    registerNavSection({
      title: 'My App',
      items: [
        {
          href: '/admin/my-app/dashboard',
          label: 'App Dashboard',
          icon: StubIcon,
          description: 'Main app page',
        },
      ],
    });

    // Act
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // Assert — the section heading is present.
    expect(screen.getByText('My App')).toBeInTheDocument();
    // The nav link is present and has the correct href.
    const link = screen.getByRole('link', { name: /app dashboard/i });
    expect(link).toHaveAttribute('href', '/admin/my-app/dashboard');
  });

  it('app section appears in the DOM AFTER the core "System" section', () => {
    // Arrange — register an app section.
    registerNavSection({
      title: 'App Section',
      items: [
        {
          href: '/admin/app/page',
          label: 'App Page',
          icon: StubIcon,
          description: 'An app page',
        },
      ],
    });

    // Act
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    // Assert — the "System" heading (last core section) must come before the
    // "App Section" heading in DOM order.
    const systemHeading = screen.getByText('System');
    const appHeading = screen.getByText('App Section');

    // Node.DOCUMENT_POSITION_FOLLOWING (4) means appHeading is after systemHeading.
    const position = systemHeading.compareDocumentPosition(appHeading);
    const appIsAfterSystem = Boolean(position & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(appIsAfterSystem, 'app section must render after the core "System" section').toBe(true);
  });

  // #448: a fork's brand wordmark in its section header
  it('renders titleNode in place of the uppercase label, keeping title as the accessible name', () => {
    registerNavSection({
      title: 'Acme',
      // A raw <img> is the point: titleNode takes arbitrary JSX, and a fork's
      // wordmark is exactly the case that must not be rewritten to next/image.
      // eslint-disable-next-line @next/next/no-img-element
      titleNode: <img src="/acme.svg" alt="" data-testid="wordmark" />,
      items: [
        {
          href: '/admin/acme',
          label: 'Acme Home',
          icon: StubIcon,
          description: 'Acme landing',
        },
      ],
    });

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByTestId('wordmark')).toBeInTheDocument();
    // The literal title text is not rendered — the node replaced it …
    expect(screen.queryByText('Acme')).not.toBeInTheDocument();
    // … but the heading still exposes it as its accessible name.
    const heading = screen.getByRole('heading', { name: 'Acme' });
    expect(heading).toContainElement(screen.getByTestId('wordmark'));
    // The uppercase treatment is dropped so a wordmark isn't restyled.
    expect(heading.className).not.toContain('uppercase');
  });

  it('keeps the uppercase label when no titleNode is given', () => {
    registerNavSection({
      title: 'Plain Section',
      items: [{ href: '/admin/plain', label: 'Plain Page', icon: StubIcon, description: 'Plain' }],
    });

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const heading = screen.getByRole('heading', { name: 'Plain Section' });
    expect(heading.className).toContain('uppercase');
    expect(heading).not.toHaveAttribute('aria-label');
  });
});

// Admin tiers (§111 t-810): an org viewer sees the items marked `tier: 'org'`
// and nothing else; a platform viewer sees every item, as before.
describe('AdminSidebar — what an org viewer sees', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;

  beforeEach(() => {
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  function registerMixedSection() {
    registerNavSection({
      title: 'Fork Console',
      items: [
        {
          href: '/admin/fork/org-thing',
          label: 'Org Thing',
          icon: Icon,
          description: 'org',
          tier: 'org',
        },
        {
          href: '/admin/fork/platform-thing',
          label: 'Platform Thing',
          icon: Icon,
          description: 'p',
        },
      ],
    });
  }

  it('shows an org viewer only the org-tier items, and no section left empty', () => {
    registerMixedSection();
    // The fork listed its org-tier page, as the roster test makes it.
    render(
      <AdminSidebar
        reach={ORG_REACH}
        orgTierPages={[...ORG_TIER_ADMIN_PAGES, '/admin/fork/org-thing']}
      />
    );

    expect(screen.getByRole('link', { name: /Org Thing/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Platform Thing/ })).not.toBeInTheDocument();
    // The platform's items do not survive — including the Users and
    // Providers links an org admin must never be offered.
    expect(screen.queryByRole('link', { name: /Users/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Providers/ })).not.toBeInTheDocument();
    expect(screen.queryByText('System')).not.toBeInTheDocument();
    expect(screen.getByText('Fork Console')).toBeInTheDocument();
  });

  // Options is shown whether or not the app registers an org-set switch: it
  // carries the org's language (§138 t-1074).
  it('shows an org viewer exactly the customer’s core sections and the mixed pages (t-811, t-812)', () => {
    render(<AdminSidebar reach={ORG_REACH} orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const hrefs = screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href): href is string => href?.startsWith('/admin/') ?? false);
    expect(hrefs).toEqual([
      '/admin/org-options',
      // Open to every admin viewer (t-1091).
      '/admin/access',
      '/admin/orchestration',
      '/admin/orchestration/agents',
      '/admin/orchestration/workflows',
      '/admin/orchestration/mcp',
      '/admin/orchestration/knowledge',
      '/admin/orchestration/executions',
      '/admin/orchestration/conversations',
      '/admin/orchestration/approvals',
      '/admin/orchestration/triggers',
      '/admin/orchestration/event-subscriptions',
      '/admin/orchestration/evaluations',
      '/admin/orchestration/analytics',
      '/admin/orchestration/costs',
    ]);
  });

  it('shows an org viewer the org-settings items alone when orchestration is closed (t-929)', () => {
    const open = ORG_TIER_ADMIN_PAGES.filter((p) => !p.startsWith('/admin/orchestration'));
    render(<AdminSidebar reach={ORG_REACH} multiTenant orgTierPages={open} />);

    const hrefs = screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href): href is string => href?.startsWith('/admin/') ?? false);
    expect(hrefs).toEqual([
      '/admin/members',
      '/admin/org-options',
      '/admin/provider-keys',
      '/admin/support-access',
      '/admin/domains',
      '/admin/access',
    ]);
    expect(screen.queryByText('AI Orchestration')).not.toBeInTheDocument();
  });

  it('control: a platform viewer still sees the platform’s items beside them', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: /Providers/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Agents/ })).toBeInTheDocument();
  });

  it('does not poll the platform-only execution counts for an org viewer', () => {
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS));
    vi.stubGlobal('fetch', fetchSpy);
    render(<AdminSidebar reach={ORG_REACH} orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(fetchSpy).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('control: a platform viewer sees both, and every core section', () => {
    registerMixedSection();
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: /Org Thing/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Platform Thing/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Users/ })).toBeInTheDocument();
  });
});

describe('sectionsForViewer', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string, tier?: string) => ({
    href,
    label: href,
    icon: Icon,
    description: '',
    tier,
  });

  it('returns the very array it was given for a platform viewer', () => {
    const sections = [{ title: 'A', items: [item('/a')] }];
    expect(sectionsForViewer(sections, 'platform', [])).toBe(sections);
  });

  it('filters subgroups too, dropping a subgroup with nothing left in it', () => {
    const sections = [
      {
        title: 'Orchestration',
        subgroups: [
          { label: 'Build', items: [item('/agents', 'org'), item('/providers')] },
          { label: 'Ops', items: [item('/settings')] },
        ],
      },
    ];
    expect(sectionsForViewer(sections, ORG_REACH, ['/agents'])).toEqual([
      {
        title: 'Orchestration',
        items: undefined,
        subgroups: [{ label: 'Build', items: [item('/agents', 'org')] }],
      },
    ]);
  });

  it('hides an org-tier item whose page is off the list — a section the fork closed (t-929)', () => {
    const sections = [
      {
        title: 'Management',
        items: [item('/admin/members', 'org'), item('/admin/orchestration/agents?tab=x', 'org')],
      },
    ];
    // Both shown while both pages are open, the query read as the page it opens…
    expect(
      sectionsForViewer(sections, ORG_REACH, ['/admin/members', '/admin/orchestration/agents'])[0]
        .items
    ).toHaveLength(2);
    // …and the closed one dropped once its page is not.
    expect(sectionsForViewer(sections, ORG_REACH, ['/admin/members'])).toEqual([
      { title: 'Management', items: [item('/admin/members', 'org')], subgroups: undefined },
    ]);
  });

  describe('with a fork’s named tier (t-999)', () => {
    const PAGES = ['/admin/members', '/admin/designs', '/admin/designs/settings'];
    const NAMED = [{ pattern: '/admin/designs', tier: 'page_designs' }];
    const sections = [
      {
        title: 'Client',
        items: [
          item('/admin/members', 'org'),
          item('/admin/designs', 'page_designs'),
          item('/admin/designs/settings', 'org'),
          // Marked for the tier over an org page: holders must not be shown it.
          item('/admin/designs/settings?x=1', 'page_designs'),
          item('/admin/users'),
        ],
      },
    ];
    const hrefs = (reach: AdminReach) =>
      sectionsForViewer(sections, reach, PAGES, NAMED).flatMap((s) =>
        (s.items ?? []).map((i) => i.href)
      );

    it('shows a holder the items of their tier over their tier’s pages, and nothing else', () => {
      expect(hrefs({ tiers: ['page_designs'], landing: null })).toEqual(['/admin/designs']);
    });

    it('shows a holder of another tier nothing here', () => {
      expect(hrefs({ tiers: ['media'], landing: null })).toEqual([]);
    });

    it('shows an org admin the org items and the named tier’s, and still no platform item', () => {
      // The mis-marked item too: an org admin opens its page either way, and
      // the roster test is what reports the mismatch (admin-tier-roster).
      expect(hrefs({ tiers: ['org', 'page_designs'], landing: null })).toEqual([
        '/admin/members',
        '/admin/designs',
        '/admin/designs/settings',
        '/admin/designs/settings?x=1',
      ]);
    });
  });
});

describe('sectionsForViewer — a page open to every admin viewer (t-1091)', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string) => ({ href, label: href, icon: Icon, description: '' });
  const sections = [{ title: 'Management', items: [item('/admin/access'), item('/admin/users')] }];
  const hrefs = (reach: AdminReach) =>
    sectionsForViewer(sections, reach, ORG_TIER_ADMIN_PAGES).flatMap((s) =>
      (s.items ?? []).map((i) => i.href)
    );

  it('shows the access explainer to an org admin and a named-tier holder, with no tier on the item', () => {
    expect(hrefs(ORG_REACH)).toEqual(['/admin/access']);
    expect(hrefs({ tiers: ['page_designs'], landing: null })).toEqual(['/admin/access']);
  });

  it('shows it to nobody the policy admitted to no tier', () => {
    expect(hrefs({ tiers: [], landing: null })).toEqual([]);
  });

  it('is in core’s sidebar, so every viewer finds it', () => {
    render(<AdminSidebar reach={{ tiers: ['page_designs'], landing: null }} orgTierPages={[]} />);
    expect(screen.getByRole('link', { name: /Roles and access/ })).toHaveAttribute(
      'href',
      '/admin/access'
    );
  });
});

describe('sectionsForViewer: a page the fork opens to every admin viewer (#1456)', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string) => ({ href, label: href, icon: Icon, description: '' });
  const sections = [{ title: 'Start', items: [item('/admin/home'), item('/admin/access')] }];
  const LAYOUT_LIST = ['/admin/access', '/admin/home'];
  const hrefs = (reach: AdminReach, everyViewer?: readonly string[]) =>
    sectionsForViewer(sections, reach, ORG_TIER_ADMIN_PAGES, [], [], [], everyViewer).flatMap((s) =>
      (s.items ?? []).map((i) => i.href)
    );

  it('shows its item, with no tier, to an org admin and a named-tier holder when the layout’s list has it', () => {
    expect(hrefs(ORG_REACH, LAYOUT_LIST)).toEqual(['/admin/home', '/admin/access']);
    expect(hrefs({ tiers: ['analyst'], landing: null }, LAYOUT_LIST)).toEqual([
      '/admin/home',
      '/admin/access',
    ]);
  });

  it('hides it from a viewer the policy admitted to no tier', () => {
    expect(hrefs({ tiers: [], landing: null }, LAYOUT_LIST)).toEqual([]);
  });

  it('hides it when handed no list, judging by core’s alone', () => {
    expect(hrefs({ tiers: ['analyst'], landing: null })).toEqual(['/admin/access']);
  });

  describe('AdminSidebar, given the list as a prop', () => {
    beforeEach(() => {
      pathnameMock.mockReturnValue('/admin/access');
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
      registerNavSection({
        title: 'Start',
        items: [{ href: '/admin/home', label: 'Home', icon: Icon, description: 'Start here' }],
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      __resetNavRegistryForTests();
    });

    it('shows a holder the fork’s item when the layout hands the page down', () => {
      render(
        <AdminSidebar
          reach={{ tiers: ['analyst'], landing: null }}
          orgTierPages={[]}
          everyViewerPages={LAYOUT_LIST}
        />
      );
      expect(screen.getByRole('link', { name: /^Home/ })).toHaveAttribute('href', '/admin/home');
    });

    it('leaves it out without the prop', () => {
      render(<AdminSidebar reach={{ tiers: ['analyst'], landing: null }} orgTierPages={[]} />);
      expect(screen.queryByRole('link', { name: /^Home/ })).not.toBeInTheDocument();
    });
  });
});

// Members (§111 t-813) is shown at `multi` only; at `single` the console is
// what it was before it.
describe('AdminSidebar — Members at multi (t-813)', () => {
  beforeEach(() => {
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  const hrefsOf = () =>
    screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href): href is string => href !== null);

  it('hides Members for a platform viewer when the prop is omitted', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.queryByRole('link', { name: /Members/ })).not.toBeInTheDocument();
    expect(hrefsOf()).not.toContain('/admin/members');
  });

  it('shows Members and Support access for a platform viewer at multi, and every other link is unchanged', () => {
    const { unmount } = render(
      <AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />
    );
    const single = hrefsOf();
    unmount();

    render(<AdminSidebar reach="platform" multiTenant orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    const multi = hrefsOf();

    const members = screen.getByRole('link', { name: /Members/ });
    expect(members).toHaveAttribute('href', '/admin/members');
    expect(screen.getByRole('link', { name: /Support access/ })).toHaveAttribute(
      'href',
      '/admin/support-access'
    );
    expect(single).not.toContain('/admin/support-access');
    expect(screen.getByRole('link', { name: /AI keys/ })).toHaveAttribute(
      'href',
      '/admin/provider-keys'
    );
    expect(single).not.toContain('/admin/provider-keys');
    expect(multi.filter((h) => !MULTI_ONLY.includes(h))).toEqual(single);
  });

  it('shows an org viewer Members and Support access at multi but not Users or Organisations', () => {
    render(<AdminSidebar reach={ORG_REACH} multiTenant orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: /Members/ })).toHaveAttribute('href', '/admin/members');
    expect(screen.getByRole('link', { name: /Support access/ })).toHaveAttribute(
      'href',
      '/admin/support-access'
    );
    expect(screen.queryByRole('link', { name: /^Users/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Organisations/ })).not.toBeInTheDocument();
  });

  it('shows an org viewer no Members or Support access at single', () => {
    render(
      <AdminSidebar reach={ORG_REACH} multiTenant={false} orgTierPages={ORG_TIER_ADMIN_PAGES} />
    );
    expect(screen.queryByRole('link', { name: /Members/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Support access/ })).not.toBeInTheDocument();
  });
});

describe('sectionsForMode', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string) => ({ href, label: href, icon: Icon, description: '' });
  const sections = [
    { title: 'Management', items: [item('/admin/users'), item('/admin/members'), item('/o')] },
    {
      title: 'Grouped',
      subgroups: [{ label: 'G', items: [item('/admin/members'), item('/g')] }],
    },
  ];

  it('returns the very array it was given at multi', () => {
    expect(sectionsForMode(sections, true)).toBe(sections);
  });

  it('removes /admin/members, from items and subgroups, and leaves everything else', () => {
    const result = sectionsForMode(sections, false);

    expect(result).toEqual([
      { title: 'Management', items: [item('/admin/users'), item('/o')] },
      { title: 'Grouped', subgroups: [{ label: 'G', items: [item('/g')] }] },
    ]);
    // The input is not mutated.
    expect(sections[0].items).toHaveLength(3);
  });

  it('removes only the multi-only items from the real core sections at single', async () => {
    const { coreNavSections } = await import('@/components/admin/admin-sidebar');
    const flat = (secs: typeof coreNavSections) =>
      secs.flatMap((s) => [...(s.items ?? []), ...(s.subgroups?.flatMap((g) => g.items) ?? [])]);

    const before = flat(coreNavSections).map((i) => i.href);
    const after = flat(sectionsForMode(coreNavSections, false)).map((i) => i.href);

    for (const href of MULTI_ONLY) expect(before).toContain(href);
    expect(after).toEqual(before.filter((h) => !MULTI_ONLY.includes(h)));
  });
});

describe('sectionsForCapabilities', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string) => ({ href, label: href, icon: Icon, description: '' });
  const sections = [
    { title: 'Management', items: [item('/admin/users'), item('/admin/waitlist'), item('/o')] },
    {
      title: 'Grouped',
      subgroups: [{ label: 'G', items: [item('/admin/waitlist'), item('/g')] }],
    },
  ];

  it('returns the very array it was given when the app has a waitlist, billing is on and AI is charged', () => {
    expect(
      sectionsForCapabilities(sections, {
        waitlistEnabled: true,
        billingEnabled: true,
        aiChargingEnabled: true,
      })
    ).toBe(sections);
  });

  // Options carries the org's language (§138 t-1074), so it is shown whether
  // or not the app registers an org-set switch (t-1054 hid it when none was).
  it('keeps /admin/org-options with or without a waitlist', () => {
    const withOptions = [{ title: 'M', items: [item('/admin/org-options'), item('/o')] }];
    expect(
      sectionsForCapabilities(withOptions, {
        waitlistEnabled: true,
        billingEnabled: true,
        aiChargingEnabled: true,
      })
    ).toBe(withOptions);
    expect(sectionsForCapabilities(withOptions, { waitlistEnabled: false })).toEqual(withOptions);
  });

  it('removes /admin/waitlist, from items and subgroups, and leaves everything else', () => {
    const result = sectionsForCapabilities(sections, { waitlistEnabled: false });

    expect(result).toEqual([
      { title: 'Management', items: [item('/admin/users'), item('/o')] },
      { title: 'Grouped', subgroups: [{ label: 'G', items: [item('/g')] }] },
    ]);
    // The input is not mutated.
    expect(sections[0].items).toHaveLength(3);
  });

  it('removes only the waitlist item from the real core sections', async () => {
    const { coreNavSections } = await import('@/components/admin/admin-sidebar');
    const flat = (secs: typeof coreNavSections) =>
      secs.flatMap((s) => [...(s.items ?? []), ...(s.subgroups?.flatMap((g) => g.items) ?? [])]);

    const before = flat(coreNavSections).map((i) => i.href);
    const after = flat(
      sectionsForCapabilities(coreNavSections, {
        waitlistEnabled: false,
        billingEnabled: true,
        aiChargingEnabled: true,
      })
    ).map((i) => i.href);

    expect(before).toContain('/admin/waitlist');
    expect(after).toEqual(before.filter((h) => h !== '/admin/waitlist'));
  });

  // §139 t-1095: with billing off its page does not exist.
  it('removes only the billing item from the real core sections when billing is off', async () => {
    const { coreNavSections } = await import('@/components/admin/admin-sidebar');
    const flat = (secs: typeof coreNavSections) =>
      secs.flatMap((s) => [...(s.items ?? []), ...(s.subgroups?.flatMap((g) => g.items) ?? [])]);

    const before = flat(coreNavSections).map((i) => i.href);
    const after = flat(
      sectionsForCapabilities(coreNavSections, {
        waitlistEnabled: true,
        billingEnabled: false,
        aiChargingEnabled: true,
      })
    ).map((i) => i.href);

    expect(before).toContain('/admin/billing');
    expect(after).toEqual(before.filter((h) => h !== '/admin/billing'));
  });

  // §144 t-1223: with AI charging off the price list's routes answer
  // `ai_charging_off`, so its nav item is not offered.
  it('removes only the price list item from the real core sections when AI charging is off', async () => {
    const { coreNavSections } = await import('@/components/admin/admin-sidebar');
    const flat = (secs: typeof coreNavSections) =>
      secs.flatMap((s) => [...(s.items ?? []), ...(s.subgroups?.flatMap((g) => g.items) ?? [])]);

    const before = flat(coreNavSections).map((i) => i.href);
    const after = flat(
      sectionsForCapabilities(coreNavSections, {
        waitlistEnabled: true,
        billingEnabled: true,
        aiChargingEnabled: false,
      })
    ).map((i) => i.href);

    expect(before).toContain('/admin/billing/price-book');
    expect(after).not.toContain('/admin/billing/price-book');
    expect(after).toEqual(before.filter((h) => h !== '/admin/billing/price-book'));
    // Billing itself stays: the price list is its own switch.
    expect(after).toContain('/admin/billing');
  });

  it('keeps the price list item, and returns the same sections, when AI charging is on', async () => {
    const { coreNavSections } = await import('@/components/admin/admin-sidebar');

    const result = sectionsForCapabilities(coreNavSections, {
      waitlistEnabled: true,
      billingEnabled: true,
      aiChargingEnabled: true,
    });

    expect(result).toBe(coreNavSections);
  });

  it('removes the price list item when aiChargingEnabled is left out', () => {
    const withPrices = [{ title: 'M', items: [item('/admin/billing/price-book'), item('/o')] }];
    expect(
      sectionsForCapabilities(withPrices, { waitlistEnabled: true, billingEnabled: true })
    ).toEqual([{ title: 'M', items: [item('/o')] }]);
  });

  it('removes the billing item when billingEnabled is left out', () => {
    const withBilling = [{ title: 'M', items: [item('/admin/billing'), item('/o')] }];
    expect(sectionsForCapabilities(withBilling, { waitlistEnabled: true })).toEqual([
      { title: 'M', items: [item('/o')] },
    ]);
  });
});

describe('AdminSidebar — Waitlist (§125)', () => {
  beforeEach(() => {
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  it('shows a Waitlist link to /admin/waitlist for a platform viewer when waitlistEnabled', () => {
    render(<AdminSidebar reach="platform" waitlistEnabled orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: /Waitlist/ })).toHaveAttribute(
      'href',
      '/admin/waitlist'
    );
  });

  it('hides the Waitlist link when the prop is omitted', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.queryByRole('link', { name: /Waitlist/ })).not.toBeInTheDocument();
  });
});

describe('AdminSidebar — Billing (§139 t-1095)', () => {
  beforeEach(() => {
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  it('shows an org admin a Billing link to /admin/billing when billing is on', () => {
    render(
      <AdminSidebar
        reach={{ tiers: ['org'], landing: null }}
        multiTenant
        billingEnabled
        orgTierPages={ORG_TIER_ADMIN_PAGES}
      />
    );

    expect(screen.getByRole('link', { name: /Billing/ })).toHaveAttribute('href', '/admin/billing');
  });

  it('hides the Billing link when billing is off', () => {
    render(
      <AdminSidebar
        reach={{ tiers: ['org'], landing: null }}
        multiTenant
        orgTierPages={ORG_TIER_ADMIN_PAGES}
      />
    );

    expect(screen.queryByRole('link', { name: /Billing/ })).not.toBeInTheDocument();
  });
});

describe('AdminSidebar — Price list (§144 t-1223)', () => {
  beforeEach(() => {
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  it('shows platform staff a Price list link to /admin/billing/price-book when AI charging is on', () => {
    render(<AdminSidebar reach="platform" aiChargingEnabled orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: /Price list/ })).toHaveAttribute(
      'href',
      '/admin/billing/price-book'
    );
  });

  it('hides the Price list link when AI charging is off, the shipped state', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.queryByRole('link', { name: /Price list/ })).not.toBeInTheDocument();
  });

  it('hides it from an org admin even when AI charging is on, as it is platform staff only', () => {
    render(
      <AdminSidebar
        reach={ORG_REACH}
        multiTenant
        billingEnabled
        aiChargingEnabled
        orgTierPages={ORG_TIER_ADMIN_PAGES}
      />
    );

    expect(screen.queryByRole('link', { name: /Price list/ })).not.toBeInTheDocument();
  });
});

describe('sectionsForViewer with switch requirements (t-1034)', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string, requires?: string) => ({
    href,
    label: href,
    icon: Icon,
    description: '',
    tier: 'org',
    ...(requires ? { requires } : {}),
  });
  const PAGES = ['/admin/leads', '/admin/briefs', '/admin/reports'];
  const sections = [
    {
      title: 'Leads',
      items: [
        // Required on the item itself, on its page alone, and not at all.
        item('/admin/leads', 'lead_gen'),
        item('/admin/briefs'),
        item('/admin/reports'),
      ],
    },
  ];
  const REQUIRED = [{ pattern: '/admin/briefs', requires: 'lead_gen' }];
  const has: AdminReach = {
    tiers: ['org'],
    landing: null,
    switchesMet: [{ tier: 'org', requires: 'lead_gen' }],
  };
  const lacks: AdminReach = { tiers: ['org'], landing: null, switchesMet: [] };
  const shown = (reach: AdminReach) =>
    sectionsForViewer(sections, reach, PAGES, [], REQUIRED).flatMap((s) =>
      (s.items ?? []).map((i) => i.href)
    );

  it('shows an org admin whose org has the switch every item', () => {
    expect(shown(has)).toEqual(['/admin/leads', '/admin/briefs', '/admin/reports']);
  });

  it('hides an item that requires it, or whose page does, from one whose org lacks it', () => {
    expect(shown(lacks)).toEqual(['/admin/reports']);
  });

  it('hides nothing from a platform viewer', () => {
    expect(sectionsForViewer(sections, 'platform', PAGES, [], REQUIRED)).toBe(sections);
  });
});

describe('locked items: a switch the app shows locked rather than hides (t-1053)', () => {
  const Icon: ComponentType<{ className?: string }> = () => null;
  const item = (href: string, requires?: string, tier = 'org') => ({
    href,
    label: href.replace('/admin/', ''),
    icon: Icon,
    description: '',
    tier,
    ...(requires ? { requires } : {}),
  });
  const PAGES = ['/admin/leads', '/admin/briefs', '/admin/reports'];
  const REQUIRED = [
    { pattern: '/admin/leads', requires: 'lead_gen' },
    { pattern: '/admin/briefs', requires: 'briefs' },
  ];
  const LOCKED = [
    {
      requires: 'lead_gen',
      label: 'Lead generation',
      message: 'Lead generation comes with the Growth plan.',
      upgradeUrl: '/pricing',
    },
  ];
  const sections = [
    {
      title: 'Leads',
      items: [
        item('/admin/leads', 'lead_gen'),
        item('/admin/briefs', 'briefs'),
        item('/admin/reports'),
      ],
    },
  ];
  const lacks: AdminReach = { tiers: ['org'], landing: null, switchesMet: [] };
  const shown = (reach: AdminReach, locked = LOCKED) =>
    sectionsForViewer(sections, reach, PAGES, [], REQUIRED, locked).flatMap((s) =>
      (s.items ?? []).map((i) => i.href)
    );

  it('keeps an item whose locked switch the org lacks, and still hides one whose switch the app hides', () => {
    expect(shown(lacks)).toEqual(['/admin/leads', '/admin/reports']);
    expect(
      lockedNavItemSwitch(item('/admin/leads', 'lead_gen'), lacks, PAGES, [], REQUIRED, LOCKED)
    ).toBe(LOCKED[0]);
    expect(
      lockedNavItemSwitch(item('/admin/briefs', 'briefs'), lacks, PAGES, [], REQUIRED, LOCKED)
    ).toBeNull();
  });

  it('hides it as before when nothing is locked: the default', () => {
    expect(shown(lacks, [])).toEqual(['/admin/reports']);
  });

  it('does not lock an item closed for a reason other than the switch', () => {
    // A viewer who holds no tier at all is not shown a locked item to buy.
    const none: AdminReach = { tiers: [], landing: null };
    expect(shown(none)).toEqual([]);
    expect(
      lockedNavItemSwitch(item('/admin/leads', 'lead_gen'), none, PAGES, [], REQUIRED, LOCKED)
    ).toBeNull();
  });

  it('locks nothing for an org whose switch is met, nor for a platform viewer', () => {
    const has: AdminReach = {
      tiers: ['org'],
      landing: null,
      switchesMet: [
        { tier: 'org', requires: 'lead_gen' },
        { tier: 'org', requires: 'briefs' },
      ],
    };
    expect(
      lockedNavItemSwitch(item('/admin/leads', 'lead_gen'), has, PAGES, [], REQUIRED, LOCKED)
    ).toBeNull();
    expect(
      lockedNavItemSwitch(item('/admin/leads', 'lead_gen'), 'platform', PAGES, [], REQUIRED, LOCKED)
    ).toBeNull();
  });

  describe('rendered', () => {
    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>());
      registerNavSection({ title: 'Leads', items: [item('/admin/leads', 'lead_gen')] });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      __resetNavRegistryForTests();
    });

    it("shows it as a locked button, not a link, opening the app's message and upgrade link", async () => {
      const user = userEvent.setup();
      render(
        <AdminSidebar
          reach={lacks}
          orgTierPages={PAGES}
          pageRequirements={REQUIRED}
          lockedSwitches={LOCKED}
        />
      );
      expect(screen.queryByRole('link', { name: /^leads$/i })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'leads (locked)' }));
      expect(
        await screen.findByText('Lead generation comes with the Growth plan.')
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'How to get Lead generation' })).toHaveAttribute(
        'href',
        '/pricing'
      );
    });

    it('hides it, rendering nothing, when the app hides that switch', () => {
      render(<AdminSidebar reach={lacks} orgTierPages={PAGES} pageRequirements={REQUIRED} />);
      expect(screen.queryByRole('button', { name: /locked/ })).not.toBeInTheDocument();
      expect(screen.queryByText('leads')).not.toBeInTheDocument();
    });
  });
});

/** The URL a fetch was asked for, whatever form it was given in. */
function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

describe('AdminSidebar — the subdomain review count (§140 t-1137)', () => {
  /** The counts endpoint for executions, the review queue's total for subdomains. */
  function routedFetch(total: number) {
    return vi.fn<typeof fetch>(async (input) => {
      const url = urlOf(input);
      if (url.startsWith('/api/v1/admin/subdomains')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [],
            meta: { page: 1, limit: 1, total, totalPages: total },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return countsResponse(ZERO_COUNTS);
    });
  }

  beforeEach(() => pathnameMock.mockReturnValue('/admin/overview'));
  afterEach(() => vi.unstubAllGlobals());

  it('badges Subdomains with how many names await review, for a platform viewer at multi', async () => {
    const fetchSpy = routedFetch(4);
    vi.stubGlobal('fetch', fetchSpy);
    render(<AdminSidebar reach="platform" multiTenant orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const link = screen.getByRole('link', { name: /^Subdomains/ });
    await waitFor(() => expect(link).toHaveTextContent('4'));
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/v1/admin/subdomains?status=HELD_FOR_REVIEW&limit=1',
      expect.objectContaining({ credentials: 'same-origin' })
    );
  });

  it('shows no badge when nothing awaits review', async () => {
    const fetchSpy = routedFetch(0);
    vi.stubGlobal('fetch', fetchSpy);
    render(<AdminSidebar reach="platform" multiTenant orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('link', { name: /^Subdomains/ })).toHaveTextContent(/^Subdomains$/);
  });

  it('does not ask for the count at single, where the item is not shown', () => {
    const fetchSpy = routedFetch(4);
    vi.stubGlobal('fetch', fetchSpy);
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.queryByRole('link', { name: /^Subdomains/ })).toBeNull();
    expect(fetchSpy.mock.calls.map(([url]) => urlOf(url))).not.toContainEqual(
      expect.stringContaining('/api/v1/admin/subdomains')
    );
  });

  it('shows an org viewer Domains, not Subdomains, and does not ask for the count', () => {
    const fetchSpy = routedFetch(4);
    vi.stubGlobal('fetch', fetchSpy);
    render(<AdminSidebar reach={ORG_REACH} multiTenant orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.getByRole('link', { name: /^Domains/ })).toHaveAttribute(
      'href',
      '/admin/domains'
    );
    expect(screen.queryByRole('link', { name: /^Subdomains/ })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the platform-only queue is never asked for an org viewer
  });
});

/**
 * #1390: the sidebar remembers its collapse and the subgroups a person opened,
 * has a "Go to" filter, and is an off-canvas menu on a narrow screen.
 */
describe('AdminSidebar remembers, filters and folds away on a phone (#1390)', () => {
  beforeEach(() => {
    pathnameMock.mockReset();
    pathnameMock.mockReturnValue('/admin/overview');
    routerPush.mockReset();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sidebar = () => <AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />;

  describe('the collapse', () => {
    it('opens expanded with nothing stored, as before', () => {
      render(sidebar());

      expect(screen.getByText('AI Orchestration')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /collapse sidebar/i })).toBeInTheDocument();
    });

    it('is remembered for the next load', async () => {
      const user = userEvent.setup();
      const { unmount } = render(sidebar());

      await user.click(screen.getByRole('button', { name: /collapse sidebar/i }));
      expect(window.localStorage.getItem('sunrise.admin-sidebar.collapsed')).toBe('true');
      unmount();

      render(sidebar());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /expand sidebar/i })).toBeInTheDocument()
      );
      expect(screen.queryByText('AI Orchestration')).not.toBeInTheDocument();
    });

    it('opens expanded when what is stored is not a boolean', async () => {
      window.localStorage.setItem('sunrise.admin-sidebar.collapsed', '"yes"');
      render(sidebar());

      // Give the post-mount storage read its turn, then check it changed nothing.
      await waitFor(() => expect(screen.getByText('AI Orchestration')).toBeInTheDocument());
      expect(screen.getByRole('button', { name: /collapse sidebar/i })).toBeInTheDocument();
    });
  });

  describe('the subgroups', () => {
    it('open on an active child with nothing stored, as before', () => {
      pathnameMock.mockReturnValue('/admin/orchestration/agents');
      render(sidebar());

      expect(screen.getByRole('button', { name: 'Build' })).toHaveAttribute(
        'aria-expanded',
        'true'
      );
      expect(screen.getByRole('button', { name: 'Operate' })).toHaveAttribute(
        'aria-expanded',
        'false'
      );
    });

    it('remember being opened, and being closed, for the next load', async () => {
      pathnameMock.mockReturnValue('/admin/orchestration/agents');
      const user = userEvent.setup();
      const { unmount } = render(sidebar());

      await user.click(screen.getByRole('button', { name: 'Operate' }));
      await user.click(screen.getByRole('button', { name: 'Build' }));
      expect(
        JSON.parse(window.localStorage.getItem('sunrise.admin-sidebar.open-groups') ?? '{}')
      ).toEqual({ Operate: true, Build: false });
      unmount();

      render(sidebar());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Operate' })).toHaveAttribute(
          'aria-expanded',
          'true'
        )
      );
      // Closed by choice, even with its active child on screen.
      expect(screen.getByRole('button', { name: 'Build' })).toHaveAttribute(
        'aria-expanded',
        'false'
      );
    });

    it('ignore stored entries that are not booleans', async () => {
      pathnameMock.mockReturnValue('/admin/orchestration/agents');
      window.localStorage.setItem(
        'sunrise.admin-sidebar.open-groups',
        JSON.stringify({ Build: 'no', Operate: 1 })
      );
      render(sidebar());

      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Build' })).toHaveAttribute(
          'aria-expanded',
          'true'
        )
      );
      expect(screen.getByRole('button', { name: 'Operate' })).toHaveAttribute(
        'aria-expanded',
        'false'
      );
    });
  });

  describe('the Go to filter', () => {
    it('narrows the nav to the pages whose name or description matches', async () => {
      const user = userEvent.setup();
      render(sidebar());

      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'webhook');

      const hrefs = screen.getAllByRole('link').map((el) => el.getAttribute('href'));
      // "Inbound Triggers" matches on its description alone.
      expect(hrefs).toContain('/admin/orchestration/triggers');
      expect(hrefs).not.toContain('/admin/users');
      expect(screen.queryByText('Management')).not.toBeInTheDocument();
      // Its subgroup opens while filtering, though nothing on the page is in it.
      expect(screen.getByRole('button', { name: 'Operate' })).toHaveAttribute(
        'aria-expanded',
        'true'
      );
    });

    it('says so when nothing matches', async () => {
      const user = userEvent.setup();
      render(sidebar());

      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'zzqx');

      expect(screen.getByRole('status')).toHaveTextContent('No pages match “zzqx”');
      expect(screen.queryAllByRole('link', { name: /users/i })).toHaveLength(0);
    });

    it('goes to the first match on Enter', async () => {
      const user = userEvent.setup();
      render(sidebar());

      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'feature flags{Enter}');

      expect(routerPush).toHaveBeenCalledWith('/admin/features');
    });

    it('does nothing on Enter with the filter empty', async () => {
      const user = userEvent.setup();
      render(sidebar());

      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), '{Enter}');

      expect(routerPush).not.toHaveBeenCalled(); // test-review:accept no_arg_called — Enter on an empty filter must not navigate
    });

    it('clears on Escape, showing every section again', async () => {
      const user = userEvent.setup();
      render(sidebar());
      const filter = screen.getByRole('searchbox', { name: 'Go to' });

      await user.type(filter, 'agents');
      expect(screen.queryByText('Management')).not.toBeInTheDocument();
      await user.keyboard('{Escape}');

      expect(filter).toHaveValue('');
      expect(screen.getByText('Management')).toBeInTheDocument();
    });

    it('takes focus on /, but not while the person is typing in a field', async () => {
      const user = userEvent.setup();
      render(
        <>
          <input aria-label="Elsewhere" />
          {sidebar()}
        </>
      );
      const filter = screen.getByRole('searchbox', { name: 'Go to' });

      await user.click(screen.getByRole('textbox', { name: 'Elsewhere' }));
      await user.keyboard('/');
      expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveValue('/');
      expect(filter).not.toHaveFocus();

      await user.click(document.body);
      await user.keyboard('/');
      expect(filter).toHaveFocus();
      expect(filter).toHaveValue('');
    });

    it('is a search icon on the collapsed rail that expands the sidebar and focuses the filter', async () => {
      const user = userEvent.setup();
      render(sidebar());
      await user.click(screen.getByRole('button', { name: /collapse sidebar/i }));
      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Go to' }));

      const filter = await screen.findByRole('searchbox', { name: 'Go to' });
      await waitFor(() => expect(filter).toHaveFocus());
      expect(window.localStorage.getItem('sunrise.admin-sidebar.collapsed')).toBe('false');
    });

    it('is cleared by a page change', async () => {
      const user = userEvent.setup();
      const { rerender } = render(sidebar());
      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'agents');

      pathnameMock.mockReturnValue('/admin/orchestration/agents');
      rerender(sidebar());

      await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Go to' })).toHaveValue(''));
    });
  });

  describe('on a phone', () => {
    const shell = () => (
      <AdminMobileNavProvider>
        <AdminMobileNavButton />
        {sidebar()}
      </AdminMobileNavProvider>
    );

    /** The off-canvas state, read from the classes that place it below `md`. */
    const isOpen = () =>
      !document.getElementById('admin-sidebar')?.className.includes('max-md:invisible');

    it('starts closed, off screen and out of the tab order, with the menu button pointing at it', () => {
      render(shell());

      expect(isOpen()).toBe(false);
      const button = screen.getByRole('button', { name: 'Open navigation' });
      expect(button).toHaveAttribute('aria-controls', 'admin-sidebar');
      expect(button).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('admin-sidebar-backdrop')).not.toBeInTheDocument();
    });

    it('opens from the header button, with labels even when the rail is collapsed', async () => {
      window.localStorage.setItem('sunrise.admin-sidebar.collapsed', 'true');
      const user = userEvent.setup();
      render(shell());
      await waitFor(() => expect(screen.queryByText('AI Orchestration')).not.toBeInTheDocument());

      await user.click(screen.getByRole('button', { name: 'Open navigation' }));

      expect(isOpen()).toBe(true);
      expect(screen.getByRole('button', { name: 'Open navigation' })).toHaveAttribute(
        'aria-expanded',
        'true'
      );
      expect(screen.getByText('AI Orchestration')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar-backdrop')).toBeInTheDocument();
    });

    it('closes on Escape', async () => {
      const user = userEvent.setup();
      render(shell());
      await user.click(screen.getByRole('button', { name: 'Open navigation' }));

      await user.keyboard('{Escape}');

      expect(isOpen()).toBe(false);
    });

    it('clears a filter on the first Escape and closes on the second', async () => {
      const user = userEvent.setup();
      render(shell());
      await user.click(screen.getByRole('button', { name: 'Open navigation' }));
      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'agents');

      await user.keyboard('{Escape}');
      expect(isOpen()).toBe(true);
      expect(screen.getByRole('searchbox', { name: 'Go to' })).toHaveValue('');

      await user.keyboard('{Escape}');
      expect(isOpen()).toBe(false);
    });

    it('closes from its own close button and from the backdrop', async () => {
      const user = userEvent.setup();
      render(shell());

      await user.click(screen.getByRole('button', { name: 'Open navigation' }));
      await user.click(screen.getByRole('button', { name: 'Close navigation' }));
      expect(isOpen()).toBe(false);

      await user.click(screen.getByRole('button', { name: 'Open navigation' }));
      await user.click(screen.getByTestId('admin-sidebar-backdrop'));
      expect(isOpen()).toBe(false);
    });

    it('opens on /, with the filter focused, when the menu is closed on a narrow screen', async () => {
      vi.stubGlobal(
        'matchMedia',
        vi.fn((query: string) => ({ matches: false, media: query }) as MediaQueryList)
      );
      const user = userEvent.setup();
      render(shell());

      await user.keyboard('/');

      expect(isOpen()).toBe(true);
      await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Go to' })).toHaveFocus());
    });

    it('closes and clears on Enter, even when the match is the page already open', async () => {
      pathnameMock.mockReturnValue('/admin/users');
      const user = userEvent.setup();
      render(shell());
      await user.click(screen.getByRole('button', { name: 'Open navigation' }));

      await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'users{Enter}');

      expect(routerPush).toHaveBeenCalledWith('/admin/users');
      expect(isOpen()).toBe(false);
      expect(screen.getByRole('searchbox', { name: 'Go to' })).toHaveValue('');
    });

    it('closes on navigation', async () => {
      const user = userEvent.setup();
      const { rerender } = render(shell());
      await user.click(screen.getByRole('button', { name: 'Open navigation' }));

      pathnameMock.mockReturnValue('/admin/users');
      rerender(shell());

      await waitFor(() => expect(isOpen()).toBe(false));
    });
  });
});

describe('filterNavSections (#1390)', () => {
  const icon = (() => null) as ComponentType<{ className?: string }>;
  const item = (href: string, label: string, description: string) => ({
    href,
    label,
    description,
    icon,
  });
  const sections: NavSection[] = [
    {
      title: 'People',
      items: [
        item('/a/users', 'Users', 'Manage user accounts'),
        item('/a/members', 'Members', 'People in this organisation'),
      ],
    },
    {
      title: 'AI',
      subgroups: [
        { label: 'Build', items: [item('/a/agents', 'Agents', 'Manage AI agents')] },
        { label: 'Run', items: [item('/a/runs', 'Executions', 'Runtime history')] },
      ],
    },
  ];

  it('returns the sections unchanged for a blank query', () => {
    expect(filterNavSections(sections, '   ')).toBe(sections);
  });

  it('matches the label or the description, ignoring case', () => {
    expect(filterNavSections(sections, 'ORGANISATION')).toEqual([
      { title: 'People', items: [sections[0].items![1]], subgroups: undefined },
    ]);
  });

  it('needs every word of the query, in any order', () => {
    const shown = filterNavSections(sections, 'accounts manage');
    expect(shown.flatMap((s) => s.items ?? []).map((i) => i.href)).toEqual(['/a/users']);
  });

  it('keeps only the subgroups with a match, and drops a section left empty', () => {
    expect(filterNavSections(sections, 'agents')).toEqual([
      {
        title: 'AI',
        items: undefined,
        subgroups: [{ label: 'Build', items: [sections[1].subgroups![0].items[0]] }],
      },
    ]);
  });
});

/**
 * #1391: an app regroups the sidebar, core's pages included, without editing
 * it. The arrangement moves pages and never decides who sees them.
 */
describe('arrangeNavSections (#1391)', () => {
  const icon = (() => null) as ComponentType<{ className?: string }>;
  const item = (href: string) => ({ href, label: href, description: '', icon });
  const sections: NavSection[] = [
    { title: 'Overview', items: [item('/a/overview')] },
    { title: 'Management', items: [item('/a/users'), item('/a/members'), item('/a/support')] },
    {
      title: 'AI',
      subgroups: [
        { label: '', items: [item('/a/ai')] },
        { label: 'Build', items: [item('/a/agents'), item('/a/workflows')] },
      ],
    },
  ];
  const hrefsOf = (shown: NavSection[]) =>
    shown.flatMap((s) => [
      ...(s.items ?? []).map((i) => i.href),
      ...(s.subgroups ?? []).flatMap((g) => g.items.map((i) => i.href)),
    ]);

  it('returns the sections unchanged with no arrangement', () => {
    expect(arrangeNavSections(sections, null, 'platform')).toBe(sections);
  });

  it('draws the groups first, in order, then what they left in its own sections', () => {
    const shown = arrangeNavSections(
      sections,
      {
        groups: [
          { title: 'Your organisation', hrefs: ['/a/members', '/a/support'] },
          { title: 'Make', subgroups: [{ label: 'Agents', hrefs: ['/a/agents'] }] },
        ],
      },
      'platform'
    );

    expect(shown.map((s) => s.title)).toEqual([
      'Your organisation',
      'Make',
      'Overview',
      'Management',
      'AI',
    ]);
    expect(shown[0].items?.map((i) => i.href)).toEqual(['/a/members', '/a/support']);
    expect(shown[1].subgroups).toEqual([
      { label: 'Agents', icon: undefined, items: [sections[2].subgroups![1].items[0]] },
    ]);
    expect(shown[3].items?.map((i) => i.href)).toEqual(['/a/users']);
    // The unlabelled subgroup keeps its place; Build keeps what was not moved.
    expect(shown[4].subgroups?.map((g) => [g.label, g.items.map((i) => i.href)])).toEqual([
      ['', ['/a/ai']],
      ['Build', ['/a/workflows']],
    ]);
  });

  it('draws every shown page exactly once, whatever the arrangement names', () => {
    const shown = arrangeNavSections(
      sections,
      {
        groups: [
          { title: 'One', hrefs: ['/a/users', '/a/nope', '/a/users'] },
          {
            title: 'Two',
            hrefs: ['/a/users', '/a/agents'],
            subgroups: [{ label: 'X', hrefs: ['/a/ai'] }],
          },
          { title: 'Empty', hrefs: ['/a/missing'] },
        ],
      },
      'platform'
    );

    expect([...hrefsOf(shown)].sort()).toEqual([...hrefsOf(sections)].sort());
    // A page named twice is drawn where it is first named; a group left empty is not drawn.
    expect(shown.find((s) => s.title === 'One')?.items?.map((i) => i.href)).toEqual(['/a/users']);
    expect(shown.map((s) => s.title)).not.toContain('Empty');
  });

  it('holds every core page exactly once for each viewer, under a real arrangement', () => {
    const allHrefs = hrefsOf(coreNavSections);
    const arrangement = {
      groups: [
        { title: 'Org', hrefs: allHrefs.filter((_, i) => i % 3 === 0) },
        {
          title: 'Staff',
          audience: 'staff' as const,
          hrefs: allHrefs.filter((_, i) => i % 3 === 1),
        },
      ],
    };
    for (const reach of ['platform', ORG_REACH] as const) {
      const visible = sectionsForViewer(coreNavSections, reach, ORG_TIER_ADMIN_PAGES);
      const shown = arrangeNavSections(visible, arrangement, reach);
      const hrefs = hrefsOf(shown);
      expect(new Set(hrefs).size, 'a page drawn twice').toBe(hrefs.length);
      expect([...hrefs].sort()).toEqual([...hrefsOf(visible)].sort());
    }
  });

  it('draws a staff group for a platform viewer only, and never hides its pages', () => {
    const arrangement = {
      groups: [{ title: 'Platform', audience: 'staff' as const, hrefs: ['/a/members'] }],
    };

    const staff = arrangeNavSections(sections, arrangement, 'platform');
    expect(staff[0].title).toBe('Platform');

    const orgAdmin = arrangeNavSections(sections, arrangement, ORG_REACH);
    expect(orgAdmin.map((s) => s.title)).not.toContain('Platform');
    // The page stays, in its own section, for a viewer who may open it.
    expect(orgAdmin.find((s) => s.title === 'Management')?.items?.map((i) => i.href)).toContain(
      '/a/members'
    );
  });

  it('draws a title once: a group named like a section takes its remaining pages after its own', () => {
    const shown = arrangeNavSections(
      sections,
      { groups: [{ title: 'Management', hrefs: ['/a/agents', '/a/support'] }] },
      'platform'
    );

    expect(shown.map((s) => s.title)).toEqual(['Management', 'Overview', 'AI']);
    expect(shown[0].items?.map((i) => i.href)).toEqual([
      '/a/agents',
      '/a/support',
      '/a/users',
      '/a/members',
    ]);
  });

  it('draws an omitted page nowhere, while a page neither placed nor omitted still shows (#1420)', () => {
    const shown = arrangeNavSections(
      sections,
      {
        groups: [{ title: 'Your organisation', hrefs: ['/a/support', '/a/members'] }],
        omit: ['/a/members', '/a/agents'],
      },
      'platform'
    );

    const hrefs = hrefsOf(shown);
    // Omitted: gone from a group that names it and from its own section.
    expect(hrefs).not.toContain('/a/members');
    expect(hrefs).not.toContain('/a/agents');
    // Neither placed nor omitted: still in its own section after the groups.
    expect(shown.find((s) => s.title === 'Management')?.items?.map((i) => i.href)).toEqual([
      '/a/users',
    ]);
    expect([...hrefs].sort()).toEqual(
      hrefsOf(sections)
        .filter((h) => h !== '/a/members' && h !== '/a/agents')
        .sort()
    );
    expect(shown[0].items?.map((i) => i.href)).toEqual(['/a/support']);
  });

  it('changes nothing with an empty omit list', () => {
    const groups = [{ title: 'Your organisation', hrefs: ['/a/support'] }];
    expect(arrangeNavSections(sections, { groups, omit: [] }, 'platform')).toEqual(
      arrangeNavSections(sections, { groups }, 'platform')
    );
  });

  it('draws pinned pages first, untitled, once each, and skips one the viewer cannot see (#1454)', () => {
    const shown = arrangeNavSections(
      sections,
      {
        pinned: ['/a/overview', '/a/nope', '/a/overview'],
        groups: [{ title: 'Your organisation', hrefs: ['/a/overview', '/a/members'] }],
      },
      'platform'
    );

    expect(shown[0]).toEqual({
      title: PINNED_NAV_SECTION_KEY,
      untitled: true,
      items: [sections[0].items![0]],
    });
    // A group that also names it does not draw it again, and its own section,
    // left empty, is dropped.
    expect(shown[1].items?.map((i) => i.href)).toEqual(['/a/members']);
    expect(shown.map((s) => s.title)).not.toContain('Overview');
    const hrefs = hrefsOf(shown);
    expect([...hrefs].sort()).toEqual([...hrefsOf(sections)].sort());
    // Only the pinned section is untitled.
    expect(shown.filter((s) => s.untitled)).toHaveLength(1);
  });

  it('draws a page both pinned and omitted nowhere (#1454)', () => {
    const shown = arrangeNavSections(
      sections,
      { pinned: ['/a/users'], groups: [], omit: ['/a/users'] },
      'platform'
    );
    expect(hrefsOf(shown)).not.toContain('/a/users');
    expect(shown.some((s) => s.untitled)).toBe(false);
  });

  it('changes nothing with an empty pinned list (#1454)', () => {
    const groups = [{ title: 'Your organisation', hrefs: ['/a/support'] }];
    expect(arrangeNavSections(sections, { groups, pinned: [] }, 'platform')).toEqual(
      arrangeNavSections(sections, { groups }, 'platform')
    );
  });

  it('keeps a group’s custom heading', () => {
    const heading = <span>Brand</span>;
    const shown = arrangeNavSections(
      sections,
      { groups: [{ title: 'Brand', titleNode: heading, hrefs: ['/a/users'] }] },
      'platform'
    );
    expect(shown[0].titleNode).toBe(heading);
  });
});

describe('AdminSidebar draws the app’s arrangement (#1391)', () => {
  beforeEach(() => {
    pathnameMock.mockReset();
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  it('puts a core page in the app’s group, ahead of core’s sections, with nothing lost', () => {
    registerNavArrangement({
      groups: [{ title: 'People', hrefs: ['/admin/users', '/admin/orgs'] }],
    });
    const before = render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    const links = screen.getAllByRole('link').map((el) => el.getAttribute('href'));
    before.unmount();

    expect(headings[0]).toBe('People');
    expect(headings.slice(1)).toEqual(['Overview', 'Management', 'AI Orchestration', 'System']);
    // Users and Organisations now come before the Overview dashboard, and once each.
    expect(links.indexOf('/admin/users')).toBeLessThan(links.indexOf('/admin/overview'));
    expect(links.filter((href) => href === '/admin/users')).toHaveLength(1);
    expect(links.filter((href) => href === '/admin/orgs')).toHaveLength(1);
  });

  it('leaves an omitted core page out of the sidebar and Go to (#1420)', async () => {
    const user = userEvent.setup();
    registerNavArrangement({ groups: [], omit: ['/admin/users'] });
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const links = () => screen.queryAllByRole('link').map((el) => el.getAttribute('href'));
    expect(links()).not.toContain('/admin/users');
    // Core's other pages still show in their own sections.
    expect(links()).toContain('/admin/orgs');

    // Users' own description: Go to would offer it, were it not omitted.
    const goTo = screen.getByRole('searchbox', { name: 'Go to' });
    await user.type(goTo, 'manage user accounts');
    expect(links()).not.toContain('/admin/users');

    // The filter itself still works: a page not omitted is found by its name.
    await user.clear(goTo);
    await user.type(goTo, 'organisations');
    expect(links()).toContain('/admin/orgs');
  });

  it('draws a pinned page above every heading, with no heading of its own (#1454)', async () => {
    const user = userEvent.setup();
    registerNavArrangement({
      pinned: ['/admin/overview'],
      groups: [{ title: 'People', hrefs: ['/admin/users'] }],
    });
    const { container } = render(
      <AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />
    );

    // The pinned page is the nav's first link, before the first heading.
    const nav = container.querySelector('nav')!;
    const firstLink = nav.querySelector('a');
    const firstHeading = nav.querySelector('h3');
    expect(firstLink?.getAttribute('href')).toBe('/admin/overview');
    expect(
      firstLink!.compareDocumentPosition(firstHeading!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // No heading is drawn for it: not its key, and not the section it came from.
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(['People', 'Management', 'AI Orchestration', 'System']);
    expect(headings.join(' ')).not.toContain(PINNED_NAV_SECTION_KEY);

    // Go to still finds it, still with no heading over it.
    await user.type(screen.getByRole('searchbox', { name: 'Go to' }), 'dashboard');
    expect(nav.querySelector('a')?.getAttribute('href')).toBe('/admin/overview');
    expect(screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent)).not.toContain(
      PINNED_NAV_SECTION_KEY
    );
  });

  it('is the sidebar as before with nothing set', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Overview',
      'Management',
      'AI Orchestration',
      'System',
    ]);
  });
});

describe('AdminSidebar — the way back at its foot (#1455)', () => {
  beforeEach(() => {
    pathnameMock.mockReset();
    pathnameMock.mockReturnValue('/admin/overview');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(countsResponse(ZERO_COUNTS)));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetNavRegistryForTests();
  });

  const backLink = () => screen.queryByRole('link', { name: /^Back to/ });

  it('reads as the platform’s own with no label set', () => {
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(backLink()).toHaveTextContent('Back to Dashboard');
  });

  it('names the app’s destination, and keeps the platform’s for null, from the viewer it is given', () => {
    const label = vi.fn(({ platform, multiTenant }: { platform: boolean; multiTenant: boolean }) =>
      multiTenant && !platform ? 'workspace' : null
    );
    registerNavBackLabel(label);

    const org = render(
      <AdminSidebar reach={ORG_REACH} orgTierPages={ORG_TIER_ADMIN_PAGES} multiTenant />
    );
    expect(label).toHaveBeenLastCalledWith({ platform: false, multiTenant: true });
    expect(backLink()).toHaveTextContent('Back to workspace');
    expect(backLink()).toHaveAttribute('href', AUTH_LANDING_ROUTE);
    org.unmount();

    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} multiTenant />);
    expect(label).toHaveBeenLastCalledWith({ platform: true, multiTenant: true });
    expect(backLink()).toHaveTextContent('Back to Dashboard');
  });

  it('draws no way back when the label says false, expanded or collapsed', async () => {
    const user = userEvent.setup();
    registerNavBackLabel(() => false);
    render(<AdminSidebar reach="platform" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const toLanding = () =>
      screen.queryAllByRole('link').filter((el) => el.getAttribute('href') === AUTH_LANDING_ROUTE);
    expect(backLink()).toBeNull();
    expect(toLanding()).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: /collapse sidebar/i }));
    expect(toLanding()).toHaveLength(0);
  });
});
