/**
 * Unit Tests: /api/v1/admin/subdomains/** — platform staff's review queue,
 * approve, refuse, revoke, blocked names and holds (§140 t-1136)
 *
 * Runs the REAL `withAdminAuth`, the REAL install-org rule for writes
 * (`assertStaffMayChangeSubdomains` → `mayChangeOrgCommercialSettings`) and
 * the REAL subdomain rules over the in-memory store. Only the membership
 * read, the session and the audit writer are doubles.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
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
const notices = vi.hoisted(() => ({ emailOwnersPrimaryRemoved: vi.fn() }));
vi.mock('@/lib/tenancy/subdomain-notices', () => notices);

import { GET as listQueue } from '@/app/api/v1/admin/subdomains/route';
import { POST as approve } from '@/app/api/v1/admin/subdomains/[subdomainId]/approve/route';
import { POST as refuse } from '@/app/api/v1/admin/subdomains/[subdomainId]/refuse/route';
import { POST as revoke } from '@/app/api/v1/admin/subdomains/[subdomainId]/revoke/route';
import { GET as listBlocked, POST as block } from '@/app/api/v1/admin/subdomains/blocked/route';
import { DELETE as unblock } from '@/app/api/v1/admin/subdomains/blocked/[name]/route';
import { DELETE as clearHold } from '@/app/api/v1/admin/subdomains/holds/[name]/route';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';
const HELD = 'cmsub00000000000000000held';
const LIVE_PRIMARY = 'cmsub0000000000000000prime';
const LIVE_OTHER = 'cmsub0000000000000000other';
const DAY = 24 * 60 * 60 * 1000;

let rows: ReturnType<typeof createSubdomainStore>['rows'];

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null) {
  const base = createMockAuthSession();
  return { session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

function asStaff(activeOrgId: string = INSTALL_ORG_ID) {
  mockGetSession.mockResolvedValue(session(PLATFORM_ADMIN_ROLE, activeOrgId));
  guardDb.orgMembership.findUnique.mockResolvedValue({
    role: ORG_OWNER_ROLE,
    org: { status: 'ACTIVE' },
  });
}

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;

function call(
  handler: unknown,
  method: string,
  path: string,
  routeParams: Record<string, string> = {},
  body?: unknown
) {
  const request = new Request(`http://localhost/api/v1/admin/subdomains${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as NextRequest;
  return (handler as Handler)(request, {
    params: Promise.resolve(routeParams) as Promise<never>,
  });
}

async function json(res: Response) {
  return JSON.parse(await res.text());
}

beforeEach(() => {
  vi.clearAllMocks();
  const store = createSubdomainStore();
  rows = store.rows;
  db.current = { ...store.prisma, ...guardDb };
  rows.orgs.push(orgRow(ORG, { subdomainsLimit: 3 }), orgRow(INSTALL_ORG_ID));
  guardDb.aiApiKey.findFirst.mockResolvedValue(null);
  const base = { orgId: ORG, claimedById: null, reviewedById: null, reviewedAt: null };
  rows.subdomains.push(
    {
      ...base,
      id: LIVE_PRIMARY,
      name: 'acme',
      status: 'LIVE',
      primaryOrgId: ORG,
      liveAt: new Date(Date.now() - 3 * DAY),
      createdAt: new Date(Date.now() - 3 * DAY),
    },
    {
      ...base,
      id: LIVE_OTHER,
      name: 'acme-two',
      status: 'LIVE',
      primaryOrgId: null,
      liveAt: new Date(Date.now() - DAY),
      createdAt: new Date(Date.now() - DAY),
    },
    {
      ...base,
      id: HELD,
      name: 'held-name',
      status: 'HELD_FOR_REVIEW',
      primaryOrgId: null,
      liveAt: null,
      createdAt: new Date(),
    }
  );
});

describe('who may', () => {
  it('refuses a non-admin every route', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    guardDb.orgMembership.findUnique.mockResolvedValue({
      role: ORG_OWNER_ROLE,
      org: { status: 'ACTIVE' },
    });
    expect((await call(listQueue, 'GET', '')).status).toBe(403);
    expect((await call(approve, 'POST', `/${HELD}/approve`, { subdomainId: HELD })).status).toBe(
      403
    );
    expect(rows.subdomains.find((r) => r.id === HELD)?.status).toBe('HELD_FOR_REVIEW');
  });

  it('refuses staff acting inside a customer’s org: the routes are the install org’s', async () => {
    asStaff(ORG);
    expect((await call(listQueue, 'GET', '')).status).toBe(403);
    expect((await call(approve, 'POST', `/${HELD}/approve`, { subdomainId: HELD })).status).toBe(
      403
    );
    expect(rows.subdomains.find((r) => r.id === HELD)?.status).toBe('HELD_FOR_REVIEW');
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('the review queue', () => {
  beforeEach(() => asStaff());

  it('lists held names by default, each with its org', async () => {
    const body = await json(await call(listQueue, 'GET', ''));
    expect(body.data).toEqual([
      expect.objectContaining({
        id: HELD,
        name: 'held-name',
        org: expect.objectContaining({ id: ORG }),
      }),
    ]);
    expect(body.meta).toMatchObject({ total: 1 });
  });

  it('approves a held name: it goes live and is audited against its org', async () => {
    const res = await call(approve, 'POST', `/${HELD}/approve`, { subdomainId: HELD });
    expect(res.status).toBe(200);
    expect((await json(res)).data.subdomain).toMatchObject({ status: 'LIVE', primary: false });
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'subdomain.approve', actingOrgId: ORG })
    );
  });

  it('lists one org’s names with orgId, and none of another’s', async () => {
    const OTHER = 'cmorg00000000000000second';
    rows.orgs.push(orgRow(OTHER));
    rows.subdomains.push({
      id: 'cmsub000000000000000second',
      orgId: OTHER,
      name: 'second-org',
      status: 'LIVE',
      primaryOrgId: OTHER,
      liveAt: new Date(),
      createdAt: new Date(),
      claimedById: null,
      reviewedById: null,
      reviewedAt: null,
    });
    const body = await json(await call(listQueue, 'GET', `?status=LIVE&orgId=${ORG}`));
    expect(body.data.map((r: { name: string }) => r.name)).toEqual(['acme', 'acme-two']);
    expect(body.meta).toMatchObject({ total: 2 });
    const all = await json(await call(listQueue, 'GET', '?status=LIVE'));
    expect(all.meta).toMatchObject({ total: 3 });
  });

  it('refuses a held name: freed with no hold, the reason on the audit entry', async () => {
    const res = await call(
      refuse,
      'POST',
      `/${HELD}/refuse`,
      { subdomainId: HELD },
      { reason: 'Looks like a bank' }
    );
    expect(res.status).toBe(200);
    expect(rows.subdomains.some((r) => r.id === HELD)).toBe(false);
    expect(rows.holds).toHaveLength(0);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'subdomain.refuse',
        actingOrgId: ORG,
        metadata: { orgId: ORG, reason: 'Looks like a bank' },
      })
    );
  });

  it('refuses a refusal with no reason, and keeps the name awaiting review', async () => {
    const res = await call(refuse, 'POST', `/${HELD}/refuse`, { subdomainId: HELD }, {});
    expect(res.status).toBe(400);
    expect(rows.subdomains.find((r) => r.id === HELD)?.status).toBe('HELD_FOR_REVIEW');
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('revoking and blocking', () => {
  beforeEach(() => asStaff());

  it('revoking the primary promotes the oldest live name and tells the owners', async () => {
    const res = await call(revoke, 'POST', `/${LIVE_PRIMARY}/revoke`, {
      subdomainId: LIVE_PRIMARY,
    });
    expect(res.status).toBe(200);
    expect((await json(res)).data.revoked).toMatchObject({
      wasPrimary: true,
      newPrimary: 'acme-two',
    });
    expect(rows.subdomains.find((r) => r.id === LIVE_OTHER)?.primaryOrgId).toBe(ORG);
    expect(rows.holds).toEqual([expect.objectContaining({ name: 'acme', revoked: true })]);
    expect(notices.emailOwnersPrimaryRemoved).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'subdomain.revoke', actingOrgId: ORG })
    );
  });

  it('blocks a name, taking it from its org, and audits both', async () => {
    const res = await call(block, 'POST', '/blocked', {}, { name: 'acme', reason: 'trademark' });
    expect(res.status).toBe(201);
    expect((await json(res)).data.takenAway).toMatchObject({ orgId: ORG, newPrimary: 'acme-two' });
    expect(mockAudit.mock.calls.map(([e]) => e.action)).toEqual([
      'subdomain_name.block',
      'subdomain.revoke',
    ]);
    const blocked = await json(await call(listBlocked, 'GET', '/blocked'));
    expect(blocked.data.blocked).toEqual([
      expect.objectContaining({ name: 'acme', reason: 'trademark' }),
    ]);
  });

  it('refuses a block with no reason', async () => {
    expect((await call(block, 'POST', '/blocked', {}, { name: 'acme' })).status).toBe(400);
    expect(rows.blocked).toHaveLength(0);
  });

  it('unblocks a name, and 404s one that is not blocked', async () => {
    await call(block, 'POST', '/blocked', {}, { name: 'spare', reason: 'abuse' });
    expect((await call(unblock, 'DELETE', '/blocked/spare', { name: 'spare' })).status).toBe(200);
    expect(rows.blocked).toHaveLength(0);
    expect((await call(unblock, 'DELETE', '/blocked/spare', { name: 'spare' })).status).toBe(404);
  });

  it('clears a revoked name’s hold, and 404s a name with none', async () => {
    await call(revoke, 'POST', `/${LIVE_OTHER}/revoke`, { subdomainId: LIVE_OTHER });
    const res = await call(clearHold, 'DELETE', '/holds/acme-two', { name: 'acme-two' });
    expect(res.status).toBe(200);
    expect((await json(res)).data.cleared).toMatchObject({ orgId: ORG, revoked: true });
    expect(rows.holds).toHaveLength(0);
    expect((await call(clearHold, 'DELETE', '/holds/nothing', { name: 'nothing' })).status).toBe(
      404
    );
  });
});
