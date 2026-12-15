/**
 * Unit Tests: GET/PUT /api/v1/admin/orgs/[id]/privacy-services (§128 t-1247)
 *
 * Real `withAdminAuth`, the real `writeOrgPrivacyServices`, and the real
 * adapter registry (core contributes nothing; the app seam registers four
 * adapters), over a mocked Prisma holding one org row whose `$transaction`
 * runs the callback against the same mock. Pins: platform-admin only, which
 * ids are accepted, the replace semantics (provider grants and other settings
 * keys kept), the audit row with its before and after, and that no refusal
 * audits or clears the cache.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'single' }));
const initFails = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

/** The one org row the mocked database holds; `null` is "no such org". */
const store = vi.hoisted(() => ({ row: null as { settings: unknown } | null }));

const mockPrisma = vi.hoisted(() => {
  const db = {
    org: { findUnique: vi.fn(), update: vi.fn() },
    orgMembership: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  return db;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLogAdminAction = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: mockLogAdminAction,
}));

// `forgetOrgProviderPolicy` is a spy; `permitsPrivacyService` stays real so
// the reported `permitted` is the policy's own answer.
const mockForgetOrgProviderPolicy = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/llm/org-provider-policy', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/orchestration/llm/org-provider-policy')>();
  return { ...actual, forgetOrgProviderPolicy: mockForgetOrgProviderPolicy };
});

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

// The app seam registers one adapter of each egress, plus an external classifier.
vi.mock('@/lib/app/privacy-adapters', async () => {
  const { registerPrivacyDetector, registerSensitivityClassifier } =
    await import('@/lib/privacy/adapters/registry');
  return {
    initAppPrivacyAdapters: () => {
      if (initFails.on) throw new Error('the app init threw');
      const detect = () => Promise.resolve([]);
      registerPrivacyDetector({
        id: 'app.ext-pii',
        egress: 'external',
        jurisdiction: 'EU',
        entityTypes: ['EMAIL'],
        detect,
      });
      registerSensitivityClassifier({
        id: 'app.ext-class',
        egress: 'external',
        categories: { health: 'personal' },
        classify: () => Promise.resolve([]),
      });
      registerPrivacyDetector({
        id: 'app.self',
        egress: 'self_hosted',
        entityTypes: ['EMAIL'],
        detect,
      });
      registerPrivacyDetector({
        id: 'app.local',
        egress: 'in_process',
        entityTypes: ['EMAIL'],
        detect,
      });
    },
  };
});

vi.mock('@/lib/privacy/adapters/core-defaults', () => ({
  corePrivacyAdapters: () => ({
    detectors: [],
    tokenStrategy: null,
    policyResolvers: [],
    observers: [],
  }),
}));

import { GET, PUT } from '@/app/api/v1/admin/orgs/[id]/privacy-services/route';
import { __resetPrivacyAdaptersForTests } from '@/lib/privacy/adapters/registry';
import { createMockAuthSession } from '@/tests/helpers/auth';

const OTHER = 'cmorg000000000000000other';

/** A session acting in the install org, which the guard verifies at multi. */
function session(role: 'USER' | 'ADMIN') {
  const base = createMockAuthSession();
  return {
    ...base,
    session: { ...base.session, activeOrgId: INSTALL_ORG_ID },
    user: { ...base.user, role },
  };
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id = OTHER) =>
  GET(
    new Request(
      `http://localhost/api/v1/admin/orgs/${id}/privacy-services`
    ) as unknown as NextRequest,
    ctx(id)
  );
const put = (body: unknown, id = OTHER) =>
  PUT(
    new Request(`http://localhost/api/v1/admin/orgs/${id}/privacy-services`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    ctx(id)
  );

interface Body {
  success: boolean;
  data?: {
    orgId: string;
    unrestricted: boolean;
    enforced: boolean;
    unreadable: boolean;
    approved: string[];
    jurisdictions: string[] | null;
    services: Array<{
      id: string;
      kind: string;
      jurisdiction: string | null;
      approved: boolean;
      permitted: boolean;
    }>;
  };
  error?: { code: string; details?: Record<string, unknown> };
}

async function json(res: Response): Promise<Body> {
  return JSON.parse(await res.text()) as Body;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetPrivacyAdaptersForTests();
  mockEnv.TENANCY_MODE = 'multi';
  store.row = {
    settings: {
      retention: { costLogRetentionDays: 30 },
      providers: { approved: ['id-anthropic'], jurisdictions: ['EU'] },
    },
  };
  mockPrisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(mockPrisma));
  mockPrisma.org.findUnique.mockImplementation(async () =>
    store.row ? { id: OTHER, settings: store.row.settings } : null
  );
  mockPrisma.org.update.mockImplementation(async (args: { data: { settings: unknown } }) => {
    if (store.row) store.row.settings = args.data.settings;
    return {};
  });
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
});

/** Nothing was audited, no cache dropped, no row written. */
function expectNoSideEffects() {
  expect(mockPrisma.org.update).not.toHaveBeenCalled();
  expect(mockLogAdminAction).not.toHaveBeenCalled();
  expect(mockForgetOrgProviderPolicy).not.toHaveBeenCalled();
}

describe('GET /api/v1/admin/orgs/[id]/privacy-services', () => {
  it('lists only the external adapters, detectors first, with each one’s state', async () => {
    store.row = { settings: { providers: { approved: [], privacyServices: ['app.ext-class'] } } };

    const body = await json(await get());

    expect(body.data?.services).toEqual([
      {
        id: 'app.ext-pii',
        kind: 'detector',
        jurisdiction: 'EU',
        approved: false,
        permitted: false,
      },
      {
        id: 'app.ext-class',
        kind: 'classifier',
        jurisdiction: null,
        approved: true,
        permitted: true,
      },
    ]);
    const ids = body.data?.services.map((s) => s.id);
    expect(ids).not.toContain('app.self');
    expect(ids).not.toContain('app.local');
  });

  it('reports enforced false and every service permitted at single, approved or not', async () => {
    mockEnv.TENANCY_MODE = 'single';

    const body = await json(await get());

    expect(body.data?.enforced).toBe(false);
    expect(body.data?.approved).toEqual([]);
    expect(body.data?.services.map((s) => [s.approved, s.permitted])).toEqual([
      [false, true],
      [false, true],
    ]);
  });

  it('at multi, an org approved for a service but held to other countries is approved, not permitted', async () => {
    store.row = {
      settings: {
        providers: { approved: [], jurisdictions: ['US'], privacyServices: ['app.ext-pii'] },
      },
    };

    const body = await json(await get());

    expect(body.data).toMatchObject({
      enforced: true,
      approved: ['app.ext-pii'],
      jurisdictions: ['US'],
    });
    expect(body.data?.services.find((s) => s.id === 'app.ext-pii')).toMatchObject({
      approved: true,
      permitted: false,
    });
  });

  it('at multi, an approved service inside the org’s countries is permitted', async () => {
    store.row = {
      settings: {
        providers: { approved: [], jurisdictions: ['EU'], privacyServices: ['app.ext-pii'] },
      },
    };

    const body = await json(await get());

    expect(body.data?.services.find((s) => s.id === 'app.ext-pii')).toMatchObject({
      approved: true,
      permitted: true,
    });
  });

  it('at multi, an org with nothing approved has no service permitted', async () => {
    const body = await json(await get());
    expect(body.data?.services.every((s) => !s.approved && !s.permitted)).toBe(true);
  });

  it('says the install org is unrestricted, with every service permitted', async () => {
    const body = await json(await get(INSTALL_ORG_ID));
    expect(body.data?.unrestricted).toBe(true);
    expect(body.data?.services.every((s) => s.permitted)).toBe(true);
  });

  it('flags an unreadable provider slice, approving nothing', async () => {
    store.row = { settings: { providers: { approved: 'x', privacyServices: ['app.ext-pii'] } } };

    const body = await json(await get());

    expect(body.data).toMatchObject({ unreadable: true, approved: [] });
    expect(body.data?.services.every((s) => !s.approved)).toBe(true);
  });

  it('is a 404 for an org that does not exist', async () => {
    store.row = null;
    const res = await get();
    expect(res.status).toBe(404);
    expect((await json(res)).error?.code).toBe('ORG_NOT_FOUND');
  });

  it('refuses a non-admin session', async () => {
    mockGetSession.mockResolvedValue(session('USER'));
    expect((await get()).status).toBe(403);
  });

  it('refuses an unauthenticated request', async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });
});

describe('while the app privacy init has failed', () => {
  it('GET says so, and PUT is refused with no side effects', async () => {
    initFails.on = true;
    try {
      __resetPrivacyAdaptersForTests();
      const body = await json(await get());
      expect(body.data).toMatchObject({ appInitFailed: true, services: [] });

      const res = await put({ approved: ['app.ext-pii'] });
      expect(res.status).toBe(409);
      expect((await json(res)).error?.code).toBe('PRIVACY_INIT_FAILED');
      expectNoSideEffects();

      // Revoking needs no registered service, and still writes.
      store.row = { settings: { providers: { approved: [], privacyServices: ['app.ext-pii'] } } };
      const revoked = await put({ approved: [] });
      expect(revoked.status).toBe(200);
      expect(mockPrisma.org.update).toHaveBeenCalledTimes(1);
      mockPrisma.org.update.mockClear();
    } finally {
      initFails.on = false;
      __resetPrivacyAdaptersForTests();
    }
    // Control: with the init working, the same PUT writes.
    expect((await put({ approved: ['app.ext-pii'] })).status).toBe(200);
    expect(mockPrisma.org.update).toHaveBeenCalled();
  });
});

describe('PUT /api/v1/admin/orgs/[id]/privacy-services', () => {
  it('stores the ids under providers.privacyServices, keeping the grants, the countries and other settings', async () => {
    const res = await put({ approved: ['app.ext-pii', 'app.ext-class'] });

    expect(res.status).toBe(200);
    expect(mockPrisma.org.update).toHaveBeenCalledWith({
      where: { id: OTHER },
      data: {
        settings: {
          retention: { costLogRetentionDays: 30 },
          providers: {
            approved: ['id-anthropic'],
            jurisdictions: ['EU'],
            privacyServices: ['app.ext-class', 'app.ext-pii'],
          },
        },
      },
    });
    const body = await json(res);
    expect(body.data).toMatchObject({
      approved: ['app.ext-class', 'app.ext-pii'],
      jurisdictions: ['EU'],
    });
    expect(body.data?.services.map((s) => s.approved)).toEqual([true, true]);
  });

  it('audits the replacement with its before and after, and who made it', async () => {
    store.row = {
      settings: { providers: { approved: [], privacyServices: ['app.ext-class'] } },
    };

    await put({ approved: ['app.ext-pii'] });

    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'org.privacy_services.replace',
        entityType: 'org',
        entityId: OTHER,
        actingOrgId: OTHER,
        changes: { privacyServices: { from: ['app.ext-class'], to: ['app.ext-pii'] } },
      })
    );
  });

  it('drops this process’s cached policy for the org after a write', async () => {
    await put({ approved: ['app.ext-pii'] });
    expect(mockForgetOrgProviderPolicy).toHaveBeenCalledWith(OTHER);
  });

  it('revokes every approval with an empty list, removing the key', async () => {
    store.row = {
      settings: { providers: { approved: ['id-a'], privacyServices: ['app.ext-pii'] } },
    };

    const res = await put({ approved: [] });

    expect(res.status).toBe(200);
    expect(mockPrisma.org.update).toHaveBeenCalledWith({
      where: { id: OTHER },
      data: { settings: { providers: { approved: ['id-a'] } } },
    });
    expect((await json(res)).data?.approved).toEqual([]);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: { privacyServices: { from: ['app.ext-pii'], to: [] } },
      })
    );
  });

  it('refuses an id no adapter registers, naming it, and writes nothing', async () => {
    const res = await put({ approved: ['app.ext-pii', 'app.typo'] });

    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { unknownServices: ['app.typo'] },
    });
    expectNoSideEffects();
  });

  it.each([
    ['an in_process adapter', 'app.local'],
    ['a self_hosted adapter', 'app.self'],
  ])('refuses %s, which needs no approval', async (_label, id) => {
    const res = await put({ approved: [id] });

    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { unknownServices: [id] },
    });
    expectNoSideEffects();
  });

  it('refuses the install org, which has no list to replace', async () => {
    const res = await put({ approved: ['app.ext-pii'] }, INSTALL_ORG_ID);

    expect(res.status).toBe(400);
    expect((await json(res)).error?.code).toBe('INSTALL_ORG_IMMUTABLE');
    expectNoSideEffects();
  });

  it('is a 404 for an org that does not exist, whatever the body names', async () => {
    store.row = null;
    for (const approved of [['app.ext-pii'], ['app.typo'], []]) {
      const res = await put({ approved });
      expect(res.status).toBe(404);
      expect((await json(res)).error?.code).toBe('ORG_NOT_FOUND');
    }
    expectNoSideEffects();
  });

  it('answers a clash with a concurrent settings write with a 409, and audits nothing', async () => {
    const { Prisma } = await import('@prisma/client');
    mockPrisma.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('could not serialize access', {
        code: 'P2034',
        clientVersion: 'test',
      })
    );

    const res = await put({ approved: ['app.ext-pii'] });

    expect(res.status).toBe(409);
    expect((await json(res)).error?.code).toBe('CONFLICT');
    expectNoSideEffects();
  });

  it('lets any other write failure through as a 500, auditing nothing', async () => {
    mockPrisma.$transaction.mockRejectedValueOnce(new Error('connection reset'));

    expect((await put({ approved: ['app.ext-pii'] })).status).toBe(500);
    expectNoSideEffects();
  });

  it('answers an unreadable provider slice with a 409 POLICY_UNREADABLE and writes nothing', async () => {
    store.row = { settings: { providers: { approved: ['id-a'], jurisdictions: 'EU' } } };

    const res = await put({ approved: ['app.ext-pii'] });

    expect(res.status).toBe(409);
    expect((await json(res)).error?.code).toBe('POLICY_UNREADABLE');
    expectNoSideEffects();
  });

  it('refuses a body with an unknown key or a non-list, writing nothing', async () => {
    expect((await put({ approved: [], extra: 1 })).status).toBe(400);
    expect((await put({ approved: 'app.ext-pii' })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expectNoSideEffects();
  });

  it('refuses a non-admin session, writing nothing', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    expect((await put({ approved: ['app.ext-pii'] })).status).toBe(403);
    expectNoSideEffects();
  });

  it('refuses an unauthenticated request, writing nothing', async () => {
    mockGetSession.mockResolvedValue(null);

    expect((await put({ approved: ['app.ext-pii'] })).status).toBe(401);
    expectNoSideEffects();
  });
});
