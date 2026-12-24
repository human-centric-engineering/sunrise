/**
 * Unit Tests: GET /api/v1/orgs/[id]/problems and GET /api/v1/admin/problems (t-1269)
 *
 * Runs the REAL guards, the REAL default policy (asked about
 * `{ kind: 'org.problems' }`), the REAL `resolveOrgResource` and the REAL reads
 * over an in-memory table, so who is admitted and what they are given are both
 * under test. Only the membership read and the session are doubles.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { mockEnv, mockGetSession, mockResolveApiKey, db, guardDb, mockLog } = vi.hoisted(() => ({
  mockEnv: { TENANCY_MODE: 'multi', BETTER_AUTH_URL: 'https://app.example.com' },
  mockGetSession: vi.fn(),
  mockResolveApiKey: vi.fn(),
  db: { current: {} },
  guardDb: {
    orgMembership: { findUnique: vi.fn() },
  },
  mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveApiKey: mockResolveApiKey,
}));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db.current;
  },
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

import { GET as lookUp } from '@/app/api/v1/admin/problems/route';
import { GET as list } from '@/app/api/v1/orgs/[id]/problems/route';
import { API_KEY_SESSION_ID_PREFIX } from '@/lib/auth/api-keys';
import { PLATFORM_ADMIN_ROLE } from '@/lib/auth/roles';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { createProblemStore, problemRow } from '@/tests/helpers/problem-store';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';
const ORGS = [ORG, ELSEWHERE, INSTALL_ORG_ID];

function signIn(role: 'USER' | 'ADMIN', activeOrgId: string, orgRole: string): void {
  const base = createMockAuthSession();
  mockGetSession.mockResolvedValue({
    session: { ...base.session, activeOrgId },
    user: { ...base.user, role },
  });
  guardDb.orgMembership.findUnique.mockResolvedValue({
    role: orgRole,
    org: { status: 'ACTIVE' },
  });
}

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;

async function call(handler: unknown, path: string, params = {}, headers = {}) {
  const request = new Request(`http://localhost/api/v1${path}`, { headers }) as NextRequest;
  const res = await (handler as Handler)(request, {
    params: Promise.resolve(params) as Promise<never>,
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

const read = (id = ORG, query = '', headers = {}) =>
  call(list, `/orgs/${id}/problems${query}`, { id }, headers);
const find = (query = '?reference=K7QM-3XTP') => call(lookUp, `/admin/problems${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  const store = createProblemStore();
  store.rows.push(
    problemRow({ id: 'mine', orgId: ORG, requestId: 'req-mine' }),
    problemRow({ id: 'theirs', orgId: ELSEWHERE, requestId: 'req-theirs' })
  );
  db.current = {
    ...guardDb,
    orgProblem: store.orgProblem,
    org: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(ORGS.includes(where.id) ? { id: where.id, status: 'ACTIVE' } : null),
    },
  };
  mockResolveApiKey.mockResolvedValue(null);
});

describe('an org’s problem log', () => {
  it.each([ORG_OWNER_ROLE, ORG_ADMIN_ROLE])(
    'gives an org %s its own entries, without the request id',
    async (role) => {
      signIn('USER', ORG, role);
      const { status, text, body } = await read();
      expect(status).toBe(200);
      expect(body.data.map((row: { id: string }) => row.id)).toEqual(['mine']);
      expect(body.meta).toMatchObject({ page: 1, limit: 50, total: 1 });
      expect(text).not.toContain('req-');
    }
  );

  it('refuses a MEMBER of the org', async () => {
    signIn('USER', ORG, DEFAULT_ORG_ROLE);
    expect((await read()).status).toBe(403);
  });

  it('refuses an OWNER of another org, whichever way they name this one', async () => {
    signIn('USER', ELSEWHERE, ORG_OWNER_ROLE);
    expect((await read(ORG)).status).toBe(403);
    const own = await read(ELSEWHERE, '?reference=K7QM-3XTP');
    expect(own.body.data.map((row: { id: string }) => row.id)).toEqual(['theirs']);
  });

  it('refuses platform staff who have not entered the org', async () => {
    signIn(PLATFORM_ADMIN_ROLE, INSTALL_ORG_ID, ORG_OWNER_ROLE);
    const { status, body } = await read();
    expect(status).toBe(403);
    expect(body.error.message).toMatch(/Switch to this organisation/);
  });

  it.each([
    ['an OWNER’s', ['chat'], ORG, 'USER'],
    ['a platform admin’s', ['admin'], null, PLATFORM_ADMIN_ROLE],
  ])('refuses %s API key: every entry names a person', async (_whose, scopes, orgId, role) => {
    const base = createMockAuthSession();
    mockResolveApiKey.mockResolvedValue({
      session: {
        session: { ...base.session, id: `${API_KEY_SESSION_ID_PREFIX}1` },
        user: { ...base.user, role },
      },
      scopes,
      rateLimitRpm: null,
      orgId,
      ownerAccountType: 'HUMAN',
    });
    guardDb.orgMembership.findUnique.mockResolvedValue({
      role: ORG_OWNER_ROLE,
      org: { status: 'ACTIVE' },
    });
    const { status, text } = await read();
    expect(status).toBe(403);
    if (orgId === null) expect(text).toContain('browser session');
  });

  it('refuses someone signed out', async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await read()).status).toBe(401);
  });

  it.each(['?limit=101', '?page=0', '?from=yesterday', '?reference=K7QM'])(
    'refuses %s',
    async (query) => {
      signIn('USER', ORG, ORG_OWNER_ROLE);
      expect((await read(ORG, query)).status).toBe(400);
    }
  );

  it('takes every filter, an empty one as none, and a reference as it is typed', async () => {
    signIn('USER', ORG, ORG_OWNER_ROLE);
    const count = async (query: string) => (await read(ORG, query)).body.meta.total;
    expect(await count('?area=&code=&userId=&reference=k7qm%203xtp')).toBe(1);
    expect(await count('?area=requests&code=REQUEST_FAILED')).toBe(1);
    expect(await count('?area=chat')).toBe(0);
    expect(await count('?to=2020-01-01T00:00:00Z')).toBe(0);
    expect(await count('?from=2020-01-01T00:00:00%2B02:00')).toBe(1);
  });
});

describe('looking a reference up', () => {
  it('gives platform staff the org, the time and the request id, in every org', async () => {
    signIn(PLATFORM_ADMIN_ROLE, INSTALL_ORG_ID, ORG_OWNER_ROLE);
    const { status, body } = await find();
    expect(status).toBe(200);
    expect(
      body.data.map((row: { org: { id: string }; requestId: string }) => [
        row.org.id,
        row.requestId,
      ])
    ).toEqual(
      expect.arrayContaining([
        [ORG, 'req-mine'],
        [ELSEWHERE, 'req-theirs'],
      ])
    );
    expect(body.data[0].createdAt).toEqual(expect.any(String));
    // Crossing orgs leaves a line saying who looked for what.
    expect(mockLog.info).toHaveBeenCalledWith(
      'Problem reference looked up in every org',
      expect.objectContaining({ lookedUp: 'K7QM-3XTP', found: 2 })
    );
  });

  it('refuses an org’s own OWNER, and a platform admin acting inside a customer’s org', async () => {
    signIn('USER', ORG, ORG_OWNER_ROLE);
    expect((await find()).status).toBe(403);
    signIn(PLATFORM_ADMIN_ROLE, ORG, ORG_OWNER_ROLE);
    expect((await find()).status).toBe(403);
  });

  it('refuses to list without a reference', async () => {
    signIn(PLATFORM_ADMIN_ROLE, INSTALL_ORG_ID, ORG_OWNER_ROLE);
    expect((await find('')).status).toBe(400);
  });
});
