// @vitest-environment happy-dom

/**
 * The staff org page against the request caps it is counted under (t-1227).
 *
 * `/admin/orgs/[id]` loads its sections from `/api/v1/admin/**` with
 * `serverFetch`, and each of those requests passes the proxy's rate limiter
 * keyed on the staff member's session. Every form on the page refreshes it
 * after a save, so one save costs the write and a whole load. This file
 * collects the requests one load really makes (the page runs; only the
 * network is faked), passes every one of them through the real
 * `applyRateLimit` with the real policy table and limiters, and reads which
 * section cap each one spent from the limiters themselves. The admin layout
 * around the page asks for three things of its own on every load (the config
 * health banner, the sidebar's count of subdomains held for review and its
 * count of executions); they are counted with each load, because the staff
 * member's browser sends them and they spend the same caps. Counted without
 * them, the first build of this fix passed here and still met a 429 on the
 * real page.
 *
 * The done-when: a load, three saves one after another and a reload inside
 * one minute meet no 429, and the admin tier's cap for other routes is
 * unchanged.
 *
 * @see app/admin/orgs/[id]/page.tsx
 * @see lib/security/rate-limit-policy.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiApiKey: { findFirst: vi.fn() },
    mcpApiKey: { findUnique: vi.fn() },
    aiAgentEmbedToken: { findUnique: vi.fn() },
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

// At `multi`, where the page loads the most: its two subdomain lists too.
vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  isMultiTenant: () => true,
}));

// Prepaid, where the page loads the most of the AI sections: pricing, the
// price list, the version's tiers, the balance and the top-up.
vi.mock('@/lib/billing/plans', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/plans')>()),
  aiCharging: () => ({ way: 'prepaid_unit' }),
}));

import OrgPage from '@/app/admin/orgs/[id]/page';
import { serverFetch } from '@/lib/api/server-fetch';
import { auth } from '@/lib/auth/config';
import { applyRateLimit } from '@/lib/security/rate-limit-middleware';
import { RATE_LIMIT_TIERS, resolveRateLimitTier } from '@/lib/security/rate-limit';
import { SECURITY_CONSTANTS } from '@/lib/security/constants';
import { apiFailure, apiSuccess } from '@/tests/helpers/api';
import { createMockSession } from '@/tests/types/mocks';

const ID = 'cmorg00000000000000grant';
const ORG = `/api/v1/admin/orgs/${ID}`;

/** Enough of each answer for the page to ask for everything it can. */
const BODIES: Record<string, unknown> = {
  [ORG]: { id: ID, slug: 'acme', name: 'Acme', status: 'ACTIVE', members: [{ id: 'u1' }] },
  [`${ORG}/pricing-terms`]: {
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
  },
  '/api/v1/admin/billing/price-book': {
    versions: [{ id: 'ver-3', number: 3, status: 'PUBLISHED' }],
  },
  '/api/v1/admin/orchestration/providers?page=1&limit=100': [],
  [`/api/v1/admin/subdomains?orgId=${ID}&status=LIVE&page=1&limit=100`]: [],
  [`/api/v1/admin/subdomains?orgId=${ID}&status=HELD_FOR_REVIEW&page=1&limit=100`]: [],
};

/**
 * What the admin layout asks for on every admin page, from the browser: the
 * config health banner (`config-health-global-banner.tsx`) and the sidebar's
 * two counts (`admin-sidebar.tsx`).
 */
const LAYOUT_PATHS = [
  '/api/v1/admin/config-health',
  '/api/v1/admin/subdomains?status=HELD_FOR_REVIEW&limit=1',
  '/api/v1/admin/orchestration/executions/counts?status=running',
];

/** Every tier a request can be counted under, built in. */
const TIERS = Object.keys(RATE_LIMIT_TIERS);
/** The tier this task adds for the page's own reads; absent before it. */
const ORG_READ_TIER = 'admin-org-read';

let userId = '';
const bucket = (tier: string) => `mw:${tier}:session-user:user:${userId}`;

/** What each tier has left for this staff member. */
function remaining(): Record<string, number> {
  const left: Record<string, number> = {};
  for (const tier of [...TIERS, ORG_READ_TIER]) {
    const limiter = resolveRateLimitTier(tier);
    if (limiter) left[tier] = limiter.peek(bucket(tier)).remaining;
  }
  return left;
}

interface Counted {
  method: string;
  path: string;
  /** The tier whose bucket the request spent, or `null` when it spent none. */
  tier: string | null;
  /** The 429, when the proxy refused it. */
  refused: boolean;
}

/** Pass one request through the proxy's limiter and say which cap it spent. */
async function send(method: string, path: string): Promise<Counted> {
  const before = remaining();
  const answer = await applyRateLimit(new NextRequest(`http://localhost:3000${path}`, { method }));
  const after = remaining();
  const tier = Object.keys(before).find((name) => after[name] < before[name]) ?? null;
  return { method, path, tier, refused: answer?.status === 429 };
}

/** The paths one load of the page asks for, in order. */
async function pathsOfOneLoad(): Promise<string[]> {
  vi.mocked(serverFetch).mockClear();
  await OrgPage({ params: Promise.resolve({ id: ID }) });
  return vi.mocked(serverFetch).mock.calls.map((call) => call[0]);
}

/** Load the page as the proxy sees it: every request it makes, counted. */
async function load(): Promise<Counted[]> {
  const counted: Counted[] = [];
  for (const path of [...(await pathsOfOneLoad()), ...LAYOUT_PATHS]) {
    counted.push(await send('GET', path));
  }
  return counted;
}

const countIn = (requests: Counted[], tier: string) =>
  requests.filter((request) => request.tier === tier).length;

describe('the staff org page against the request caps (t-1227)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // tests/setup.ts turns the limiter off for every other test.
    vi.stubEnv('RATE_LIMIT_BYPASS', '');
    // A fresh staff member per test, so no test shares a bucket.
    userId = `staff_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    vi.mocked(auth.api.getSession).mockResolvedValue(
      createMockSession({ user: { id: userId, role: 'ADMIN' } })
    );
    vi.mocked(serverFetch).mockImplementation(async (path: string) => {
      const body = BODIES[path];
      if (body === undefined) return apiFailure(404, 'NOT_FOUND');
      const meta = Array.isArray(body)
        ? { page: 1, limit: 100, total: body.length, totalPages: 1 }
        : undefined;
      return apiSuccess(body, meta);
    });
  });

  it('counts one load: its own reads under the org-read tier, the rest under admin', async () => {
    const requests = await load();

    // Every section the page shows at `multi` under a prepaid way, and the
    // version's tiers (16), and the layout's three: nothing was skipped by a
    // failed load.
    expect(requests).toHaveLength(19);
    expect(requests.every((request) => !request.refused)).toBe(true);

    // The org, its eight sections and its two subdomain lists: the page's
    // own reads, counted under a tier sized for a page.
    expect(
      requests
        .filter((request) => request.tier === ORG_READ_TIER)
        .map((request) => request.path)
        .sort()
    ).toEqual(
      [
        ORG,
        `${ORG}/balance`,
        `${ORG}/entitlements`,
        `${ORG}/meters`,
        `${ORG}/plan`,
        `${ORG}/pricing-terms`,
        `${ORG}/privacy`,
        `${ORG}/privacy-services`,
        `${ORG}/providers`,
        `/api/v1/admin/subdomains?orgId=${ID}&status=LIVE&page=1&limit=100`,
        `/api/v1/admin/subdomains?orgId=${ID}&status=HELD_FOR_REVIEW&page=1&limit=100`,
      ].sort()
    );
    // Routes other pages read too keep the admin tier: the price list and
    // the version's tiers, and the layout's config health and sidebar count.
    expect(countIn(requests, 'admin')).toBe(4);
    // The provider list, the org's usage and the sidebar's executions count,
    // under the orchestration tier as before; the top-up, an org's own
    // billing route, under the general API.
    expect(countIn(requests, 'orchestration')).toBe(3);
    expect(countIn(requests, 'api')).toBe(1);
  });

  it('lets a staff member load, save three forms one after another and reload inside a minute', async () => {
    const all: Counted[] = [];
    all.push(...(await load()));
    // Each form writes, then refreshes the page: a whole load.
    for (const [method, path] of [
      ['PATCH', `${ORG}/plan`],
      ['POST', `${ORG}/balance/grants`],
      ['PATCH', `${ORG}/meters`],
    ]) {
      const write = await send(method, path);
      expect(write.refused, `${method} ${path} answered 429`).toBe(false);
      // A write keeps the admin tier's cap: none gets a looser one.
      expect(write.tier, `${method} ${path}`).toBe('admin');
      all.push(write);
      all.push(...(await load()));
    }
    // And the staff member reloads.
    all.push(...(await load()));

    expect(all.filter((request) => request.refused)).toEqual([]);
    // Five loads and three writes, each within the cap it is counted under.
    expect(countIn(all, 'admin')).toBeLessThanOrEqual(SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ADMIN);
    expect(countIn(all, ORG_READ_TIER)).toBeLessThanOrEqual(
      SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ADMIN_ORG_READ
    );
  });

  it('leaves the admin tier at 30 a minute for every other route', async () => {
    expect(SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ADMIN).toBe(30);
    for (const [method, path] of [
      ['GET', '/api/v1/admin/users'],
      ['GET', '/api/v1/admin/orgs'],
      ['GET', `${ORG}/export`],
      ['GET', '/api/v1/admin/subdomains'],
      ['GET', '/api/v1/admin/billing/price-book'],
      ['PATCH', ORG],
      ['DELETE', ORG],
      ['PUT', `${ORG}/providers`],
      ['POST', `${ORG}/pricing-terms`],
      ['POST', `${ORG}/balance/adjustments`],
    ]) {
      const counted = await send(method, path);
      expect(counted.tier, `${method} ${path}`).toBe('admin');
    }
    const left = resolveRateLimitTier('admin')?.peek(bucket('admin'));
    expect(left?.limit).toBe(30);
  });
});
