// @vitest-environment happy-dom

/**
 * Admin — one organisation (§120 t-745): the org, its approved providers,
 * the provider list and its usage this month against its cap (§110 t-790),
 * fetched in parallel.
 *
 * The org is the detail record: only a 404 (or an id that cannot name an org,
 * a 400) is the not-found page, and any other failure throws to the error
 * boundary (#518). The policy, providers and usage keep their own "could not
 * be loaded" text, and every failure is logged. Only `serverFetch` is faked:
 * the real parser and `lib/api/server-load.ts` run.
 *
 * @see app/admin/orgs/[id]/page.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

// Only the network is faked: the real parseApiResponse and server-load run.
vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/api/client', () => ({
  apiClient: { put: vi.fn() },
  APIClientError: class APIClientError extends Error {},
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

// At `single` unless a test turns it on, as before §140 t-1137.
const multi = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  isMultiTenant: () => multi.on,
}));

// No way of charging for AI unless a test chooses one (§144 t-1219): the page
// as it was before the AI sections.
const charging = vi.hoisted(() => ({ way: null as 'prepaid_unit' | null }));
vi.mock('@/lib/billing/plans', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/plans')>()),
  aiCharging: () => (charging.way ? { way: charging.way } : null),
}));

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import OrgPage from '@/app/admin/orgs/[id]/page';
import { BreadcrumbProvider, useBreadcrumbLabels } from '@/components/admin/breadcrumb-context';
import { notFound } from 'next/navigation';
import { serverFetch } from '@/lib/api/server-fetch';
import { ServerLoadError } from '@/lib/api/server-load';
import { logger } from '@/lib/logging';
import { apiFailure, apiSuccess, apiIdRejected } from '@/tests/helpers/api';

/** Reads what the page registered for the header strip, as the strip would. */
function StripLabels() {
  return <output data-testid="strip-labels">{JSON.stringify(useBreadcrumbLabels())}</output>;
}

const ID = 'cmorg00000000000000grant';
const ORG_PATH = `/api/v1/admin/orgs/${ID}`;
const POLICY_PATH = `/api/v1/admin/orgs/${ID}/providers`;
const PROVIDERS_PATH = '/api/v1/admin/orchestration/providers?page=1&limit=100';
const USAGE_PATH = `/api/v1/admin/orchestration/costs/orgs?orgId=${ID}`;
const PRIVACY_PATH = `/api/v1/admin/orgs/${ID}/privacy`;
const PRIVACY_SERVICES_PATH = `/api/v1/admin/orgs/${ID}/privacy-services`;
const ENTITLEMENTS_PATH = `/api/v1/admin/orgs/${ID}/entitlements`;
const METERS_PATH = `/api/v1/admin/orgs/${ID}/meters`;
const PLAN_PATH = `/api/v1/admin/orgs/${ID}/plan`;

/** An org that has never saved its privacy settings (§127 t-1010). */
const PRIVACY = {
  orgId: ID,
  saved: false,
  unreadable: false,
  minimumMode: null,
  protectedTerms: [],
};

/** An app with no outside privacy service, as vanilla Sunrise (§128 t-1248). */
const NO_PRIVACY_SERVICES = {
  orgId: ID,
  unrestricted: false,
  enforced: true,
  unreadable: false,
  approved: [],
  jurisdictions: null,
  appInitFailed: false,
  services: [],
};

/** An install whose app registers no entitlement switch, as vanilla Sunrise (§135 t-1033). */
const NO_SWITCHES = {
  orgId: ID,
  nothingSet: true,
  unreadable: false,
  mayChange: true,
  registrationFailed: false,
  switches: [],
  unregistered: [],
};

/** The platform's seats alone, with no limit set, as on vanilla Sunrise (§135 t-1035). */
const SEATS_ONLY = {
  orgId: ID,
  mayChange: true,
  registrationFailed: false,
  meters: [
    {
      key: 'seats',
      label: 'Seats',
      description:
        'Members who are not platform staff, plus open invitations into the organisation.',
      period: 'standing',
      core: true,
      limit: null,
      used: 2,
      window: { from: null, to: null },
      countFailed: false,
    },
  ],
  unregistered: {},
};

/** An install whose app registers no plan, as vanilla Sunrise (§139 t-1093). */
const NO_PLANS = {
  orgId: ID,
  enabled: false,
  multiTenant: false,
  registrationFailed: false,
  mayChange: true,
  plans: [],
  fallbackPlanKey: null,
  subscription: null,
};

/** What each path answers when a test does not name it. */
const DEFAULTS: Record<string, unknown> = {
  [PRIVACY_PATH]: PRIVACY,
  [PRIVACY_SERVICES_PATH]: NO_PRIVACY_SERVICES,
  [ENTITLEMENTS_PATH]: NO_SWITCHES,
  [METERS_PATH]: SEATS_ONLY,
  [PLAN_PATH]: NO_PLANS,
};

/**
 * Answer each path with its body. A path mapped to `null` (or not mapped) is a
 * 404; one mapped to a number is that HTTP status. `metas` gives a path's
 * pagination meta. The privacy settings answer as never saved, the switches
 * as none registered, and the meters as seats alone with no limit, unless a
 * test names them.
 */
function serve(bodies: Record<string, unknown>, metas: Record<string, unknown> = {}) {
  vi.mocked(serverFetch).mockImplementation(async (path: string) => {
    const data = path in bodies ? bodies[path] : DEFAULTS[path];
    if (data === null || data === undefined) return apiFailure(404, 'NOT_FOUND');
    if (typeof data === 'number') return apiFailure(data);
    if (data instanceof Response) return data.clone();
    // A list with no meta given is one complete page, as the API reports it.
    const meta =
      metas[path] ??
      (Array.isArray(data)
        ? { page: 1, limit: 100, total: data.length, totalPages: 1 }
        : undefined);
    return apiSuccess(data, meta);
  });
}

const ORG = { id: ID, slug: 'acme', name: 'Acme', status: 'ACTIVE', members: [{ id: 'u1' }] };
const POLICY = {
  orgId: ID,
  unrestricted: false,
  enforced: true,
  approved: [{ id: 'id-anthropic', slug: 'anthropic' }],
  jurisdictions: null,
};
const PROVIDERS = [
  { id: 'id-anthropic', slug: 'anthropic', name: 'Anthropic', isActive: true, jurisdiction: null },
  { id: 'id-openai', slug: 'openai', name: 'OpenAI', isActive: true, jurisdiction: null },
];

const params = Promise.resolve({ id: ID });

describe('OrgPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    multi.on = false;
    charging.way = null;
  });

  it('renders the org and its approved providers for editing', async () => {
    serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });

    render(
      <BreadcrumbProvider>
        {await OrgPage({ params })}
        <StripLabels />
      </BreadcrumbProvider>
    );

    // No title of its own: the org is named in the header strip (#1444).
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(screen.getByTestId('strip-labels')).toHaveTextContent('Acme');
    expect(screen.getByText(/1 member$/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Anthropic/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /OpenAI/ })).not.toBeChecked();
  });

  it('marks a suspended org, and counts its members', async () => {
    serve({
      [ORG_PATH]: { ...ORG, status: 'SUSPENDED', members: [{ id: 'u1' }, { id: 'u2' }] },
      [POLICY_PATH]: POLICY,
      [PROVIDERS_PATH]: PROVIDERS,
    });

    render(await OrgPage({ params }));

    expect(screen.getByText('suspended')).toBeInTheDocument();
    expect(screen.getByText(/2 members$/)).toBeInTheDocument();
  });

  it('treats a fetch that throws as not loaded, and logs which one', async () => {
    serve({ [ORG_PATH]: ORG, [PROVIDERS_PATH]: PROVIDERS });
    const answer = vi.mocked(serverFetch).getMockImplementation()!;
    vi.mocked(serverFetch).mockImplementation(async (path: string) => {
      if (path === POLICY_PATH) throw new Error('network');
      return answer(path);
    });

    render(await OrgPage({ params }));

    expect(screen.getByText(/approved providers could not be loaded/)).toBeInTheDocument();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.any(Error), {
      path: POLICY_PATH,
    });
  });

  it('is a 404 when the org does not exist', async () => {
    serve({ [ORG_PATH]: null, [POLICY_PATH]: null, [PROVIDERS_PATH]: PROVIDERS });

    await expect(OrgPage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledOnce();
  });

  it('is a 404 when the id cannot name an org (the API answers 400)', async () => {
    serve({
      [ORG_PATH]: apiIdRejected('query'),
      [POLICY_PATH]: apiIdRejected('query'),
      [PROVIDERS_PATH]: PROVIDERS,
    });

    await expect(OrgPage({ params })).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('sends any other failure to load the org to the error boundary, not to a 404', async () => {
    serve({ [ORG_PATH]: 500, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });

    await expect(OrgPage({ params })).rejects.toBeInstanceOf(ServerLoadError);
    expect(notFound).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), undefined, {
      path: ORG_PATH,
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('sends a fetch that throws for the org to the error boundary', async () => {
    serve({ [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });
    const answer = vi.mocked(serverFetch).getMockImplementation()!;
    vi.mocked(serverFetch).mockImplementation(async (path: string) => {
      if (path === ORG_PATH) throw new Error('ECONNREFUSED');
      return answer(path);
    });

    await expect(OrgPage({ params })).rejects.toBeInstanceOf(ServerLoadError);
    expect(notFound).not.toHaveBeenCalled();
  });

  it('lists providers from every page, so each can be granted or revoked', async () => {
    const PAGE_2 = '/api/v1/admin/orchestration/providers?page=2&limit=100';
    serve(
      {
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PAGE_2]: [{ id: 'id-far', slug: 'far', name: 'Far', isActive: true, jurisdiction: null }],
      },
      {
        [PROVIDERS_PATH]: { page: 1, limit: 100, total: 101, totalPages: 2 },
        [PAGE_2]: { page: 2, limit: 100, total: 101, totalPages: 2 },
      }
    );

    render(await OrgPage({ params }));

    expect(screen.getByRole('checkbox', { name: /Anthropic/ })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Far/ })).toBeInTheDocument();
  });

  it('lists a provider once when a page boundary shifts between requests', async () => {
    const PAGE_2 = '/api/v1/admin/orchestration/providers?page=2&limit=100';
    serve(
      {
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        // OpenAI slid onto page 2 as well, after a provider was created.
        [PAGE_2]: [PROVIDERS[1]],
      },
      {
        [PROVIDERS_PATH]: { page: 1, limit: 100, total: 101, totalPages: 2 },
        [PAGE_2]: { page: 2, limit: 100, total: 101, totalPages: 2 },
      }
    );

    render(await OrgPage({ params }));

    expect(screen.getAllByRole('checkbox', { name: /OpenAI/ })).toHaveLength(1);
  });

  it('withholds the form when the provider list does not say how many pages it has', async () => {
    serve(
      { [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS },
      { [PROVIDERS_PATH]: { malformed: true } }
    );

    render(await OrgPage({ params }));

    expect(screen.getByText(/approved providers could not be loaded/)).toBeInTheDocument();
  });

  it('withholds the form when a later page of providers fails', async () => {
    serve(
      { [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS },
      { [PROVIDERS_PATH]: { page: 1, limit: 100, total: 101, totalPages: 2 } }
    );

    render(await OrgPage({ params }));

    expect(screen.getByText(/approved providers could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('says the providers could not be loaded rather than offering an empty set to save', async () => {
    serve({ [ORG_PATH]: ORG, [POLICY_PATH]: 500, [PROVIDERS_PATH]: PROVIDERS });

    render(await OrgPage({ params }));

    expect(screen.getByText(/approved providers could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Save approved providers/ })
    ).not.toBeInTheDocument();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), undefined, {
      path: POLICY_PATH,
      status: 500,
      code: 'INTERNAL_ERROR',
    });
  });

  it('says so when the provider list cannot be loaded either', async () => {
    serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: null });

    render(await OrgPage({ params }));

    expect(screen.getByText(/approved providers could not be loaded/)).toBeInTheDocument();
  });

  describe('AI usage this month (§110 t-790)', () => {
    const USAGE = {
      period: '2026-10',
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
      orgs: [
        {
          orgId: ID,
          name: 'Acme',
          slug: 'acme',
          status: 'ACTIVE',
          totalCostUsd: 40,
          inputTokens: 900,
          outputTokens: 100,
          count: 12,
          monthlyBudgetUsd: 50,
          utilisation: 0.8,
        },
      ],
      detached: null,
      totals: { totalCostUsd: 40, inputTokens: 900, outputTokens: 100, count: 12 },
    };

    it("shows the org's spend against its cap, from the usage endpoint narrowed to it", async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [USAGE_PATH]: USAGE,
      });

      render(await OrgPage({ params }));

      expect(vi.mocked(serverFetch).mock.calls.map((call) => call[0])).toContain(USAGE_PATH);
      expect(screen.getByTestId('org-usage-summary')).toBeInTheDocument();
      expect(screen.getByText('Spend (2026-10)')).toBeInTheDocument();
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '80');
    });

    it('says usage is install-org only when the endpoint refuses the caller', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [USAGE_PATH]: 403,
      });

      render(await OrgPage({ params }));

      expect(
        screen.getByText('Usage can only be viewed from the install organisation.')
      ).toBeInTheDocument();
      expect(screen.queryByTestId('org-usage-summary')).not.toBeInTheDocument();
      // An expected refusal, not a failure.
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('says the usage could not be loaded when the fetch fails, and still renders the rest', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [USAGE_PATH]: 500,
      });

      render(await OrgPage({ params }));

      expect(screen.getByText(/usage could not be loaded/)).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /Anthropic/ })).toBeChecked();
      // Before #518 a non-OK usage answer was not logged.
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), undefined, {
        path: USAGE_PATH,
        status: 500,
        code: 'INTERNAL_ERROR',
      });
    });
  });

  describe('LLM privacy (§127 t-1010)', () => {
    it('offers the privacy form, suggesting the org’s own name before a first save', async () => {
      serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });

      render(await OrgPage({ params }));

      expect(vi.mocked(serverFetch).mock.calls.map((call) => call[0])).toContain(PRIVACY_PATH);
      expect(screen.getByRole('heading', { name: 'LLM privacy' })).toBeInTheDocument();
      expect(screen.getByTestId('org-privacy-terms')).toHaveTextContent('Acme');
      expect(screen.getByTestId('org-privacy-suggested')).toBeInTheDocument();
    });

    it('says the privacy settings could not be loaded rather than offer an empty form', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PRIVACY_PATH]: 500,
      });

      render(await OrgPage({ params }));

      expect(
        screen.getByText('The privacy settings could not be loaded. Reload the page to try again.')
      ).toBeInTheDocument();
      expect(screen.queryByTestId('org-privacy-terms')).not.toBeInTheDocument();
      // The rest of the page still renders.
      expect(screen.getByRole('checkbox', { name: /Anthropic/ })).toBeChecked();
    });
  });

  describe('Privacy services (§128 t-1248)', () => {
    it('reads the org’s outside services and shows the card beside the providers', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PRIVACY_SERVICES_PATH]: {
          ...NO_PRIVACY_SERVICES,
          approved: ['acme.comprehend'],
          services: [
            {
              id: 'acme.comprehend',
              kind: 'detector',
              jurisdiction: 'US',
              approved: true,
              permitted: true,
            },
          ],
        },
      });

      render(await OrgPage({ params }));

      const heading = screen.getByRole('heading', { name: 'Privacy services' });
      // Between the approved providers and the LLM privacy settings.
      const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
      const at = headings.indexOf('Privacy services');
      expect(headings[at - 1]).toBe('Approved providers');
      expect(headings[at + 1]).toBe('LLM privacy');
      expect(heading).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /acme\.comprehend/ })).toBeChecked();
    });

    it('says the app has nothing to approve on vanilla Sunrise', async () => {
      serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });
      render(await OrgPage({ params }));
      expect(
        screen.getByText(
          'This app sends text and files to no outside privacy service, so there is nothing to approve.'
        )
      ).toBeInTheDocument();
    });

    it('says the services could not be loaded rather than offer an empty list', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PRIVACY_SERVICES_PATH]: 500,
      });
      render(await OrgPage({ params }));
      expect(
        screen.getByText('The privacy services could not be loaded. Reload the page to try again.')
      ).toBeInTheDocument();
    });
  });

  describe('Entitlements (§135 t-1033)', () => {
    const SWITCH = {
      key: 'reports',
      label: 'Reports',
      description: 'Build and share reports.',
      whenNothingSet: false,
    };
    const ENTITLEMENTS = {
      orgId: ID,
      nothingSet: false,
      unreadable: false,
      mayChange: true,
      registrationFailed: false,
      switches: [{ ...SWITCH, on: true, atDefault: false }],
      unregistered: [],
    };

    it('shows nothing new when the API reports no registered switch', async () => {
      serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });

      render(await OrgPage({ params }));

      // Asked the API rather than reading the registry from the page.
      expect(vi.mocked(serverFetch).mock.calls.map((call) => call[0])).toContain(ENTITLEMENTS_PATH);
      expect(screen.getByRole('heading', { name: 'Approved providers' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Entitlements' })).not.toBeInTheDocument();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("offers the org's switches when the app registers some", async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [ENTITLEMENTS_PATH]: ENTITLEMENTS,
      });

      render(await OrgPage({ params }));

      expect(screen.getByRole('heading', { name: 'Entitlements' })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /Reports/ })).toBeChecked();
    });

    it("says the app's switches failed to register, rather than show nothing as vanilla Sunrise", async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [ENTITLEMENTS_PATH]: { ...NO_SWITCHES, registrationFailed: true },
      });

      render(await OrgPage({ params }));

      expect(screen.getByRole('heading', { name: 'Entitlements' })).toBeInTheDocument();
      expect(screen.getByText(/could not be registered/)).toBeInTheDocument();
    });

    it('says the switches could not be loaded rather than offer a form to save over them', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [ENTITLEMENTS_PATH]: 500,
      });

      render(await OrgPage({ params }));

      expect(
        screen.getByText('The switches could not be loaded. Reload the page to try again.')
      ).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /Reports/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save switches' })).not.toBeInTheDocument();
    });
  });
  describe('Limits (§135 t-1035)', () => {
    it("always shows the org's seats against its limit, asked of the API", async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [METERS_PATH]: {
          ...SEATS_ONLY,
          meters: [{ ...SEATS_ONLY.meters[0], limit: 2 }],
        },
      });

      render(await OrgPage({ params }));

      expect(vi.mocked(serverFetch).mock.calls.map((call) => call[0])).toContain(METERS_PATH);
      expect(screen.getByRole('heading', { name: 'Limits' })).toBeInTheDocument();
      expect(screen.getByTestId('meter-usage-seats')).toHaveTextContent('2 of 2 now');
      expect(screen.getByLabelText(/Seats/)).toHaveValue('2');
    });

    it('says the limits could not be loaded rather than offer a form to save over them', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [METERS_PATH]: 500,
      });

      render(await OrgPage({ params }));

      expect(
        screen.getByText('The limits could not be loaded. Reload the page to try again.')
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save limits' })).not.toBeInTheDocument();
    });
  });

  describe('Plan (§139 t-1093)', () => {
    const PLANS = {
      ...NO_PLANS,
      enabled: true,
      multiTenant: true,
      plans: [
        {
          key: 'pro',
          label: 'Pro',
          description: 'Reports, and room for a team.',
          priced: false,
          switches: { reports: true },
          meterLimits: { seats: 25 },
          aiBudgetUsd: 100,
          decidesAiBudget: true,
        },
      ],
    };

    it('shows nothing new when plans do not apply', async () => {
      serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });

      render(await OrgPage({ params }));

      // Asked the API rather than reading the registry from the page.
      expect(vi.mocked(serverFetch).mock.calls.map((call) => call[0])).toContain(PLAN_PATH);
      expect(screen.queryByRole('heading', { name: 'Plan' })).not.toBeInTheDocument();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('offers the plans, and what each decides, when they apply', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PLAN_PATH]: PLANS,
      });

      render(await OrgPage({ params }));

      expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: /Pro/ })).not.toBeChecked();
      expect(screen.getByRole('radio', { name: /No plan/ })).toBeChecked();
      expect(screen.getByTestId('plan-summary-pro')).toHaveTextContent(
        'reports on · seats 25 · AI budget $100'
      );
    });

    it('shows the switches a plan wrote once the page refreshes, not what the form first loaded', async () => {
      const SWITCH = { key: 'reports', label: 'Reports', description: '', whenNothingSet: false };
      const switchesWith = (on: boolean) => ({
        ...NO_SWITCHES,
        nothingSet: false,
        switches: [{ ...SWITCH, on, atDefault: false }],
      });
      const onPro = (updatedAt: string) => ({
        ...PLANS,
        subscription: {
          planKey: 'pro',
          provider: null,
          providerManaged: false,
          status: 'ACTIVE',
          planAppliedAt: updatedAt,
          updatedAt,
        },
      });
      const base = { [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS };
      serve({ ...base, [ENTITLEMENTS_PATH]: switchesWith(false), [PLAN_PATH]: PLANS });
      const { rerender } = render(await OrgPage({ params }));
      expect(screen.getByRole('checkbox', { name: /Reports/ })).not.toBeChecked();

      // The plan form saved and refreshed the page: the server now reports
      // the plan's switches, and the record has moved on.
      serve({
        ...base,
        [ENTITLEMENTS_PATH]: switchesWith(true),
        [PLAN_PATH]: onPro('2026-11-26T10:00:00.000Z'),
      });
      rerender(await OrgPage({ params }));

      expect(screen.getByRole('checkbox', { name: /Reports/ })).toBeChecked();
    });

    it('says why registered plans do not apply at single, rather than hide them', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PLAN_PATH]: { ...PLANS, enabled: false, multiTenant: false },
      });

      render(await OrgPage({ params }));

      expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument();
      expect(screen.getByText(/Plans apply only when the install runs with/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save plan' })).not.toBeInTheDocument();
    });

    it("says the app's plans failed to register, rather than show nothing", async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PLAN_PATH]: { ...NO_PLANS, registrationFailed: true },
      });

      render(await OrgPage({ params }));

      expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument();
      expect(screen.getByText(/plans could not be registered/)).toBeInTheDocument();
    });

    it('says the plan could not be loaded rather than offer a form to save over it', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [PLAN_PATH]: 500,
      });

      render(await OrgPage({ params }));

      expect(
        screen.getByText('The plan could not be loaded. Reload the page to try again.')
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save plan' })).not.toBeInTheDocument();
    });
  });

  describe('its subdomains (§140 t-1137)', () => {
    const LIVE_PATH = `/api/v1/admin/subdomains?orgId=${ID}&status=LIVE&page=1&limit=100`;
    const HELD_PATH = `/api/v1/admin/subdomains?orgId=${ID}&status=HELD_FOR_REVIEW&page=1&limit=100`;
    const sub = (name: string, status: string, primary: boolean) => ({
      id: `sub-${name}`,
      name,
      status,
      primary,
      liveAt: null,
      createdAt: '2026-11-01T12:00:00.000Z',
      claimedBy: null,
      org: { id: ID, name: 'Acme', slug: 'acme' },
    });

    beforeEach(() => {
      multi.on = true;
    });

    it('lists them at multi, the primary first and those awaiting review last', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [LIVE_PATH]: [sub('acme-shop', 'LIVE', false), sub('acme', 'LIVE', true)],
        [HELD_PATH]: [sub('acme-bank', 'HELD_FOR_REVIEW', false)],
      });

      render(await OrgPage({ params }));

      const section = screen.getByRole('heading', { name: 'Subdomains' }).closest('section')!;
      const names = Array.from(section.querySelectorAll('tbody tr td:first-child')).map(
        (cell) => cell.textContent
      );
      expect(names).toEqual(['acme', 'acme-shop', 'acme-bank']);
      expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(2);
      expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    });

    it('reads every page of a status', async () => {
      const page2 = LIVE_PATH.replace('page=1', 'page=2');
      serve(
        {
          [ORG_PATH]: ORG,
          [POLICY_PATH]: POLICY,
          [PROVIDERS_PATH]: PROVIDERS,
          [LIVE_PATH]: [sub('acme', 'LIVE', true)],
          [page2]: [sub('acme-two', 'LIVE', false)],
          [HELD_PATH]: [],
        },
        {
          [LIVE_PATH]: { page: 1, limit: 100, total: 101, totalPages: 2 },
          [page2]: { page: 2, limit: 100, total: 101, totalPages: 2 },
        }
      );

      render(await OrgPage({ params }));

      expect(screen.getByText('acme-two')).toBeInTheDocument();
    });

    it('says they could not be loaded rather than showing part of them', async () => {
      serve({
        [ORG_PATH]: ORG,
        [POLICY_PATH]: POLICY,
        [PROVIDERS_PATH]: PROVIDERS,
        [LIVE_PATH]: [sub('acme', 'LIVE', true)],
        [HELD_PATH]: 500,
      });

      render(await OrgPage({ params }));

      expect(screen.getByText(/subdomains could not be loaded/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
    });

    it('shows no section, and asks for nothing, at single', async () => {
      multi.on = false;
      serve({ [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS });

      render(await OrgPage({ params }));

      expect(screen.queryByRole('heading', { name: 'Subdomains' })).toBeNull();
      expect(vi.mocked(serverFetch).mock.calls.map(([path]) => path)).not.toContainEqual(
        expect.stringContaining('/api/v1/admin/subdomains')
      );
    });
  });

  describe('AI pricing and balance (§144 t-1219)', () => {
    const PRICING_PATH = `/api/v1/admin/orgs/${ID}/pricing-terms`;
    const PRICE_BOOK_PATH = '/api/v1/admin/billing/price-book';
    const VERSION_PATH = '/api/v1/admin/billing/price-book/ver-3';
    const BALANCE_PATH = `/api/v1/admin/orgs/${ID}/balance`;
    const TOP_UP_PATH = `/api/v1/orgs/${ID}/billing/top-up`;

    const PRICING = {
      orgId: ID,
      terms: [],
      current: {
        versionId: 'ver-3',
        versionNumber: 3,
        pinned: false,
        lateVersion: false,
        tierKey: 'standard',
        missingTierKey: null,
        markupBps: 2000,
        markupOverridden: false,
        ownKeyFeeBps: null,
      },
      mayChange: true,
    };
    const PRICE_BOOK = {
      versions: [
        { id: 'ver-3', number: 3, status: 'PUBLISHED' },
        { id: 'ver-4', number: 4, status: 'DRAFT' },
      ],
    };
    const VERSION = {
      content: { tiers: [{ key: 'standard', label: 'Standard house tier', markupBps: 2000 }] },
    };
    const BALANCE = {
      orgId: ID,
      mayChange: true,
      unit: { key: 'credit', singular: 'credit', plural: 'credits' },
      account: {
        currency: 'gbp',
        balanceMicros: '1240500000',
        chargedThrough: '2026-12-01T00:00:00.000Z',
        createdAt: '2026-06-01T10:00:00.000Z',
      },
      spendableMicros: '1240500000',
      currency: 'gbp',
      reserveMicros: '5000000',
      orgSeesGrantReason: true,
      worth: null,
      lots: [],
      waitingCharges: [],
      waitingChargesTotal: 0,
      refundRecords: [],
      entries: [],
      nextCursor: null,
    };
    const TOP_UP = {
      available: true,
      unavailable: null,
      state: 'off',
      settings: {
        enabled: false,
        thresholdMicros: null,
        packKey: null,
        monthlyMaximumMinor: null,
        maximumIncludesTax: false,
        pausedAt: null,
        dueAt: null,
      },
      inFlight: null,
      month: { from: '2026-12-01', to: '2027-01-01', chargedMinor: '0', maximumMinor: null },
      consent: null,
      packs: [],
      currency: 'gbp',
      terms: null,
      termsUnavailable: null,
      agreedBy: null,
      mayChange: true,
    };
    const PLAN_ON = {
      ...NO_PLANS,
      enabled: true,
      multiTenant: true,
      plans: [
        {
          key: 'pro',
          label: 'Pro',
          description: '',
          priced: false,
          switches: { reports: true },
          meterLimits: { seats: 25 },
          aiBudgetUsd: 100,
          decidesAiBudget: true,
        },
      ],
    };
    const SWITCHES_ON = {
      ...NO_SWITCHES,
      nothingSet: false,
      switches: [
        {
          key: 'reports',
          label: 'Reports',
          description: '',
          whenNothingSet: false,
          on: true,
          atDefault: false,
        },
      ],
    };

    const BASE = { [ORG_PATH]: ORG, [POLICY_PATH]: POLICY, [PROVIDERS_PATH]: PROVIDERS };
    const prepaidBodies = {
      ...BASE,
      [PRICING_PATH]: PRICING,
      [PRICE_BOOK_PATH]: PRICE_BOOK,
      [VERSION_PATH]: VERSION,
      [BALANCE_PATH]: BALANCE,
      [TOP_UP_PATH]: TOP_UP,
    };

    const fetched = () => vi.mocked(serverFetch).mock.calls.map((call) => call[0]);
    const headings = () =>
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);

    it('fetches nothing new and shows no AI section when the app chose no way to charge', async () => {
      serve(BASE);

      render(await OrgPage({ params }));

      // The same requests as before this feature, and no others.
      expect([...fetched()].sort()).toEqual(
        [
          ORG_PATH,
          POLICY_PATH,
          PROVIDERS_PATH,
          USAGE_PATH,
          PRIVACY_PATH,
          PRIVACY_SERVICES_PATH,
          ENTITLEMENTS_PATH,
          METERS_PATH,
          PLAN_PATH,
        ].sort()
      );
      expect(screen.queryByRole('heading', { name: 'AI pricing' })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'AI balance' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('org-ai-pricing')).not.toBeInTheDocument();
      expect(screen.queryByTestId('org-ai-balance')).not.toBeInTheDocument();
    });

    it('ignores the ledger query when the app chose no way to charge', async () => {
      serve(BASE);

      render(await OrgPage({ params, searchParams: Promise.resolve({ ledger: 'ai_use' }) }));

      expect(fetched().some((path) => path.includes('balance'))).toBe(false);
    });

    it('shows both sections between Plan and Entitlements, and asks for the balance and top-up', async () => {
      charging.way = 'prepaid_unit';
      serve({ ...prepaidBodies, [PLAN_PATH]: PLAN_ON, [ENTITLEMENTS_PATH]: SWITCHES_ON });

      render(await OrgPage({ params }));

      const shown = headings();
      expect(shown.indexOf('Plan')).toBeGreaterThan(-1);
      expect(shown.indexOf('AI pricing')).toBe(shown.indexOf('Plan') + 1);
      expect(shown.indexOf('AI balance')).toBe(shown.indexOf('AI pricing') + 1);
      expect(shown.indexOf('Entitlements')).toBe(shown.indexOf('AI balance') + 1);

      expect(fetched()).toEqual(
        expect.arrayContaining([
          PRICING_PATH,
          PRICE_BOOK_PATH,
          VERSION_PATH,
          BALANCE_PATH,
          TOP_UP_PATH,
        ])
      );
      // One request each, not one per row.
      expect(fetched().filter((path) => path === BALANCE_PATH)).toHaveLength(1);

      expect(screen.getByTestId('staff-balance-amount')).toHaveTextContent('1,240.5 credits');
      expect(screen.getByTestId('staff-top-up-line')).toHaveTextContent('Automatic top-up is off.');
      // The tier's label comes from the version the org is on.
      expect(screen.getByText('Standard house tier, 20% markup')).toBeInTheDocument();
    });

    it('lists the org’s waiting AI charges from the balance read, asking for nothing more (t-1233)', async () => {
      charging.way = 'prepaid_unit';
      serve({
        ...prepaidBodies,
        [BALANCE_PATH]: {
          ...BALANCE,
          waitingCharges: [
            {
              costLogId: 'cost-1',
              operation: 'chat',
              activityKey: null,
              occurredAt: '2026-12-09T09:30:00.000Z',
              firstFailedAt: '2026-12-09T09:31:00.000Z',
              lastFailedAt: '2026-12-10T09:31:00.000Z',
              lastError: 'P2034',
            },
          ],
          waitingChargesTotal: 1,
        },
      });

      render(await OrgPage({ params }));

      expect(screen.getByTestId('org-waiting-charges')).toHaveTextContent('1 AI charge waiting');
      expect(fetched().filter((path) => path.includes('waiting'))).toEqual([]);
      expect(fetched().filter((path) => path === BALANCE_PATH)).toHaveLength(1);
    });

    it('lists the refunds waiting for a decision from the balance read, asking for nothing more (t-1239)', async () => {
      charging.way = 'prepaid_unit';
      serve({
        ...prepaidBodies,
        [BALANCE_PATH]: {
          ...BALANCE,
          refundRecords: [
            {
              id: 'rev-1',
              kind: 'REFUND',
              amountMinor: '2000',
              currency: 'gbp',
              reason: null,
              note: null,
              learnedAt: '2026-12-12T09:30:00.000Z',
              failedAt: null,
              removedMicros: null,
              payment: {
                id: 'pay-1',
                packKey: 'starter',
                topUp: false,
                currency: 'gbp',
                amountMinor: '4000',
              },
              credits: null,
            },
          ],
        },
      });

      render(await OrgPage({ params }));

      expect(screen.getByTestId('org-refund-decisions')).toHaveTextContent(
        '1 refund waiting for a decision'
      );
      expect(fetched().filter((path) => path.includes('refund'))).toEqual([]);
      expect(fetched().filter((path) => path === BALANCE_PATH)).toHaveLength(1);
    });

    it('filters and pages the movements from ?ledger= and ?ledgerBefore=', async () => {
      charging.way = 'prepaid_unit';
      const filtered = `${BALANCE_PATH}?group=ai_use&cursor=abc`;
      serve({ ...prepaidBodies, [filtered]: { ...BALANCE, nextCursor: 'next1' } });

      render(
        await OrgPage({
          params,
          searchParams: Promise.resolve({ ledger: 'ai_use', ledgerBefore: 'abc' }),
        })
      );

      expect(fetched()).toContain(filtered);
      expect(fetched()).not.toContain(BALANCE_PATH);
      const here = `/admin/orgs/${ID}`;
      expect(screen.getByRole('link', { name: 'Older' })).toHaveAttribute(
        'href',
        `${here}?ledger=ai_use&ledgerBefore=next1#ai-balance`
      );
      // Back to the first page keeps the filter.
      expect(screen.getByRole('link', { name: 'Newest' })).toHaveAttribute(
        'href',
        `${here}?ledger=ai_use#ai-balance`
      );
      expect(screen.getByRole('link', { name: 'All' })).toHaveAttribute(
        'href',
        `${here}#ai-balance`
      );
      expect(screen.getByRole('link', { name: 'Refunds and disputes' })).toHaveAttribute(
        'href',
        `${here}?ledger=refunds_disputes#ai-balance`
      );
      expect(screen.getByRole('link', { name: 'AI use' })).toHaveAttribute('aria-current', 'true');
    });

    it('offers no Newest link on the first page, and no Older when there are no more', async () => {
      charging.way = 'prepaid_unit';
      serve(prepaidBodies);

      render(await OrgPage({ params }));

      expect(screen.queryByRole('link', { name: 'Newest' })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Older' })).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'All' })).toHaveAttribute('aria-current', 'true');
    });

    it.each([
      ['an unknown ledger kind', { ledger: 'bogus' }],
      ['a repeated ledger kind', { ledger: ['ai_use', 'expiry'] }],
      ['a cursor that is not an entry id', { ledgerBefore: 'Bad Cursor!' }],
      ['a repeated cursor', { ledgerBefore: ['abc', 'def'] }],
      ['an over-long cursor', { ledgerBefore: 'a'.repeat(65) }],
    ])('ignores %s', async (_name, searchParams) => {
      charging.way = 'prepaid_unit';
      serve(prepaidBodies);

      render(await OrgPage({ params, searchParams: Promise.resolve(searchParams) }));

      expect(fetched().filter((path) => path.includes('/balance'))).toEqual([BALANCE_PATH]);
    });

    it('links the CSV export for this org, from the start, not its account’s creation which an earlier entry can precede, to tomorrow', async () => {
      charging.way = 'prepaid_unit';
      serve(prepaidBodies);

      render(await OrgPage({ params }));

      const href = screen.getByRole('link', { name: 'Download as CSV' }).getAttribute('href');
      expect(href).toMatch(
        new RegExp(
          `^/api/v1/admin/billing/ledger/export\\?orgId=${ID}&from=2000-01-01&to=\\d{4}-\\d{2}-\\d{2}$`
        )
      );
      const to = new Date(`${href?.split('to=')[1]}T00:00:00.000Z`).getTime();
      expect(to).toBeGreaterThan(Date.now());
      expect(to - Date.now()).toBeLessThanOrEqual(48 * 60 * 60 * 1000);
    });

    it('says the pricing could not be loaded, and still shows the balance', async () => {
      charging.way = 'prepaid_unit';
      serve({ ...prepaidBodies, [PRICING_PATH]: 500 });

      render(await OrgPage({ params }));

      expect(
        screen.getByText("The org's AI pricing could not be loaded. Reload the page to try again.")
      ).toBeInTheDocument();
      expect(screen.queryByTestId('org-ai-pricing')).not.toBeInTheDocument();
      expect(screen.getByTestId('staff-balance-amount')).toBeInTheDocument();
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), undefined, {
        path: PRICING_PATH,
        status: 500,
        code: 'INTERNAL_ERROR',
      });
    });

    it('says the balance could not be loaded, and still shows the pricing', async () => {
      charging.way = 'prepaid_unit';
      serve({ ...prepaidBodies, [BALANCE_PATH]: 500 });

      render(await OrgPage({ params }));

      expect(
        screen.getByText("The org's AI balance could not be loaded. Reload the page to try again.")
      ).toBeInTheDocument();
      expect(screen.queryByTestId('org-ai-balance')).not.toBeInTheDocument();
      expect(screen.getByTestId('org-ai-pricing')).toBeInTheDocument();
    });

    it('shows the balance with a "could not be loaded" top-up line when only the top-up fails', async () => {
      charging.way = 'prepaid_unit';
      serve({ ...prepaidBodies, [TOP_UP_PATH]: 500 });

      render(await OrgPage({ params }));

      expect(screen.getByTestId('staff-top-up-line')).toHaveTextContent(
        'Automatic top-up could not be loaded.'
      );
      expect(screen.getByTestId('staff-balance-amount')).toBeInTheDocument();
    });

    it('names the tier by its key when the version’s tiers could not be loaded', async () => {
      charging.way = 'prepaid_unit';
      serve({ ...prepaidBodies, [VERSION_PATH]: 500 });

      render(await OrgPage({ params }));

      expect(screen.getByText('standard, 20% markup')).toBeInTheDocument();
    });

    it('does not ask for the version’s tiers when the org has no current version', async () => {
      charging.way = 'prepaid_unit';
      serve({ ...prepaidBodies, [PRICING_PATH]: { ...PRICING, current: null } });

      render(await OrgPage({ params }));

      expect(fetched()).not.toContain(VERSION_PATH);
      expect(screen.getAllByText('No price list is published yet')).toHaveLength(4);
    });

    it('offers only published versions to pin to', async () => {
      charging.way = 'prepaid_unit';
      serve(prepaidBodies);

      render(await OrgPage({ params }));

      const pin = within(screen.getByTestId('pricing-row-version_pin')).getByRole('button', {
        name: 'Pin to a version',
      });
      fireEvent.click(pin);
      const options = within(screen.getByRole('dialog'))
        .getAllByRole('option')
        .map((option) => option.textContent);
      // Version 4 is a draft.
      expect(options).toEqual(['Follow the current version', 'Version 3']);
    });
  });
});
