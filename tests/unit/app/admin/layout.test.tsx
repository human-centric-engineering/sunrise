// @vitest-environment happy-dom

/**
 * Admin Layout Auth Boundary Tests
 *
 * `app/admin/layout.tsx` is the single auth gate for every route under
 * `app/admin/**`. Testing it once here covers the auth boundary for all
 * admin RSC pages — see `.context/testing/decisions.md` ("Admin RSC pages")
 * for why the pages themselves are not unit-tested.
 *
 * Branches covered:
 * - No session → redirect('/login')
 * - Authenticated non-admin → redirect(AUTH_LANDING_ROUTE)
 * - Authenticated admin → renders children
 * - Shared settings read-only outside the install org at `multi` (§107
 *   t-753) — the layout reads it once and every page below asks its provider
 * - A registered app authorization policy decides instead — the third
 *   chokepoint. The three tests above run on Sunrise's default policy and are
 *   unchanged by the seam landing, which is the behaviour-neutrality evidence
 *   for the admin tree; the two below prove the seam is not decoration.
 * - Admin tiers (§111 t-810): an org OWNER/ADMIN at `multi` opens a page
 *   listed as org-tier and no other, with the page taken from the proxy's
 *   pathname header. The roster ships empty, so these run on a fixture roster
 *   — and one case runs on the empty one, which is what ships.
 * - A fork's own page (t-817): listed in `lib/app/admin-tier.ts`, it opens
 *   here on the real roster, with nothing but the layout's own read to run
 *   the fork's init. The real `<AdminTierGate>` renders inside, judging by the
 *   list the layout handed it, so the content showing is the proof that both
 *   halves agree.
 *
 * @see app/admin/layout.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

import AdminLayout from '@/app/admin/layout';
import { createMockSession } from '@/tests/types/mocks';
import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';
import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import { env } from '@/lib/env';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const nav = vi.hoisted(() => ({ pathname: '/admin/overview', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  }),
  useSearchParams: () => ({ get: () => null }),
  usePathname: () => nav.pathname,
  useRouter: () => ({ replace: nav.replace }),
}));

// The org-tier page roster ships empty; a test names the pages it marks.
const roster = vi.hoisted(() => ({ pages: [] as string[] | null }));
vi.mock('@/lib/auth/org-tier-admin-pages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/org-tier-admin-pages')>();
  return {
    ...actual,
    // `null` reads the real roster, core's and the fork's below (t-817).
    orgTierAdminPages: () => roster.pages ?? actual.orgTierAdminPages(),
  };
});

// The fork's page scaffold, standing in for a filled lib/app/admin-tier.ts.
const fork = vi.hoisted(() => ({ init: (): void => {} }));
vi.mock('@/lib/app/admin-tier', () => ({
  initAppOrgTierAdminPages: () => fork.init(),
}));

vi.mock('@/lib/auth/utils', () => ({
  getServerSession: vi.fn(),
}));

// How the app charges for AI use (§144 t-1223). Left unset, the real answer
// stands (null, the shipped state); a test sets one to stand in for an app that chose.
const aiChargingChoice = vi.hoisted(() => ({ value: undefined as object | null | undefined }));
vi.mock('@/lib/billing/plans', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/plans')>();
  return {
    ...actual,
    aiCharging: () =>
      aiChargingChoice.value === undefined ? actual.aiCharging() : aiChargingChoice.value,
  };
});

// The memberships the layout reads: the entered org's (role, org status) and
// the install org's before offering a switch. One row shape serves both.
interface MembershipRow {
  orgId: string;
  role: string;
  org: { status: string };
}
const membership = vi.hoisted((): { row: MembershipRow | null } => ({
  row: { orgId: 'install', role: 'OWNER', org: { status: 'ACTIVE' } },
}));
// The org's open support grant (§121 t-824), and whether it ever granted one.
const support = vi.hoisted(() => ({
  open: null as { id: string; level: string; expiresAt: Date } | null,
  pastGrants: [] as { id: string }[],
}));
// The entered org's stored entitlement switches (§135 t-1034).
const switches = vi.hoisted(() => ({ on: [] as string[] }));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    orgMembership: { findUnique: vi.fn(() => Promise.resolve(membership.row)) },
    // The org the header names at `multi` (t-813): the entered org's row.
    org: {
      findUnique: vi.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve({
          id: where.id,
          name: `Org ${where.id}`,
          supportGrants: support.pastGrants,
          settings: { entitlements: { on: switches.on, off: [] } },
        })
      ),
    },
    orgSupportGrant: { findFirst: vi.fn(() => Promise.resolve(support.open)) },
    // The switch route's support.enter row: present once a grant was entered.
    aiAdminAuditLog: {
      findFirst: vi.fn(() => Promise.resolve(support.pastGrants.length ? { id: 'audit-1' } : null)),
    },
  },
}));

vi.mock('@/components/admin/admin-sidebar', () => ({
  AdminSidebar: ({
    reach,
    multiTenant,
    orgTierPages,
    namedTierPages = [],
    everyViewerPages = [],
    aiChargingEnabled,
  }: {
    reach: 'platform' | { tiers: readonly string[]; landing: string | null };
    multiTenant?: boolean;
    aiChargingEnabled?: boolean;
    orgTierPages: readonly string[];
    namedTierPages?: readonly { pattern: string; tier: string }[];
    everyViewerPages?: readonly string[];
  }) => (
    <div
      data-testid="admin-sidebar"
      // 'platform', or the tiers the policy admitted this viewer to: 'org'
      // for an org admin, a named tier's name for its holder (t-999).
      data-viewer-tier={reach === 'platform' ? 'platform' : reach.tiers.join(' ')}
      data-landing={reach === 'platform' ? '' : (reach.landing ?? '')}
      data-multi-tenant={String(!!multiTenant)}
      data-ai-charging-enabled={String(aiChargingEnabled)}
      data-org-tier-pages={orgTierPages.join(' ')}
      data-named-tier-pages={namedTierPages.map((p) => `${p.pattern}=${p.tier}`).join(' ')}
      data-every-viewer-pages={everyViewerPages.join(' ')}
    />
  ),
}));

// The config-health strip fetches a platform-only route on mount (#865). The
// layout's job is only whether to mount it; its rendering is its own test's.
vi.mock('@/components/admin/config-health-global-banner', () => ({
  ConfigHealthGlobalBanner: () => <div data-testid="config-health-global-banner" />,
}));

vi.mock('@/components/admin/admin-header', () => ({
  AdminHeader: ({
    orgName,
    orgTierPages,
    actionsInBand,
  }: {
    orgName?: string;
    orgTierPages: string[];
    actionsInBand?: boolean;
  }) => (
    <div
      data-testid="admin-header"
      data-org-name={orgName ?? ''}
      data-org-tier-pages={orgTierPages.join(' ')}
      data-actions-in-band={String(!!actionsInBand)}
    />
  ),
}));

// The fork's admin band (t-1152). `filled: false` is the scaffold as it
// ships, pinned in tests/unit/components/brand/admin-band.test.tsx; a test
// fills it, and sets the switch, to stand in for a fork that has.
// `carries` is `unknown` so a case can hand over what a client module's export
// would be: a reference, not a boolean.
const band = vi.hoisted((): { filled: boolean; carries: unknown } => ({
  filled: false,
  carries: false,
}));
vi.mock('@/components/brand/admin-band', () => ({
  AdminBand: ({ orgName, orgTierPages }: { orgName?: string; orgTierPages: string[] }) =>
    band.filled ? (
      <div
        data-testid="admin-band"
        data-org-name={orgName ?? ''}
        data-org-tier-pages={orgTierPages.join(' ')}
      />
    ) : null,
  get adminBandCarriesHeaderActions() {
    return band.carries;
  },
}));

// The app's admin banners (#1360). Empty is the list as it ships, pinned in
// tests/unit/lib/app/defaults.test.ts; a test fills it to stand in for an app
// that has.
const appBanners = vi.hoisted(() => ({
  list: [] as { id: string; render: () => unknown }[],
}));
vi.mock('@/lib/app/admin-banners', () => ({
  get appAdminBanners() {
    return appBanners.list;
  },
}));

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getServerSession } from '@/lib/auth/utils';
import {
  ADMIN_PATHNAME_HEADER,
  closeCoreOrgTierSection,
  registerAdminTier,
  registerEveryViewerAdminPage,
  registerOrgTierAdminPage,
} from '@/lib/auth/admin-tier';
import { __resetAppOrgTierAdminPagesForTests } from '@/lib/auth/org-tier-admin-pages';
import {
  __resetEntitlementRegistryForTests,
  registerEntitlementSwitch,
} from '@/lib/tenancy/entitlements';
import {
  DEFAULT_AUTHORIZATION_POLICY,
  registerAuthorizationPolicy,
  __resetAuthorizationPolicyForTests,
} from '@/lib/auth/authorization';

// Every suite starts with the band as it ships: empty, switch off.
afterEach(() => {
  band.filled = false;
  band.carries = false;
  appBanners.list = [];
});

describe('AdminLayout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
  });

  it('redirects unauthenticated visitors to /login', async () => {
    // Arrange
    vi.mocked(getServerSession).mockResolvedValue(null);

    // Act + Assert — redirect() throws in our mock to halt the RSC
    await expect(AdminLayout({ children: <div>protected</div> })).rejects.toThrow(
      'NEXT_REDIRECT:/login'
    );
    expect(redirect).toHaveBeenCalledWith('/login');
    expect(redirect).toHaveBeenCalledTimes(1);
  });

  it('redirects authenticated non-admin users to the auth landing route', async () => {
    // Arrange
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'USER' } }));

    // Act + Assert
    await expect(AdminLayout({ children: <div>protected</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
    expect(redirect).toHaveBeenCalledWith(AUTH_LANDING_ROUTE);
    expect(redirect).not.toHaveBeenCalledWith('/login');
  });

  it('renders children for authenticated admin users', async () => {
    // Arrange
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'ADMIN' } }));

    // Act
    const tree = await AdminLayout({
      children: <div data-testid="admin-content">protected</div>,
    });
    render(tree);

    // Assert — no redirect occurred; admin chrome and children are rendered
    expect(redirect).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
    expect(screen.getByTestId('admin-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('admin-header')).toBeInTheDocument();
    expect(screen.getByTestId('admin-content')).toBeInTheDocument();
  });
});

describe('AdminLayout tells the sidebar whether AI use is charged (§144 t-1223)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'ADMIN' } }));
  });

  afterEach(() => {
    aiChargingChoice.value = undefined;
  });

  it('says it is not when the app has not chosen a way to charge, as Sunrise ships', async () => {
    render(await AdminLayout({ children: <div>page</div> }));

    expect(screen.getByTestId('admin-sidebar')).toHaveAttribute(
      'data-ai-charging-enabled',
      'false'
    );
  });

  it('says it is not when the app answers null', async () => {
    aiChargingChoice.value = null;

    render(await AdminLayout({ children: <div>page</div> }));

    expect(screen.getByTestId('admin-sidebar')).toHaveAttribute(
      'data-ai-charging-enabled',
      'false'
    );
  });

  it('says it is when the app has chosen a way to charge', async () => {
    aiChargingChoice.value = { way: 'prepaid_unit' };

    render(await AdminLayout({ children: <div>page</div> }));

    expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-ai-charging-enabled', 'true');
  });
});

describe('AdminLayout renders the fork admin band (t-1152)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'ADMIN' } }));
  });

  it('adds nothing above the sidebar when the band is empty, and the header keeps its actions', async () => {
    const { container } = render(await AdminLayout({ children: <div>page</div> }));

    expect(screen.queryByTestId('admin-band')).not.toBeInTheDocument();
    // The shell's only child is the sidebar-and-page row.
    const shell = container.firstElementChild;
    expect(shell?.children).toHaveLength(1);
    expect(shell?.firstElementChild).toContainElement(screen.getByTestId('admin-sidebar'));
    expect(screen.getByTestId('admin-header')).toHaveAttribute('data-actions-in-band', 'false');
  });

  it('renders a filled band above the sidebar and the page, full width', async () => {
    band.filled = true;
    const { container } = render(await AdminLayout({ children: <div>page</div> }));

    const shell = container.firstElementChild;
    const bandEl = screen.getByTestId('admin-band');
    expect(shell?.firstElementChild).toBe(bandEl);
    expect(bandEl).not.toContainElement(screen.getByTestId('admin-sidebar'));
    expect(shell?.children[1]).toContainElement(screen.getByTestId('admin-sidebar'));
    // The band is handed the same org-tier list the header is.
    expect(bandEl.getAttribute('data-org-tier-pages')).toBe(
      screen.getByTestId('admin-header').getAttribute('data-org-tier-pages')
    );
  });

  it('tells the header to leave out its actions when the band carries them', async () => {
    band.filled = true;
    band.carries = true;
    render(await AdminLayout({ children: <div>page</div> }));

    expect(screen.getByTestId('admin-header')).toHaveAttribute('data-actions-in-band', 'true');
  });

  it('keeps the header actions when the switch is anything but true, as from a client module', async () => {
    band.filled = true;
    band.carries = { $$typeof: Symbol.for('react.client.reference') };
    render(await AdminLayout({ children: <div>page</div> }));

    expect(screen.getByTestId('admin-header')).toHaveAttribute('data-actions-in-band', 'false');
  });
});

describe('AdminLayout renders the app admin banners (#1360)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'ADMIN' } }));
  });

  /** The page column's children, by test id or tag, from the header down. */
  function pageColumnFromHeader(): string[] {
    const column = screen.getByTestId('admin-header').parentElement;
    return [...(column?.children ?? [])].map(
      (el) => el.getAttribute('data-testid') ?? el.tagName.toLowerCase()
    );
  }

  it('adds nothing to the page column with the list as it ships: empty', async () => {
    render(await AdminLayout({ children: <div>page</div> }));

    expect(pageColumnFromHeader()).toEqual([
      'admin-header',
      'config-health-global-banner',
      // InFlightExecutionBanner renders nothing until it has polled.
      'main',
    ]);
  });

  it('draws each banner, in order, under the header and above config health', async () => {
    appBanners.list = [
      { id: 'trial', render: () => <div data-testid="app-banner-trial">Trial</div> },
      {
        id: 'overdue',
        render: () => Promise.resolve(<div data-testid="app-banner-overdue">Overdue</div>),
      },
    ];
    render(await AdminLayout({ children: <div>page</div> }));

    expect(pageColumnFromHeader()).toEqual([
      'admin-header',
      'app-banner-trial',
      'app-banner-overdue',
      'config-health-global-banner',
      'main',
    ]);
  });

  it('leaves out a banner that throws, and still renders the page and the other banners', async () => {
    appBanners.list = [
      {
        id: 'broken',
        render: () => {
          throw new Error('subscription row missing');
        },
      },
      { id: 'fine', render: () => <div data-testid="app-banner-fine">Fine</div> },
    ];
    render(await AdminLayout({ children: <div data-testid="admin-content">page</div> }));

    expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    expect(screen.getByTestId('app-banner-fine')).toBeInTheDocument();
    expect(pageColumnFromHeader()).toEqual([
      'admin-header',
      'app-banner-fine',
      'config-health-global-banner',
      'main',
    ]);
  });

  it('runs no banner for a viewer the layout turns away', async () => {
    const renderBanner = vi.fn(() => <div>Trial</div>);
    appBanners.list = [{ id: 'trial', render: renderBanner }];
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'USER' } }));

    await expect(AdminLayout({ children: <div>page</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
    expect(renderBanner).not.toHaveBeenCalled();
  });
});

describe('AdminLayout defers to a registered authorization policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
  });

  afterEach(() => {
    __resetAuthorizationPolicyForTests();
  });

  it('lets a non-admin into the admin tree when the policy admits them', async () => {
    // The #366 case, at the shell rather than at the API: a fork's org-admin
    // tier reaches the admin console without an edit to this file or to the 262
    // routes underneath it. Under the default policy this same session is the
    // redirect asserted above.
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: (viewer) => Promise.resolve(viewer.userId === 'org-admin'),
    });
    vi.mocked(getServerSession).mockResolvedValue(
      createMockSession({ user: { id: 'org-admin', role: 'USER' } })
    );

    render(await AdminLayout({ children: <div data-testid="admin-content">protected</div> }));

    expect(redirect).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
    expect(screen.getByTestId('admin-content')).toBeInTheDocument();
  });

  it('turns a platform admin away when the policy refuses them', async () => {
    registerAuthorizationPolicy({
      ...DEFAULT_AUTHORIZATION_POLICY,
      canAdminister: () => Promise.resolve(false),
    });
    vi.mocked(getServerSession).mockResolvedValue(createMockSession({ user: { role: 'ADMIN' } }));

    await expect(AdminLayout({ children: <div>protected</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
  });
});

describe('AdminLayout tells every page whether shared settings are read-only (§107 t-753)', () => {
  function Probe() {
    return <p data-testid="probe">{useSharedSettingsReadOnly() ? 'read-only' : 'editable'}</p>;
  }

  async function renderedFor(mode: 'single' | 'multi', activeOrgId: string): Promise<string> {
    const previous = env.TENANCY_MODE;
    env.TENANCY_MODE = mode;
    try {
      const admin = createMockSession({ user: { role: 'ADMIN' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...admin,
        session: { ...admin.session, activeOrgId },
      });
      const { unmount } = render(await AdminLayout({ children: <Probe /> }));
      const text = screen.getByTestId('probe').textContent ?? '';
      unmount();
      return text;
    } finally {
      env.TENANCY_MODE = previous;
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
  });

  it('is read-only in a customer org at multi, to an org admin on an org-tier page', async () => {
    // A platform admin is not shown a platform page there at all: outside
    // the install org they are presented as their org role (t-1032). Whoever
    // the console does admit in a customer org reads shared settings as fixed.
    const CUSTOMER = 'cmorg00000000000customer';
    const previous = env.TENANCY_MODE;
    env.TENANCY_MODE = 'multi';
    roster.pages = ['/admin'];
    membership.row = { orgId: CUSTOMER, role: 'ADMIN', org: { status: 'ACTIVE' } };
    vi.mocked(headers).mockResolvedValue(new Headers({ [ADMIN_PATHNAME_HEADER]: '/admin' }));
    const previousPath = nav.pathname;
    nav.pathname = '/admin';
    try {
      const orgAdmin = createMockSession({ user: { role: 'USER' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...orgAdmin,
        session: { ...orgAdmin.session, activeOrgId: CUSTOMER },
      });
      render(await AdminLayout({ children: <Probe /> }));
      expect(screen.getByTestId('probe')).toHaveTextContent('read-only');
    } finally {
      env.TENANCY_MODE = previous;
      roster.pages = [];
      nav.pathname = previousPath;
      membership.row = { orgId: 'install', role: 'OWNER', org: { status: 'ACTIVE' } };
      vi.mocked(headers).mockResolvedValue(new Headers());
    }
  });

  it('is editable in the install org at multi, and in any org at single', async () => {
    expect(await renderedFor('multi', INSTALL_ORG_ID)).toBe('editable');
    expect(await renderedFor('single', 'cmorg00000000000customer')).toBe('editable');
  });
});

describe('AdminLayout admits an org admin to org-tier pages only (§111 t-810)', () => {
  const CUSTOMER = 'cmorg00000000000customer';
  const ORG_PAGE = '/admin/orchestration/agents';
  let previousMode: typeof env.TENANCY_MODE;

  /** Load `path` fresh: the proxy's header, and the router's pathname, agree. */
  function onPage(path: string | null) {
    nav.pathname = path ?? '/admin';
    vi.mocked(headers).mockResolvedValue(
      new Headers(path ? { [ADMIN_PATHNAME_HEADER]: path } : {})
    );
  }

  /** A platform USER acting in the customer org, with `role` there. */
  function actingAs(role: string, activeOrgId = CUSTOMER) {
    membership.row = { orgId: activeOrgId, role, org: { status: 'ACTIVE' } };
    const user = createMockSession({ user: { role: 'USER' } });
    vi.mocked(getServerSession).mockResolvedValue({
      ...user,
      session: { ...user.session, activeOrgId },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __resetAuthorizationPolicyForTests();
    previousMode = env.TENANCY_MODE;
    env.TENANCY_MODE = 'multi';
    roster.pages = [ORG_PAGE];
  });

  afterEach(() => {
    env.TENANCY_MODE = previousMode;
    roster.pages = [];
    membership.row = { orgId: 'install', role: 'OWNER', org: { status: 'ACTIVE' } };
    support.open = null;
    support.pastGrants = [];
    vi.mocked(headers).mockReset();
  });

  describe('a platform admin who is a member of the customer org (t-1032)', () => {
    function memberAdmin(role: string) {
      membership.row = { orgId: CUSTOMER, role, org: { status: 'ACTIVE' } };
      const admin = createMockSession({ user: { role: 'ADMIN' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...admin,
        session: { ...admin.session, activeOrgId: CUSTOMER },
      });
    }

    it('opens an org-tier page as an org viewer, under a banner with the way back', async () => {
      memberAdmin('ADMIN');
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div data-testid="admin-content">agents</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'org');
      expect(screen.getByRole('status')).toHaveTextContent(
        `You are working in Org ${CUSTOMER} as an admin`
      );
      expect(screen.getByRole('button', { name: 'Switch to Org install' })).toBeInTheDocument();
    });

    it('refuses a platform page there', async () => {
      memberAdmin('OWNER');
      onPage('/admin/settings');

      await expect(AdminLayout({ children: <div>settings</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('shows no banner to the org’s own admin', async () => {
      actingAs('ADMIN');
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div data-testid="admin-content">agents</div> }));

      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });
  });

  describe('a support session (§121 t-824)', () => {
    /** A platform admin, not a member of the customer org, acting in it. */
    function supporting() {
      membership.row = null;
      const admin = createMockSession({ user: { role: 'ADMIN' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...admin,
        session: { ...admin.session, activeOrgId: CUSTOMER },
      });
    }

    it('opens an org-tier page as an org viewer, under a banner naming the org and level', async () => {
      supporting();
      support.open = {
        id: 'grant-1',
        level: 'READ_ONLY',
        expiresAt: new Date(Date.now() + 7_200_000),
      };
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div data-testid="admin-content">agents</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'org');
      const banner = screen.getByRole('status');
      expect(banner).toHaveTextContent(`Support session in Org ${CUSTOMER}`);
      expect(banner).toHaveTextContent('Read-only access');
      expect(banner).toHaveTextContent(/1h 59m left|2h left/);
      expect(screen.getByRole('button', { name: 'End support session' })).toBeInTheDocument();
    });

    it('refuses a platform page while supporting', async () => {
      supporting();
      support.open = { id: 'grant-1', level: 'ADMIN', expiresAt: new Date(Date.now() + 60_000) };
      onPage('/admin/users');

      await expect(AdminLayout({ children: <div>users</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('says the session ended once the grant has, with the same way back', async () => {
      supporting();
      support.pastGrants = [{ id: 'grant-1' }];
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div>agents</div> }));

      expect(screen.getByRole('status')).toHaveTextContent(
        `Your support session in Org ${CUSTOMER} has ended`
      );
      expect(screen.getByRole('button', { name: 'End support session' })).toBeInTheDocument();
    });

    it('shows no banner to the org’s own admin', async () => {
      actingAs('ADMIN');
      support.pastGrants = [{ id: 'grant-1' }];
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div>agents</div> }));

      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });
  });

  it.each(['OWNER', 'ADMIN'])(
    'opens an org-tier page to an org %s, as an org viewer',
    async (role) => {
      actingAs(role);
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div data-testid="admin-content">agents</div> }));

      expect(redirect).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'org');
      // t-813: the header names the org being acted in, and the sidebar is told the mode.
      expect(screen.getByTestId('admin-header')).toHaveAttribute(
        'data-org-name',
        `Org ${CUSTOMER}`
      );
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-multi-tenant', 'true');
      // #865: the config-health route is platform-only, so its strip is not mounted.
      expect(screen.queryByTestId('config-health-global-banner')).not.toBeInTheDocument();
    }
  );

  it.each([
    ['a page not on the roster', '/admin/users'],
    ['Organisations, which stays the platform’s (t-813)', '/admin/orgs'],
    ['an organisation’s detail page', '/admin/orgs/cmorg00000000000customer'],
    ['a page below an org-tier page, which a pattern does not cover', `${ORG_PAGE}/new`],
    ['no pathname header at all', null],
  ])('refuses the same org OWNER %s', async (_label, path) => {
    actingAs('OWNER');
    onPage(path);

    await expect(AdminLayout({ children: <div>platform</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
  });

  it('refuses every page with the roster as it ships: empty', async () => {
    roster.pages = [];
    actingAs('OWNER');
    onPage(ORG_PAGE);

    await expect(AdminLayout({ children: <div>agents</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
  });

  it('refuses a MEMBER of the org on an org-tier page', async () => {
    actingAs('MEMBER');
    onPage(ORG_PAGE);

    await expect(AdminLayout({ children: <div>agents</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
  });

  describe('the access explainer, open to every admin viewer (t-1091)', () => {
    it.each(['OWNER', 'ADMIN'])('opens to an org %s, under the real gate', async (role) => {
      actingAs(role);
      onPage('/admin/access');

      render(await AdminLayout({ children: <div data-testid="admin-content">access</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });

    it('opens to a platform admin', async () => {
      const admin = createMockSession({ user: { role: 'ADMIN' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...admin,
        session: { ...admin.session, activeOrgId: INSTALL_ORG_ID },
      });
      onPage('/admin/access');

      render(await AdminLayout({ children: <div data-testid="admin-content">access</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });

    it('turns a MEMBER of the org away', async () => {
      actingAs('MEMBER');
      onPage('/admin/access');

      await expect(AdminLayout({ children: <div>access</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('sends a signed-out visitor to sign in', async () => {
      vi.mocked(getServerSession).mockResolvedValue(null);
      onPage('/admin/access');

      await expect(AdminLayout({ children: <div>access</div> })).rejects.toThrow(
        'NEXT_REDIRECT:/login'
      );
    });
  });

  it('refuses an org OWNER at single, where nothing isolates the org’s rows', async () => {
    env.TENANCY_MODE = 'single';
    actingAs('OWNER');
    onPage(ORG_PAGE);

    await expect(AdminLayout({ children: <div>agents</div> })).rejects.toThrow(
      `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
    );
  });

  it('gives a platform admin every page as a platform viewer, roster or not', async () => {
    const admin = createMockSession({ user: { role: 'ADMIN' } });
    vi.mocked(getServerSession).mockResolvedValue({
      ...admin,
      session: { ...admin.session, activeOrgId: INSTALL_ORG_ID },
    });
    onPage('/admin/users');

    render(await AdminLayout({ children: <div data-testid="admin-content">users</div> }));

    expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'platform');
    // #865: a platform admin gets the config-health strip on every page.
    expect(screen.getByTestId('config-health-global-banner')).toBeInTheDocument();
  });

  it('hands a filled band the org being acted in (t-1152)', async () => {
    band.filled = true;
    actingAs('OWNER');
    onPage(ORG_PAGE);

    render(await AdminLayout({ children: <div>agents</div> }));

    expect(screen.getByTestId('admin-band')).toHaveAttribute('data-org-name', `Org ${CUSTOMER}`);
  });

  it('names no org and hides the multi-only nav at single (t-813)', async () => {
    env.TENANCY_MODE = 'single';
    const admin = createMockSession({ user: { role: 'ADMIN' } });
    vi.mocked(getServerSession).mockResolvedValue({
      ...admin,
      session: { ...admin.session, activeOrgId: INSTALL_ORG_ID },
    });
    onPage('/admin/users');

    render(await AdminLayout({ children: <div>users</div> }));

    expect(screen.getByTestId('admin-header')).toHaveAttribute('data-org-name', '');
    expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-multi-tenant', 'false');
  });

  describe('a page the fork declares for a named tier (t-999)', () => {
    const DESIGNS = '/admin/designs';
    const DESIGN = '/admin/designs/[id]';
    /** The fork's stand-in for its access rows: every MEMBER here holds the tier. */
    const holds = vi.fn((viewer: { orgRole?: string | null }) => viewer.orgRole === 'MEMBER');

    beforeEach(() => {
      roster.pages = null; // the real roster: core's, then the fork's
      __resetAppOrgTierAdminPagesForTests();
      holds.mockClear();
      fork.init = () => {
        registerAdminTier('page_designs', { holds, landing: DESIGNS });
        registerOrgTierAdminPage(DESIGNS, { tier: 'page_designs' });
        registerOrgTierAdminPage(DESIGN, { tier: 'page_designs' });
        // An org page beside the named [id] pattern, which names its URL too.
        registerOrgTierAdminPage('/admin/designs/settings');
      };
    });

    afterEach(() => {
      fork.init = () => {};
      __resetAppOrgTierAdminPagesForTests();
    });

    it('opens to a holder, who reaches their tier alone, under the real gate', async () => {
      actingAs('MEMBER');
      onPage('/admin/designs/d1');

      render(await AdminLayout({ children: <div data-testid="admin-content">design</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      const sidebar = screen.getByTestId('admin-sidebar');
      expect(sidebar).toHaveAttribute('data-viewer-tier', 'page_designs');
      expect(sidebar).toHaveAttribute('data-landing', DESIGNS);
      expect(sidebar.getAttribute('data-named-tier-pages')?.split(' ')).toEqual([
        `${DESIGNS}=page_designs`,
        `${DESIGN}=page_designs`,
      ]);
      // The page shows one org's rows, so the header names the org on it.
      expect(
        screen.getByTestId('admin-header').getAttribute('data-org-tier-pages')?.split(' ')
      ).toContain(DESIGN);
    });

    it.each([
      ['an org page beside its [id] pattern', '/admin/designs/settings'],
      ['a core org-tier page', '/admin/orchestration/agents'],
      ['Members', '/admin/members'],
      ['a platform page', '/admin/users'],
    ])('refuses a holder %s', async (_l, path) => {
      actingAs('MEMBER');
      onPage(path);

      await expect(AdminLayout({ children: <div>page</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('opens the access explainer to a holder, who holds no org tier (t-1091)', async () => {
      actingAs('MEMBER');
      onPage('/admin/access');

      render(await AdminLayout({ children: <div data-testid="admin-content">access</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute(
        'data-viewer-tier',
        'page_designs'
      );
    });

    it('lets a holder through /admin, which sends them to their landing', async () => {
      actingAs('MEMBER');
      onPage('/admin');

      render(await AdminLayout({ children: <div data-testid="admin-content">index</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });

    it('opens the tier’s page to an org OWNER without asking holds(), as the owner ruled', async () => {
      actingAs('OWNER');
      onPage('/admin/designs/d1');

      render(await AdminLayout({ children: <div data-testid="admin-content">design</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute(
        'data-viewer-tier',
        'org page_designs'
      );
      expect(holds).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the ruling: an org admin is not a holder to ask about;
    });

    it('refuses a MEMBER the fork says holds nothing', async () => {
      holds.mockReturnValue(false);
      actingAs('MEMBER');
      onPage('/admin/designs/d1');

      await expect(AdminLayout({ children: <div>design</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
      expect(holds).toHaveBeenCalled();
      holds.mockImplementation((viewer) => viewer.orgRole === 'MEMBER');
    });
  });

  describe('a page the fork opens to every admin viewer (#1456)', () => {
    const HOME = '/admin/home';
    /** The fork's stand-in for its access rows: every MEMBER here holds the tier. */
    const holds = vi.fn((viewer: { orgRole?: string | null }) => viewer.orgRole === 'MEMBER');

    beforeEach(() => {
      roster.pages = null; // the real roster: core's, then the fork's
      __resetAppOrgTierAdminPagesForTests();
      holds.mockClear();
      fork.init = () => {
        registerAdminTier('analyst', { holds, landing: '/admin/results' });
        registerOrgTierAdminPage('/admin/results', { tier: 'analyst' });
        registerEveryViewerAdminPage(HOME);
      };
    });

    afterEach(() => {
      fork.init = () => {};
      holds.mockImplementation((viewer) => viewer.orgRole === 'MEMBER');
      __resetAppOrgTierAdminPagesForTests();
    });

    it.each(['OWNER', 'ADMIN'])(
      'opens to an org %s, and hands the sidebar the list, under the real gate',
      async (role) => {
        actingAs(role);
        onPage(HOME);

        render(await AdminLayout({ children: <div data-testid="admin-content">home</div> }));

        expect(screen.getByTestId('admin-content')).toBeInTheDocument();
        expect(
          screen.getByTestId('admin-sidebar').getAttribute('data-every-viewer-pages')?.split(' ')
        ).toEqual(['/admin/access', HOME]);
      }
    );

    it('opens to a holder of a named tier, who holds no org tier', async () => {
      actingAs('MEMBER');
      onPage(HOME);

      render(await AdminLayout({ children: <div data-testid="admin-content">home</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'analyst');
    });

    it('turns away a MEMBER the fork says holds nothing', async () => {
      holds.mockReturnValue(false);
      actingAs('MEMBER');
      onPage(HOME);

      await expect(AdminLayout({ children: <div>home</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('turns away someone with no membership in the org they entered', async () => {
      actingAs('OWNER');
      membership.row = null;
      onPage(HOME);

      await expect(AdminLayout({ children: <div>home</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('stays the platform’s when the fork’s init throws after registering it', async () => {
      fork.init = () => {
        registerEveryViewerAdminPage(HOME);
        throw new Error('fork init failed');
      };
      actingAs('OWNER');
      onPage(HOME);

      await expect(AdminLayout({ children: <div>home</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });
  });

  describe('a page the fork registers with requires (§135 t-1034)', () => {
    const LEADS = '/admin/leads';

    beforeEach(() => {
      roster.pages = null; // the real roster: core's, then the fork's
      __resetAppOrgTierAdminPagesForTests();
      __resetEntitlementRegistryForTests();
      registerEntitlementSwitch({ key: 'lead_gen', label: 'Lead generation', description: '' });
      fork.init = () => registerOrgTierAdminPage(LEADS, { requires: 'lead_gen' });
      switches.on = [];
    });

    afterEach(() => {
      fork.init = () => {};
      __resetAppOrgTierAdminPagesForTests();
      __resetEntitlementRegistryForTests();
      switches.on = [];
    });

    it('opens it to an org admin whose org has the switch', async () => {
      actingAs('ADMIN');
      switches.on = ['lead_gen'];
      onPage(LEADS);

      render(await AdminLayout({ children: <div data-testid="admin-content">leads</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });

    it('refuses it to an org admin whose org lacks it', async () => {
      actingAs('ADMIN');
      onPage(LEADS);

      await expect(AdminLayout({ children: <div>leads</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('opens it to a platform admin in the install org, which lacks it', async () => {
      membership.row = { orgId: INSTALL_ORG_ID, role: 'OWNER', org: { status: 'ACTIVE' } };
      const user = createMockSession({ user: { role: 'ADMIN' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...user,
        session: { ...user.session, activeOrgId: INSTALL_ORG_ID },
      });
      onPage(LEADS);

      render(await AdminLayout({ children: <div data-testid="admin-content">leads</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });

    it('refuses it to a platform admin acting in a customer org that lacks it, as its own admin (t-1032)', async () => {
      membership.row = { orgId: CUSTOMER, role: 'ADMIN', org: { status: 'ACTIVE' } };
      const user = createMockSession({ user: { role: 'ADMIN' } });
      vi.mocked(getServerSession).mockResolvedValue({
        ...user,
        session: { ...user.session, activeOrgId: CUSTOMER },
      });
      onPage(LEADS);

      await expect(AdminLayout({ children: <div>leads</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    it('still opens an org-tier page that requires nothing to the same admin', async () => {
      actingAs('ADMIN');
      onPage(ORG_PAGE);

      render(await AdminLayout({ children: <div data-testid="admin-content">agents</div> }));

      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
    });
  });

  describe('a page the fork lists in lib/app/admin-tier.ts (t-817)', () => {
    const FORK_PAGE = '/admin/reports';

    beforeEach(() => {
      roster.pages = null; // the real roster: core's, then the fork's
      __resetAppOrgTierAdminPagesForTests();
    });

    afterEach(() => {
      fork.init = () => {};
      __resetAppOrgTierAdminPagesForTests();
    });

    it('opens to an org OWNER, the layout’s own read running the fork’s init', async () => {
      fork.init = () => registerOrgTierAdminPage(FORK_PAGE);
      actingAs('OWNER');
      onPage(FORK_PAGE);

      render(await AdminLayout({ children: <div data-testid="admin-content">reports</div> }));

      expect(redirect).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
      // Rendered through the real AdminTierGate, which judged by the list the
      // layout handed it; the header was handed the same one.
      expect(screen.getByTestId('admin-content')).toBeInTheDocument();
      expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'org');
      expect(
        screen.getByTestId('admin-header').getAttribute('data-org-tier-pages')?.split(' ')
      ).toContain(FORK_PAGE);
    });

    it('stays the platform’s with nothing registered, as it ships', async () => {
      actingAs('OWNER');
      onPage(FORK_PAGE);

      await expect(AdminLayout({ children: <div>reports</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });

    describe('with orchestration closed to org admins (t-929)', () => {
      beforeEach(() => {
        fork.init = () => {
          registerOrgTierAdminPage(FORK_PAGE);
          closeCoreOrgTierSection('orchestration');
        };
      });

      it('refuses an org OWNER a core orchestration page they could open before', async () => {
        actingAs('OWNER');
        onPage(ORG_PAGE);

        await expect(AdminLayout({ children: <div>agents</div> })).rejects.toThrow(
          `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
        );
      });

      it('opens the fork’s page and Members, and hands the sidebar the narrowed list', async () => {
        actingAs('OWNER');
        onPage(FORK_PAGE);

        render(await AdminLayout({ children: <div data-testid="admin-content">reports</div> }));

        expect(screen.getByTestId('admin-content')).toBeInTheDocument();
        const sidebarPages = screen
          .getByTestId('admin-sidebar')
          .getAttribute('data-org-tier-pages')
          ?.split(' ');
        expect(sidebarPages).toEqual([
          '/admin',
          '/admin/members',
          '/admin/org-options',
          '/admin/provider-keys',
          '/admin/support-access',
          '/admin/domains',
          '/admin/waitlist',
          '/admin/billing',
          FORK_PAGE,
        ]);
      });

      it('leaves a platform admin’s console as it was, the header still naming the org', async () => {
        const admin = createMockSession({ user: { role: 'ADMIN' } });
        vi.mocked(getServerSession).mockResolvedValue({
          ...admin,
          session: { ...admin.session, activeOrgId: INSTALL_ORG_ID },
        });
        membership.row = { orgId: INSTALL_ORG_ID, role: 'OWNER', org: { status: 'ACTIVE' } };
        onPage(ORG_PAGE);

        render(await AdminLayout({ children: <div data-testid="admin-content">agents</div> }));

        expect(screen.getByTestId('admin-content')).toBeInTheDocument();
        expect(screen.getByTestId('admin-sidebar')).toHaveAttribute('data-viewer-tier', 'platform');
        expect(
          screen.getByTestId('admin-header').getAttribute('data-org-tier-pages')?.split(' ')
        ).toContain(ORG_PAGE);
      });

      it('closes it to a platform admin acting in a customer org as its OWNER, as to the org’s own (t-1032)', async () => {
        const admin = createMockSession({ user: { role: 'ADMIN' } });
        vi.mocked(getServerSession).mockResolvedValue({
          ...admin,
          session: { ...admin.session, activeOrgId: CUSTOMER },
        });
        membership.row = { orgId: CUSTOMER, role: 'OWNER', org: { status: 'ACTIVE' } };
        onPage(ORG_PAGE);

        await expect(AdminLayout({ children: <div>agents</div> })).rejects.toThrow(
          `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
        );
      });
    });

    it('stays the platform’s when the fork’s init throws after listing it', async () => {
      fork.init = () => {
        registerOrgTierAdminPage(FORK_PAGE);
        throw new Error('fork init failed');
      };
      actingAs('OWNER');
      onPage(FORK_PAGE);

      await expect(AdminLayout({ children: <div>reports</div> })).rejects.toThrow(
        `NEXT_REDIRECT:${AUTH_LANDING_ROUTE}`
      );
    });
  });
});
