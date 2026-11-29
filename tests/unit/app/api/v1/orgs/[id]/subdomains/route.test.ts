/**
 * Unit Tests: /api/v1/orgs/[id]/subdomains and /[subdomainId] (§140 t-1136)
 *
 * Runs the REAL `withAuth`, the REAL default policy (asked about
 * `{ kind: 'org.subdomains' }`), the REAL `resolveOrgResource` and the REAL
 * subdomain rules over the in-memory store (`tests/helpers/subdomain-store.ts`),
 * so who is admitted and what is written are both under test. Only the
 * membership read, the session and the audit writer are doubles.
 *
 * `TENANCY_MODE=multi`, so the guard reads and verifies the membership on
 * every request (`memberOf` arms that read).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { PLATFORM_ADMIN_ROLE } from '@/lib/auth/roles';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { createSubdomainStore, orgRow } from '@/tests/helpers/subdomain-store';

const mockEnv = vi.hoisted(() => ({
  TENANCY_MODE: 'multi',
  BETTER_AUTH_URL: 'https://app.example.com',
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

const db = vi.hoisted((): { current: unknown } => ({ current: null }));
const guardDb = vi.hoisted(() => ({
  orgMembership: { findUnique: vi.fn() },
  aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db.current;
  },
}));

const mockAudit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: mockAudit }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));
vi.mock('@/lib/tenancy/subdomain-notices', () => ({ emailOwnersPrimaryRemoved: vi.fn() }));

import { GET, POST } from '@/app/api/v1/orgs/[id]/subdomains/route';
import { DELETE, PATCH } from '@/app/api/v1/orgs/[id]/subdomains/[subdomainId]/route';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { subdomainClaimLimiter } from '@/lib/security/rate-limit';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';

let rows: ReturnType<typeof createSubdomainStore>['rows'];

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null) {
  const base = createMockAuthSession();
  return { session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

function memberOf(role: string) {
  guardDb.orgMembership.findUnique.mockResolvedValue({ role, org: { status: 'ACTIVE' } });
}

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;

function call(
  handler: unknown,
  method: string,
  path: string,
  routeParams: Record<string, string>,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  const request = new Request(`http://localhost/api/v1/orgs/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as NextRequest;
  return (handler as Handler)(request, {
    params: Promise.resolve(routeParams) as Promise<never>,
  });
}

const list = (orgId = ORG) => call(GET, 'GET', `${orgId}/subdomains`, { id: orgId });
const claim = (name: unknown, orgId = ORG, headers: Record<string, string> = {}) =>
  call(POST, 'POST', `${orgId}/subdomains`, { id: orgId }, { name }, headers);
const release = (subdomainId: string, orgId = ORG) =>
  call(DELETE, 'DELETE', `${orgId}/subdomains/${subdomainId}`, { id: orgId, subdomainId });
const makePrimary = (subdomainId: string, body: unknown = { primary: true }, orgId = ORG) =>
  call(PATCH, 'PATCH', `${orgId}/subdomains/${subdomainId}`, { id: orgId, subdomainId }, body);

async function json(res: Response) {
  return JSON.parse(await res.text());
}

beforeEach(() => {
  vi.clearAllMocks();
  const store = createSubdomainStore();
  rows = store.rows;
  db.current = { ...store.prisma, ...guardDb };
  rows.orgs.push(
    orgRow(ORG, { subdomainsLimit: 3 }),
    orgRow(ELSEWHERE, { subdomainsLimit: 3 }),
    orgRow(INSTALL_ORG_ID)
  );
  guardDb.aiApiKey.findFirst.mockResolvedValue(null);
  // The claim cap is per org and outlives a test; each starts with it empty.
  subdomainClaimLimiter.reset(`subdomain-claim:org:${ORG}`);
});

describe('admission', () => {
  it.each([ORG_OWNER_ROLE, ORG_ADMIN_ROLE])(
    'lets an org %s acting in it claim and list',
    async (role) => {
      mockGetSession.mockResolvedValue(session('USER', ORG));
      memberOf(role);

      const res = await claim('acme');
      expect(res.status).toBe(201);
      expect((await json(res)).data).toMatchObject({
        subdomain: { name: 'acme', status: 'LIVE', primary: true, orgId: ORG },
        reclaimed: false,
      });

      const listed = await json(await list());
      expect(listed.data).toMatchObject({ orgId: ORG, used: 1, limit: 3 });
      expect(listed.data.subdomains).toHaveLength(1);
    }
  );

  it('refuses an org MEMBER, writing nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(DEFAULT_ORG_ROLE);
    expect((await claim('acme')).status).toBe(403);
    expect(rows.subdomains).toHaveLength(0);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('refuses an OWNER of another org naming this one', async () => {
    mockGetSession.mockResolvedValue(session('USER', ELSEWHERE));
    memberOf(ORG_OWNER_ROLE);
    expect((await claim('acme')).status).toBe(403);
    expect(rows.subdomains).toHaveLength(0);
  });

  it('refuses a platform admin acting in the install org: staff use the admin API', async () => {
    mockGetSession.mockResolvedValue(session(PLATFORM_ADMIN_ROLE, INSTALL_ORG_ID));
    memberOf(ORG_OWNER_ROLE);
    const res = await claim('acme');
    expect(res.status).toBe(403);
    expect((await json(res)).error.message).toMatch(/Switch to this organisation/);
    expect(rows.subdomains).toHaveLength(0);
  });

  it('answers 401 with no session', async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await list()).status).toBe(401);
  });
});

describe('POST — claiming', () => {
  beforeEach(() => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_OWNER_ROLE);
  });

  it('audits a claim in the org', async () => {
    await claim('acme');
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'subdomain.claim',
        entityType: 'subdomain',
        entityName: 'acme',
        actingOrgId: ORG,
      })
    );
  });

  it('answers a refused name with its class only', async () => {
    rows.subdomains.push({
      id: 'cmsub0000000000000000theirs',
      orgId: ELSEWHERE,
      name: 'taken-name',
      status: 'LIVE',
      primaryOrgId: ELSEWHERE,
    });
    const taken = await claim('taken-name');
    expect(taken.status).toBe(409);
    expect((await json(taken)).error).toMatchObject({
      code: 'SUBDOMAIN_UNAVAILABLE',
      message: 'That name is taken',
      details: { reason: 'taken' },
    });

    const reserved = await json(await claim('admin'));
    expect(reserved.error).toMatchObject({
      message: 'That name is not allowed',
      details: { reason: 'not_allowed' },
    });
    expect(JSON.stringify(reserved)).not.toMatch(/reserved|block/i);

    // The install host's own label, `app` from BETTER_AUTH_URL, is the same class.
    expect((await json(await claim('app'))).error.details).toEqual({ reason: 'not_allowed' });
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('caps claims at 10 an hour per org, counting refused ones', async () => {
    const FRESH = 'cmorg0000000000000000fresh';
    subdomainClaimLimiter.reset(`subdomain-claim:org:${FRESH}`);
    rows.orgs.push(orgRow(FRESH, { subdomainsLimit: 50 }));
    mockGetSession.mockResolvedValue(session('USER', FRESH));
    for (let i = 0; i < 10; i++) {
      expect((await claim(`name-${i}`, FRESH)).status).not.toBe(429);
    }
    const res = await claim('one-more', FRESH);
    expect(res.status).toBe(429);
    expect(rows.subdomains.some((r) => r.name === 'one-more')).toBe(false);
  });

  it('refuses a body with no name as a validation error', async () => {
    expect((await claim(undefined)).status).toBe(400);
  });

  it('refuses an API key: managing names needs a browser session', async () => {
    mockGetSession.mockResolvedValue(null);
    const res = await claim('acme', ORG, {
      authorization: 'Bearer sk_deadbeefdeadbeefdeadbeefdeadbeef',
    });
    expect([401, 403]).toContain(res.status);
    expect(rows.subdomains).toHaveLength(0);
  });
});

describe('PATCH and DELETE — the primary, and releasing', () => {
  beforeEach(() => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
  });

  it('moves the primary, then releases the old one into a 90-day hold', async () => {
    const first = (await json(await claim('first'))).data.subdomain;
    const second = (await json(await claim('second'))).data.subdomain;

    const refusedRelease = await release(first.id);
    expect(refusedRelease.status).toBe(409);
    expect((await json(refusedRelease)).error.code).toBe('SUBDOMAIN_PRIMARY_IN_USE');

    const moved = await makePrimary(second.id);
    expect(moved.status).toBe(200);
    expect((await json(moved)).data.subdomain).toMatchObject({ name: 'second', primary: true });

    const released = await release(first.id);
    expect(released.status).toBe(200);
    expect((await json(released)).data.released).toMatchObject({ name: 'first' });
    expect(rows.holds).toEqual([expect.objectContaining({ name: 'first', orgId: ORG })]);
    expect(mockAudit.mock.calls.map(([e]) => e.action)).toEqual([
      'subdomain.claim',
      'subdomain.claim',
      'subdomain.set_primary',
      'subdomain.release',
    ]);
  });

  it('reclaims a released name by claiming it again', async () => {
    const only = (await json(await claim('acme'))).data.subdomain;
    await release(only.id);
    const res = await json(await claim('acme'));
    expect(res.data).toMatchObject({ reclaimed: true, subdomain: { name: 'acme' } });
    expect(mockAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'subdomain.reclaim' })
    );
  });

  it('frees a name awaiting review at once, and audits it with no hold', async () => {
    rows.subdomains.push({
      id: 'cmsub000000000000000000held',
      orgId: ORG,
      name: 'pending',
      status: 'HELD_FOR_REVIEW',
      primaryOrgId: null,
    });
    const res = await release('cmsub000000000000000000held');
    expect(res.status).toBe(200);
    expect((await json(res)).data.released).toEqual({ name: 'pending', heldUntil: null });
    expect(rows.holds).toHaveLength(0);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'subdomain.release',
        metadata: { orgId: ORG, heldUntil: null },
      })
    );
  });

  it('refuses a PATCH that does not say primary: true', async () => {
    const only = (await json(await claim('acme'))).data.subdomain;
    expect((await makePrimary(only.id, { primary: false })).status).toBe(400);
  });

  it('does not find another org’s name', async () => {
    rows.subdomains.push({
      id: 'cmsub0000000000000000theirs',
      orgId: ELSEWHERE,
      name: 'theirs',
      status: 'LIVE',
      primaryOrgId: ELSEWHERE,
    });
    expect((await release('cmsub0000000000000000theirs')).status).toBe(404);
    expect(rows.subdomains).toHaveLength(1);
  });
});
