/**
 * Unit Tests: DELETE /api/v1/orgs/[id]/invitations/[email] (t-1172)
 *
 * Runs the REAL `withAuth`, default policy, `resolveOrgResource`,
 * `withdrawInvitation` and the invitation-token helpers, with Prisma mocked
 * at the delegates, so the org and platform-invitation filtering is the
 * code's own, not a mock's.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { PLATFORM_ADMIN_ROLE } from '@/lib/auth/roles';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const mockEnv = vi.hoisted(() => ({
  TENANCY_MODE: 'single',
  NEXT_PUBLIC_APP_URL: 'http://app.test',
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    user: { findUnique: vi.fn(), findMany: vi.fn() },
    org: { findUnique: vi.fn() },
    orgMembership: { findUnique: vi.fn() },
    verification: { findMany: vi.fn(), deleteMany: vi.fn() },
    aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  },
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: vi.fn() }));
vi.mock('@/lib/security/ip', () => ({ getClientIP: vi.fn(() => '127.0.0.1') }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

import { DELETE } from '@/app/api/v1/orgs/[id]/invitations/[email]/route';
import { prisma } from '@/lib/db/client';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';
const OTHER_ORG = 'cmorg0000000000000000org2';
const USER_ID = 'cmjbv4i3x00003wsloputgwul';
const EMAIL = 'jane@example.com';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null) {
  const base = createMockAuthSession();
  return {
    session: { ...base.session, activeOrgId },
    user: { ...base.user, role },
  };
}

function memberOf(role: string) {
  vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue({
    role,
    org: { status: 'ACTIVE' },
  } as never);
}

const FUTURE = new Date(Date.now() + 86_400_000);
const PAST = new Date(Date.now() - 86_400_000);

function row(id: string, metadata: Record<string, unknown>, expiresAt = FUTURE) {
  return {
    id,
    expiresAt,
    metadata: {
      name: 'Jane Doe',
      role: 'USER',
      invitedBy: USER_ID,
      invitedAt: '2026-11-20T00:00:00.000Z',
      ...metadata,
    },
  };
}

/** The rows the store holds for the address, across every org. */
function stored(...rows: ReturnType<typeof row>[]) {
  vi.mocked(prisma.verification.findMany).mockResolvedValue(rows as never);
}

function del(orgId = ORG, email = EMAIL, headers: Record<string, string> = {}) {
  const request = new Request(
    `http://localhost/api/v1/orgs/${orgId}/invitations/${encodeURIComponent(email)}`,
    { method: 'DELETE', headers }
  ) as unknown as NextRequest;
  return DELETE(request, { params: Promise.resolve({ id: orgId, email }) });
}

const json = async (res: Response) => JSON.parse(await res.text());

/** The row ids the route deleted, or undefined when it deleted nothing. */
function deletedIds() {
  const where = vi.mocked(prisma.verification.deleteMany).mock.calls[0]?.[0]?.where as
    { id: { in: string[] } } | undefined;
  return where?.id.in;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TENANCY_MODE = 'single';
  vi.mocked(prisma.aiApiKey.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.org.findUnique).mockResolvedValue({
    id: ORG,
    name: 'Acme Org',
    status: 'ACTIVE',
  } as never);
  vi.mocked(prisma.verification.deleteMany).mockResolvedValue({ count: 1 });
});

describe('DELETE /api/v1/orgs/[id]/invitations/[email] — withdrawing', () => {
  it("lets an org ADMIN withdraw their org's MEMBER invitation, leaving another org's for the address", async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(row('ours', { orgId: ORG }), row('theirs', { orgId: OTHER_ORG }));

    const res = await del();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toEqual({ orgId: ORG, email: EMAIL, withdrawn: true });
    expect(prisma.verification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { identifier: `invitation:${EMAIL}` } })
    );
    expect(deletedIds()).toEqual(['ours']);
  });

  it('withdraws an expired row with the live one, and audits the newest row’s role', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    // The store answers newest first, as the route asks it to.
    stored(row('live', { orgId: ORG, orgRole: ORG_ADMIN_ROLE }), row('old', { orgId: ORG }, PAST));

    const res = await del();

    expect(res.status).toBe(200);
    expect(prisma.verification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: 'desc' } })
    );
    expect(deletedIds()).toEqual(['live', 'old']);
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { orgId: ORG, orgRole: ORG_ADMIN_ROLE } })
    );
  });

  it('writes an audit row naming the org and the role, but not the invitee’s address', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(row('ours', { orgId: ORG, orgRole: ORG_ADMIN_ROLE }));

    await del();

    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'invitation.withdraw',
        entityType: 'invitation',
        actingOrgId: ORG,
        metadata: { orgId: ORG, orgRole: ORG_ADMIN_ROLE },
      })
    );
    expect(JSON.stringify(vi.mocked(logAdminAction).mock.calls[0][0])).not.toContain(EMAIL);
  });

  it('matches the address as stored: trimmed and lowercased, and decoded once more', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(row('ours', { orgId: ORG }));

    const res = await del(ORG, encodeURIComponent('Jane@Example.com'));

    expect(res.status).toBe(200);
    expect(prisma.verification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { identifier: `invitation:${EMAIL}` } })
    );
  });

  it('answers 400 for a segment with a malformed percent-escape, reading nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await del(ORG, 'jane%E0%A4%A@example.com');

    expect(res.status).toBe(400);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });

  it('answers 400 for a segment that is not an email address, reading nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await del(ORG, 'not-an-email');

    expect(res.status).toBe(400);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/orgs/[id]/invitations/[email] — what is not the org’s', () => {
  it("answers 404 when the address's only invitation is another org's, deleting nothing", async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(row('theirs', { orgId: OTHER_ORG }));

    const res = await del();
    const body = await json(res);

    expect(res.status).toBe(404);
    expect(body.error.code).toBe('INVITATION_NOT_FOUND');
    expect(prisma.verification.deleteMany).not.toHaveBeenCalled();
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it('answers 404 for a platform invitation into the org, leaving it for Users', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_OWNER_ROLE);
    stored(row('platform', { orgId: ORG, role: PLATFORM_ADMIN_ROLE }));

    const res = await del();

    expect(res.status).toBe(404);
    expect(prisma.verification.deleteMany).not.toHaveBeenCalled();
  });

  it('answers 404 for a row whose metadata cannot be read', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_OWNER_ROLE);
    vi.mocked(prisma.verification.findMany).mockResolvedValue([
      { id: 'broken', metadata: { junk: 1 } },
    ] as never);

    const res = await del();

    expect(res.status).toBe(404);
    expect(prisma.verification.deleteMany).not.toHaveBeenCalled();
  });

  it('answers 404 on the install org, whose invitations are all the platform’s', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));
    stored(row('install', { orgId: INSTALL_ORG_ID }));

    const res = await del(INSTALL_ORG_ID);

    expect(res.status).toBe(404);
    expect(prisma.verification.deleteMany).not.toHaveBeenCalled();
  });

  it('answers 404 when the row went between the read and the delete', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(row('ours', { orgId: ORG }));
    vi.mocked(prisma.verification.deleteMany).mockResolvedValue({ count: 0 });

    const res = await del();

    expect(res.status).toBe(404);
    expect(logAdminAction).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/orgs/[id]/invitations/[email] — OWNER invitations', () => {
  it('refuses an org ADMIN withdrawing an OWNER invitation with OWNER_STANDING, deleting nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(row('owner', { orgId: ORG, orgRole: ORG_OWNER_ROLE }));

    const res = await del();
    const body = await json(res);

    expect(res.status).toBe(403);
    expect(body.error.code).toBe('OWNER_STANDING');
    expect(prisma.verification.deleteMany).not.toHaveBeenCalled();
  });

  it('lets an org ADMIN clear an expired OWNER invitation, which can make no one an owner', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    stored(
      row('member', { orgId: ORG }),
      row('dead-owner', { orgId: ORG, orgRole: ORG_OWNER_ROLE }, PAST)
    );

    const res = await del();

    expect(res.status).toBe(200);
    expect(deletedIds()).toEqual(['member', 'dead-owner']);
  });

  it('lets an org OWNER withdraw an OWNER invitation', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_OWNER_ROLE);
    stored(row('owner', { orgId: ORG, orgRole: ORG_OWNER_ROLE }));

    const res = await del();

    expect(res.status).toBe(200);
    expect(deletedIds()).toEqual(['owner']);
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { orgId: ORG, orgRole: ORG_OWNER_ROLE } })
    );
  });

  it('lets a platform admin withdraw an OWNER invitation', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', null));
    stored(row('owner', { orgId: ORG, orgRole: ORG_OWNER_ROLE }));

    const res = await del();

    expect(res.status).toBe(200);
    expect(deletedIds()).toEqual(['owner']);
  });
});

describe('DELETE /api/v1/orgs/[id]/invitations/[email] — admission', () => {
  it('refuses a MEMBER of the org, reading nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(DEFAULT_ORG_ROLE);

    const res = await del();

    expect(res.status).toBe(403);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });

  it("refuses an ADMIN of org A who names org B's invitation", async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await del(OTHER_ORG);

    expect(res.status).toBe(403);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });

  it('returns 401 without a session', async () => {
    mockGetSession.mockResolvedValue(null);

    const res = await del();

    expect(res.status).toBe(401);
  });

  it('refuses an API-key caller even if the policy admits the key, reading nothing', async () => {
    vi.mocked(prisma.aiApiKey.findFirst).mockResolvedValue({
      id: 'cmkey000000000000000key1',
      userId: USER_ID,
      scopes: ['admin'],
      rateLimitRpm: null,
      expiresAt: null,
      createdAt: new Date(),
      orgId: null,
      user: {
        id: USER_ID,
        name: 'Key Owner',
        email: 'owner@example.com',
        emailVerified: true,
        image: null,
        role: PLATFORM_ADMIN_ROLE,
        accountType: 'HUMAN',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    } as never);

    const res = await del(ORG, EMAIL, {
      authorization: 'Bearer sk_deadbeefdeadbeefdeadbeefdeadbeef',
    });

    expect(res.status).toBe(403);
    expect((await json(res)).error.message).toMatch(/browser session/);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });
});
