/**
 * Unit Tests: POST /api/v1/orgs/[id]/invitations (§111 t-813), and GET (t-1172)
 *
 * Runs the REAL `withAuth`, default policy, entry rule, `resolveOrgResource`
 * and `checkInvitationInto`, with Prisma mocked at the delegates. The token
 * store, mailer and invite limiter are mocked at the module edge.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
    orgMembership: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    verification: { findMany: vi.fn() },
    aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  },
}));

vi.mock('@/lib/utils/invitation-token', async (importOriginal) => ({
  // The real rules (invitationOrgSlot, isPlatformInvitation); only the
  // store calls are mocked.
  ...(await importOriginal<typeof import('@/lib/utils/invitation-token')>()),
  generateInvitationToken: vi.fn(),
  updateInvitationToken: vi.fn(),
  pendingInvitationsFor: vi.fn(),
  INVITATION_IDENTIFIER_PREFIX: 'invitation:',
}));
vi.mock('@/lib/email/send', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/email/registry', () => ({ resolveEmailTemplate: vi.fn(() => null) }));
vi.mock('@/lib/security/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/security/rate-limit')>();
  return { ...actual, inviteLimiter: { check: vi.fn() } };
});
vi.mock('@/lib/security/ip', () => ({ getClientIP: vi.fn(() => '127.0.0.1') }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

import { GET, POST } from '@/app/api/v1/orgs/[id]/invitations/route';
import { prisma } from '@/lib/db/client';
import {
  generateInvitationToken,
  pendingInvitationsFor,
  updateInvitationToken,
} from '@/lib/utils/invitation-token';
import { sendEmail } from '@/lib/email/send';
import { resolveEmailTemplate } from '@/lib/email/registry';
import { inviteLimiter } from '@/lib/security/rate-limit';
import { METER_LIMIT_REASON } from '@/lib/tenancy/meters';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';
const OTHER_ORG = 'cmorg0000000000000000org2';
const USER_ID = 'cmjbv4i3x00003wsloputgwul';
const invitee = { name: 'Jane Doe', email: 'jane@example.com' };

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

function post(body: unknown, orgId = ORG, query = '', headers: Record<string, string> = {}) {
  const request = new Request(`http://localhost/api/v1/orgs/${orgId}/invitations${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
  return POST(request, { params: Promise.resolve({ id: orgId }) });
}

const json = async (res: Response) => JSON.parse(await res.text());

function writtenMetadata() {
  return vi.mocked(generateInvitationToken).mock.calls[0]?.[1];
}

function pendingRow(metadata: Record<string, unknown>, id = 'row-1') {
  return {
    id,
    email: 'jane@example.com',
    expiresAt: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-10-01T00:00:00.000Z'),
    metadata: {
      name: 'Jane Doe',
      role: 'USER',
      invitedBy: USER_ID,
      invitedAt: '2026-10-01T00:00:00.000Z',
      ...metadata,
    },
  };
}

/** The pending invitations the token store reports for the address. */
function pending(metadata: Record<string, unknown>, unreadable = 0) {
  vi.mocked(pendingInvitationsFor).mockResolvedValue({
    readable: [pendingRow(metadata)],
    unreadable,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TENANCY_MODE = 'single';
  vi.mocked(prisma.aiApiKey.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
  vi.mocked(prisma.org.findUnique).mockResolvedValue({
    id: ORG,
    name: 'Acme Org',
    status: 'ACTIVE',
  } as never);
  vi.mocked(pendingInvitationsFor).mockResolvedValue({ readable: [], unreadable: 0 });
  vi.mocked(generateInvitationToken).mockResolvedValue('tok-new');
  vi.mocked(updateInvitationToken).mockResolvedValue('tok-re');
  vi.mocked(sendEmail).mockResolvedValue({ success: true, status: 'sent', id: 'e1' });
  vi.mocked(inviteLimiter.check).mockReturnValue({
    success: true,
    remaining: 9,
    reset: 0,
  } as never);
});

describe('POST /api/v1/orgs/[id]/invitations — admission', () => {
  it('lets an org ADMIN invite into the org: platform role USER, orgId from the URL, orgRole as sent', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await post({ ...invitee, orgRole: ORG_ADMIN_ROLE });
    const body = await json(res);

    expect(res.status).toBe(201);
    expect(writtenMetadata()).toMatchObject({
      role: 'USER',
      orgId: ORG,
      orgRole: ORG_ADMIN_ROLE,
      name: 'Jane Doe',
    });
    expect(body.data.invitation).toMatchObject({ orgId: ORG, orgRole: ORG_ADMIN_ROLE });
    // The token goes to the invitee by email only: an inviter holding it could
    // accept in the invitee's place and get a verified account for their address.
    expect(body.data.invitation).not.toHaveProperty('link');
    expect(JSON.stringify(body)).not.toContain('tok-new');
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'jane@example.com' }));
    expect(body.data.emailStatus).toBe('sent');
  });

  it('omits orgRole from the stored metadata when none was sent', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    await post(invitee);

    expect(writtenMetadata()).not.toHaveProperty('orgRole');
    expect(writtenMetadata()).toMatchObject({ role: 'USER', orgId: ORG });
  });

  it('ignores a platform role in the body — the invitee is always a USER', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await post({ ...invitee, role: 'ADMIN' });

    expect(res.status).toBe(201);
    expect(writtenMetadata()).toMatchObject({ role: 'USER' });
  });

  it('ignores an orgId in the body — the URL decides the org', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    await post({ ...invitee, orgId: OTHER_ORG });

    expect(writtenMetadata()).toMatchObject({ orgId: ORG });
  });

  it('lets an org OWNER invite another OWNER', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_OWNER_ROLE);

    const res = await post({ ...invitee, orgRole: ORG_OWNER_ROLE });

    expect(res.status).toBe(201);
    expect(writtenMetadata()).toMatchObject({ orgRole: ORG_OWNER_ROLE });
  });

  it('refuses an org ADMIN inviting an OWNER with OWNER_STANDING, writing nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await post({ ...invitee, orgRole: ORG_OWNER_ROLE });

    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe('OWNER_STANDING');
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('refuses a MEMBER of the org', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(DEFAULT_ORG_ROLE);

    const res = await post(invitee);

    expect(res.status).toBe(403);
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });

  it('refuses an ADMIN of org A who names org B in the URL', async () => {
    mockGetSession.mockResolvedValue(session('USER', OTHER_ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await post(invitee, ORG);

    expect(res.status).toBe(403);
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(updateInvitationToken).not.toHaveBeenCalled();
  });

  it('returns 401 without a session', async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await post(invitee)).status).toBe(401);
  });

  it('refuses an API-key caller even if the policy admits the key', async () => {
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

    const res = await post(invitee, ORG, '', {
      authorization: 'Bearer sk_deadbeefdeadbeefdeadbeefdeadbeef',
    });

    expect(res.status).toBe(403);
    expect((await json(res)).error.message).toMatch(/browser session/);
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/orgs/[id]/invitations — org rules', () => {
  it('refuses the install org with INSTALL_ORG_MEMBERSHIP for a platform admin', async () => {
    mockGetSession.mockResolvedValue(session(PLATFORM_ADMIN_ROLE, null));
    vi.mocked(prisma.org.findUnique).mockResolvedValue({ id: INSTALL_ORG_ID } as never);

    const res = await post(invitee, INSTALL_ORG_ID);

    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('INSTALL_ORG_MEMBERSHIP');
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });

  it('refuses a suspended org with ORG_NOT_ACTIVE for a platform admin', async () => {
    mockGetSession.mockResolvedValue(session(PLATFORM_ADMIN_ROLE, null));
    vi.mocked(prisma.org.findUnique).mockResolvedValue({ id: ORG, status: 'SUSPENDED' } as never);

    const res = await post(invitee);

    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('ORG_NOT_ACTIVE');
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/orgs/[id]/invitations — existing accounts and invitations', () => {
  beforeEach(() => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives an existing account the same 201 body as a new address, and flags the email', async () => {
    // One instant for both requests: the bodies carry `invitedAt` and
    // `expiresAt`, and two real clock reads can differ by a millisecond.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-10T12:00:00.000Z') });
    // New address first
    const fresh = await post(invitee);
    const freshBody = await json(fresh);
    const freshProps = vi.mocked(resolveEmailTemplate).mock.calls[0][1] as Record<string, unknown>;
    vi.mocked(generateInvitationToken).mockClear();
    vi.mocked(resolveEmailTemplate).mockClear();

    // Then an address that has an account (not a member of this org)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'u9', orgMemberships: [] } as never);
    const existing = await post(invitee);
    const existingBody = await json(existing);
    const existingProps = vi.mocked(resolveEmailTemplate).mock.calls[0][1] as Record<
      string,
      unknown
    >;

    // The inviter cannot tell the two apart...
    expect(existing.status).toBe(201);
    expect(fresh.status).toBe(201);
    vi.useRealTimers();
    expect(existingBody).toEqual(freshBody);
    // ...but the invitee's email can.
    expect(freshProps).not.toHaveProperty('hasAccount');
    expect(existingProps).toMatchObject({ hasAccount: true, orgName: 'Acme Org' });
    expect(generateInvitationToken).toHaveBeenCalledTimes(1);
    expect(writtenMetadata()).toMatchObject({ role: 'USER', orgId: ORG });
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'jane@example.com',
        subject: "You've been invited to join Acme Org",
      })
    );
  });

  it('looks the account up by email and asks for this org membership only', async () => {
    await post(invitee);

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { email: 'jane@example.com' },
      select: {
        id: true,
        role: true,
        accountType: true,
        orgMemberships: { where: { orgId: ORG }, select: { id: true } },
      },
    });
  });

  it('answers 409 ALREADY_MEMBER for someone already in this org, writing nothing', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      id: 'u9',
      orgMemberships: [{ id: 'm1' }],
    } as never);

    const res = await post(invitee);

    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('ALREADY_MEMBER');
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(updateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("creates a new invitation beside a pending one into ANOTHER org, leaving the other org's alone", async () => {
    pending({ orgId: OTHER_ORG });

    const res = await post(invitee);
    const text = await res.text();

    expect(res.status).toBe(201);
    expect(text).not.toContain(OTHER_ORG);
    // A first-time write for this org: not a resend, which would replace the other row.
    expect(generateInvitationToken).toHaveBeenCalledTimes(1);
    expect(writtenMetadata()).toMatchObject({ orgId: ORG });
    expect(updateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("treats this org's invitation as the existing one even when another org's is newer", async () => {
    vi.mocked(pendingInvitationsFor).mockResolvedValue({
      readable: [
        pendingRow({ orgId: OTHER_ORG }, 'row-other'),
        pendingRow({ orgId: ORG, orgRole: ORG_ADMIN_ROLE }, 'row-mine'),
      ],
      unreadable: 0,
    });

    const res = await post(invitee, ORG, '?resend=true');

    expect(res.status).toBe(201);
    expect(updateInvitationToken).toHaveBeenCalledWith(
      'jane@example.com',
      expect.objectContaining({ orgId: ORG, orgRole: ORG_ADMIN_ROLE })
    );
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });

  it.each([
    ['no org', {}],
    ['the install org', { orgId: INSTALL_ORG_ID }],
    ['a platform ADMIN role in another org', { orgId: OTHER_ORG, role: 'ADMIN' }],
    ['a platform ADMIN role in this org', { orgId: ORG, role: 'ADMIN' }],
  ])(
    'refuses, leaving it alone and naming no org, a pending platform invitation: %s',
    async (_label, metadata) => {
      pending(metadata);

      const res = await post(invitee, ORG, '?resend=true');
      const text = await res.text();

      expect(res.status).toBe(409);
      expect(JSON.parse(text).error.code).toBe('CONFLICT');
      expect(text).not.toContain(OTHER_ORG);
      expect(generateInvitationToken).not.toHaveBeenCalled();
      expect(updateInvitationToken).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
    }
  );

  it('refuses, rather than replaces, a pending invitation it cannot read', async () => {
    // An unparseable row has no known org, so it may be this one; it is not
    // this route's to replace.
    vi.mocked(pendingInvitationsFor).mockResolvedValue({ readable: [], unreadable: 1 });

    const res = await post(invitee, ORG, '?resend=true');

    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('CONFLICT');
    expect(pendingInvitationsFor).toHaveBeenCalledWith('jane@example.com');
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(updateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('reports this org’s own pending invitation without writing when not resending', async () => {
    pending({ orgId: ORG, orgRole: ORG_ADMIN_ROLE });

    const res = await post(invitee);
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data.emailStatus).toBe('pending');
    expect(body.data.invitation).toMatchObject({
      orgId: ORG,
      orgRole: ORG_ADMIN_ROLE,
      expiresAt: '2026-12-01T00:00:00.000Z',
    });
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(updateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('replaces the token, rather than generating one, on ?resend=true', async () => {
    pending({ orgId: ORG });

    const res = await post(invitee, ORG, '?resend=true');
    const body = await json(res);

    expect(res.status).toBe(201);
    expect(updateInvitationToken).toHaveBeenCalledWith(
      'jane@example.com',
      expect.objectContaining({ role: 'USER', orgId: ORG })
    );
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain('tok-re');
    expect(body.data.message).toMatch(/resent/);
  });

  it('keeps the pending org role on a resend that names none', async () => {
    pending({ orgId: ORG, orgRole: ORG_ADMIN_ROLE });

    const res = await post(invitee, ORG, '?resend=true');

    expect(res.status).toBe(201);
    expect(updateInvitationToken).toHaveBeenCalledWith(
      'jane@example.com',
      expect.objectContaining({ orgId: ORG, orgRole: ORG_ADMIN_ROLE })
    );
    expect((await json(res)).data.invitation.orgRole).toBe(ORG_ADMIN_ROLE);
  });

  it('refuses an org ADMIN replacing a pending OWNER invitation, whatever role they send', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    pending({ orgId: ORG, orgRole: ORG_OWNER_ROLE });

    const res = await post({ ...invitee, orgRole: DEFAULT_ORG_ROLE }, ORG, '?resend=true');

    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe('OWNER_STANDING');
    expect(updateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('lets an org OWNER re-send a pending OWNER invitation', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_OWNER_ROLE);
    pending({ orgId: ORG, orgRole: ORG_OWNER_ROLE });

    const res = await post(invitee, ORG, '?resend=true');

    expect(res.status).toBe(201);
    expect(updateInvitationToken).toHaveBeenCalledWith(
      'jane@example.com',
      expect.objectContaining({ orgRole: ORG_OWNER_ROLE })
    );
  });
});

describe('POST /api/v1/orgs/[id]/invitations — limits and delivery', () => {
  beforeEach(() => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
  });

  it('answers 429 when the invite limiter says no, before anything is written', async () => {
    vi.mocked(inviteLimiter.check).mockReturnValue({
      success: false,
      limit: 10,
      remaining: 0,
      reset: Math.floor(Date.now() / 1000) + 60,
    });

    const res = await post(invitee);

    expect(res.status).toBe(429);
    expect(inviteLimiter.check).toHaveBeenCalledWith('127.0.0.1');
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });

  it('still creates the invitation when the email fails, and still withholds the link', async () => {
    vi.mocked(sendEmail).mockResolvedValue({ success: false, status: 'failed', error: 'down' });

    const res = await post(invitee);
    const body = await json(res);

    expect(res.status).toBe(201);
    expect(body.data.emailStatus).toBe('failed');
    expect(body.data.invitation).not.toHaveProperty('link');
    expect(JSON.stringify(body)).not.toContain('tok-new');
    expect(generateInvitationToken).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ name: '', email: 'a@b.co' }],
    [{ name: 'X', email: 'nope' }],
    [{ name: 'X', email: 'a@b.co', orgRole: 'ROOT' }],
  ])('rejects malformed body %j with 400 before writing', async (bad) => {
    const res = await post(bad);
    expect(res.status).toBe(400);
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/orgs/[id]/invitations — seats limit (§135 t-1035)', () => {
  /** The org's seats limit, and what it already holds: members, then open invitations. */
  function seats(limit: number, members: number, invitations: number) {
    vi.mocked(prisma.org.findUnique).mockResolvedValue({
      id: ORG,
      name: 'Acme Org',
      status: 'ACTIVE',
      settings: { quotas: { meters: { seats: limit } } },
    } as never);
    vi.mocked(prisma.orgMembership.count).mockResolvedValue(members);
    vi.mocked(prisma.verification.findMany).mockResolvedValue(
      Array.from({ length: invitations }, (_, i) => ({
        ...pendingRow({ orgId: ORG }),
        identifier: `invitation:p${i}@example.com`,
      })) as never
    );
    vi.mocked(prisma.user.findMany).mockResolvedValue([]);
  }

  it("refuses an org's own admin a new invitation at the limit, delivering nothing", async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    // 2 members + 1 open invitation fill 3 seats.
    seats(3, 2, 1);

    const res = await post(invitee);
    const body = await json(res);

    expect(res.status).toBe(403);
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.details).toMatchObject({
      reason: METER_LIMIT_REASON,
      meter: 'seats',
      used: 3,
      limit: 3,
    });
    // The count is of this org's invitations, not every org's.
    expect(prisma.verification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ metadata: { path: ['orgId'], equals: ORG } }),
      })
    );
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(updateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('lets an org admin invite while a seat is free, counting members and invitations together', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    seats(4, 2, 1);

    const res = await post(invitee);

    expect(res.status).toBe(201);
    expect(generateInvitationToken).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a resend of an invitation that already holds a seat, and does not count', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    seats(1, 0, 1); // full: the pending invitation is the one seat
    pending({ orgId: ORG });

    const res = await post(invitee, ORG, '?resend=true');

    expect(res.status).toBe(201);
    expect(updateInvitationToken).toHaveBeenCalledTimes(1);
    expect(prisma.orgMembership.count).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a resend takes no new seat, so seats are not counted
    expect(prisma.verification.findMany).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a resend takes no new seat, so seats are not counted
  });

  it('does not refuse an invitation to an account that is already platform staff', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    seats(1, 1, 0);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      id: 'cmuser000000000000000stf1',
      role: PLATFORM_ADMIN_ROLE,
      accountType: 'HUMAN',
      orgMemberships: [],
    } as never);

    const res = await post(invitee);

    expect(res.status).toBe(201);
    expect(prisma.orgMembership.count).not.toHaveBeenCalled(); // test-review:accept no_arg_called — staff take no seat, so nothing is counted
  });

  it('does not refuse a platform admin at the limit', async () => {
    mockGetSession.mockResolvedValue(session(PLATFORM_ADMIN_ROLE, null));
    seats(1, 1, 0);

    const res = await post(invitee);

    expect(res.status).toBe(201);
    expect(generateInvitationToken).toHaveBeenCalledTimes(1);
    expect(prisma.orgMembership.count).not.toHaveBeenCalled(); // test-review:accept no_arg_called — platform staff are never counted against the limit
  });

  it('counts nothing and refuses nothing for an org with no seats limit', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await post(invitee);

    expect(res.status).toBe(201);
    expect(prisma.orgMembership.count).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no limit set, so nothing is counted
  });
});

describe('POST /api/v1/orgs/[id]/invitations — named tiers (t-1123)', () => {
  beforeEach(async () => {
    // Named tiers admit anyone only at multi, so only there is one grantable.
    mockEnv.TENANCY_MODE = 'multi';
    const { registerAdminTier, restoreNamedAdminTiers } = await import('@/lib/auth/admin-tier');
    restoreNamedAdminTiers([]);
    registerAdminTier('media', {});
    registerAdminTier('brand', {});
    registerAdminTier('reports', { holds: () => true });
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
  });

  afterEach(async () => {
    const { restoreNamedAdminTiers } = await import('@/lib/auth/admin-tier');
    restoreNamedAdminTiers([]);
  });

  it('stores the tiers a MEMBER invitation grants, in registration order, and answers them', async () => {
    const res = await post({ ...invitee, orgRole: DEFAULT_ORG_ROLE, tiers: ['brand', 'media'] });

    expect(res.status).toBe(201);
    expect(writtenMetadata()).toMatchObject({ orgId: ORG, tiers: ['media', 'brand'] });
    expect((await json(res)).data.invitation.tiers).toEqual(['media', 'brand']);
  });

  it('stores no tiers key for an invitation that grants none', async () => {
    await post(invitee);
    expect(writtenMetadata()).not.toHaveProperty('tiers');
  });

  it('refuses a tier that cannot be granted, naming it, and sends nothing', async () => {
    const res = await post({ ...invitee, tiers: ['media', 'reports'] });
    const body = await json(res);

    expect(res.status).toBe(400);
    expect(body.error.code).toBe('TIER_NOT_GRANTABLE');
    expect(body.error.message).toContain('reports');
    expect(generateInvitationToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('refuses tiers on an ADMIN invitation, whose role already opens every one', async () => {
    const res = await post({ ...invitee, orgRole: ORG_ADMIN_ROLE, tiers: ['media'] });

    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('GRANT_NEEDS_MEMBER');
    expect(generateInvitationToken).not.toHaveBeenCalled();
  });

  it('keeps the pending invitation’s tiers still grantable on a resend that names none', async () => {
    pending({ orgId: ORG, tiers: ['media', 'gone'] });

    await post(invitee, ORG, '?resend=true');

    expect(updateInvitationToken).toHaveBeenCalledWith(
      'jane@example.com',
      expect.objectContaining({ orgId: ORG, tiers: ['media'] })
    );
  });

  it('drops the pending tiers on a resend that moves the invitation to ADMIN', async () => {
    pending({ orgId: ORG, tiers: ['media'] });

    await post({ ...invitee, orgRole: ORG_ADMIN_ROLE }, ORG, '?resend=true');

    const metadata = vi.mocked(updateInvitationToken).mock.calls[0][1];
    expect(metadata).toMatchObject({ orgRole: ORG_ADMIN_ROLE });
    expect(metadata).not.toHaveProperty('tiers');
  });
});

describe('GET /api/v1/orgs/[id]/invitations (t-1172)', () => {
  const future = new Date(Date.now() + 86_400_000);

  function row(email: string, metadata: Record<string, unknown>) {
    return {
      identifier: `invitation:${email}`,
      expiresAt: future,
      metadata: {
        name: email.split('@')[0],
        role: 'USER',
        invitedBy: USER_ID,
        invitedAt: '2026-11-20T00:00:00.000Z',
        ...metadata,
      },
    };
  }

  function get(orgId = ORG, headers: Record<string, string> = {}) {
    const request = new Request(`http://localhost/api/v1/orgs/${orgId}/invitations`, {
      headers,
    }) as unknown as NextRequest;
    return GET(request, { params: Promise.resolve({ id: orgId }) });
  }

  beforeEach(() => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: USER_ID, name: 'Ada Admin' },
    ] as never);
  });

  it("lists the org's own pending invitations with the inviter's name, reading only this org's rows", async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    vi.mocked(prisma.verification.findMany).mockResolvedValue([
      row('jane@example.com', { orgId: ORG, orgRole: DEFAULT_ORG_ROLE, tiers: ['billing'] }),
      row('olu@example.com', { orgId: ORG, orgRole: ORG_OWNER_ROLE }),
    ] as never);

    const res = await get();
    const body = await json(res);

    expect(res.status).toBe(200);
    const where = vi.mocked(prisma.verification.findMany).mock.calls[0][0]?.where;
    expect(where).toMatchObject({ metadata: { path: ['orgId'], equals: ORG } });
    expect(where?.expiresAt).toEqual({ gt: expect.any(Date) });
    expect(body.data.orgId).toBe(ORG);
    expect(body.data.invitations).toEqual([
      expect.objectContaining({
        email: 'jane@example.com',
        orgRole: DEFAULT_ORG_ROLE,
        tiers: ['billing'],
        invitedBy: { id: USER_ID, name: 'Ada Admin' },
        invitedAt: '2026-11-20T00:00:00.000Z',
        expiresAt: future.toISOString(),
      }),
      expect.objectContaining({ email: 'olu@example.com', orgRole: ORG_OWNER_ROLE, tiers: [] }),
    ]);
    // One query for every inviter, not one per row.
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
  });

  it('leaves out a platform invitation into the org and a row it cannot read', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);
    vi.mocked(prisma.verification.findMany).mockResolvedValue([
      row('staff@example.com', { orgId: ORG, role: PLATFORM_ADMIN_ROLE }),
      { identifier: 'invitation:broken@example.com', expiresAt: future, metadata: { junk: 1 } },
      row('jane@example.com', { orgId: ORG }),
    ] as never);

    const body = await json(await get());

    expect(body.data.invitations.map((inv: { email: string }) => inv.email)).toEqual([
      'jane@example.com',
    ]);
  });

  it('answers an empty list for the install org without reading the store', async () => {
    mockGetSession.mockResolvedValue(session('ADMIN', INSTALL_ORG_ID));

    const res = await get(INSTALL_ORG_ID);
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data.invitations).toEqual([]);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });

  it('refuses a MEMBER of the org, reading nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(DEFAULT_ORG_ROLE);

    const res = await get();

    expect(res.status).toBe(403);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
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

    const res = await get(ORG, { authorization: 'Bearer sk_deadbeefdeadbeefdeadbeefdeadbeef' });

    expect(res.status).toBe(403);
    expect((await json(res)).error.message).toMatch(/browser session/);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });

  it("refuses an ADMIN of org A who names org B's invitations", async () => {
    mockGetSession.mockResolvedValue(session('USER', ORG));
    memberOf(ORG_ADMIN_ROLE);

    const res = await get(OTHER_ORG);

    expect(res.status).toBe(403);
    expect(prisma.verification.findMany).not.toHaveBeenCalled();
  });
});
