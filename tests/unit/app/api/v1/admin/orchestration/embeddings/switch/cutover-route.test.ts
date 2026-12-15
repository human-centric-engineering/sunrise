/**
 * Unit Tests: POST /api/v1/admin/orchestration/embeddings/switch/cutover (§132 t-1253)
 *
 * Real `withAdminAuth` and the request schema; the cut-over module is mocked,
 * with `EmbeddingSwitchError` real so its status and code reach the answer.
 * Pins: a platform admin at the install org gets the Run and an audit row; the
 * body's `acceptUnfinished` reaches the module (false when absent, a non-boolean
 * is a 400 before the module is asked); a user who is not an admin is refused;
 * at `multi` an admin switched into a customer org is refused before the module
 * is asked; each refusal of the cut-over keeps its status, code and details.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { SHARED_SETTINGS_REFUSAL_CODE } from '@/lib/tenancy/shared-settings';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

const mockResolveApiKey = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  resolveApiKey: mockResolveApiKey,
}));

const mockPrisma = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLogAdminAction = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: mockLogAdminAction,
}));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

const mockCutover = vi.hoisted(() => ({ cutOverEmbeddingSwitch: vi.fn() }));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/cutover', () => mockCutover);

import { POST } from '@/app/api/v1/admin/orchestration/embeddings/switch/cutover/route';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';
const URL = 'http://localhost/api/v1/admin/orchestration/embeddings/switch/cutover';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return { ...base, session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

const RUN = {
  id: 'cmswitch0000000000000001',
  state: 'done',
  fromModelId: 'text-embedding-3-small',
  toModelId: 'nomic-embed-text',
  startedAt: '2026-12-15T17:00:00.000Z',
  startedBy: { id: 'u1', name: 'Ada' },
  chunksDone: 10,
  chunksTotal: 10,
  costUsd: 0,
  failedDocuments: 2,
  orgs: [],
  switchedAt: '2026-12-15T18:00:00.000Z',
};

const post = (body?: unknown) =>
  POST(
    new Request(URL, {
      method: 'POST',
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }) as unknown as NextRequest
  );

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message?: string; details?: Record<string, unknown> };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  mockEnv.TENANCY_MODE = 'multi';
  mockResolveApiKey.mockResolvedValue(null);
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockPrisma.org.findUnique.mockResolvedValue({ id: OTHER });
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockCutover.cutOverEmbeddingSwitch.mockResolvedValue(RUN);
});

describe('POST .../embeddings/switch/cutover — who may call it', () => {
  it('refuses a user who is not a platform admin, before the module is asked', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await post({ acceptUnfinished: true });

    expect([401, 403]).toContain(res.status);
    expect(mockCutover.cutOverEmbeddingSwitch).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses, at multi, a platform admin switched into a customer org', async () => {
    registerForkAdmittingOrgOwners();
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    const res = await post({ acceptUnfinished: true });

    expect(res.status).toBe(403);
    expect((await json(res)).error?.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
    expect(mockCutover.cutOverEmbeddingSwitch).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('POST .../embeddings/switch/cutover — the cut-over', () => {
  it('answers a platform admin at the install org with the Run, and audits it', async () => {
    const res = await post({ acceptUnfinished: true });
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toEqual(RUN);
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'embedding_switch.cutover',
        entityType: 'embedding_switch',
        entityId: RUN.id,
        entityName: 'text-embedding-3-small → nomic-embed-text',
        metadata: { acceptUnfinished: true, failedDocuments: 2, state: 'done' },
      })
    );
  });

  it('passes acceptUnfinished: true through to the cut-over', async () => {
    await post({ acceptUnfinished: true });

    expect(mockCutover.cutOverEmbeddingSwitch).toHaveBeenCalledWith({ acceptUnfinished: true });
  });

  it('defaults acceptUnfinished to false when the body leaves it out, and audits that', async () => {
    await post({});

    expect(mockCutover.cutOverEmbeddingSwitch).toHaveBeenCalledWith({ acceptUnfinished: false });
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ acceptUnfinished: false }),
      })
    );
  });

  it.each([['yes'], [1], [null]])(
    'refuses a non-boolean acceptUnfinished (%j) with 400 before the cut-over is asked',
    async (value) => {
      const res = await post({ acceptUnfinished: value });

      expect(res.status).toBe(400);
      expect(mockCutover.cutOverEmbeddingSwitch).not.toHaveBeenCalled();
      expect(mockLogAdminAction).not.toHaveBeenCalled();
    }
  );

  it('refuses a request with no JSON body with 400', async () => {
    const res = await post();

    expect(res.status).toBe(400);
    expect(mockCutover.cutOverEmbeddingSwitch).not.toHaveBeenCalled();
  });

  it.each([
    ['SWITCH_NOT_FOUND', 404, undefined],
    ['SWITCH_NOT_READY', 409, { switchId: 'sw1', state: 'embedding' }],
    ['CUTOVER_IN_PROGRESS', 409, { switchId: 'sw1' }],
    ['DOCUMENTS_UNFINISHED', 422, { switchId: 'sw1', unfinishedDocuments: 3, failedDocuments: 1 }],
  ] as const)(
    'answers a %s refusal with %i, its code and its details, and audits nothing',
    async (code, status, details) => {
      mockCutover.cutOverEmbeddingSwitch.mockRejectedValue(
        new EmbeddingSwitchError(code, `said ${code}`, details ? { ...details } : undefined)
      );

      const res = await post({ acceptUnfinished: false });
      const body = await json(res);

      expect(res.status).toBe(status);
      expect(body.success).toBe(false);
      expect(body.error?.code).toBe(code);
      expect(body.error?.message).toBe(`said ${code}`);
      if (details) expect(body.error?.details).toEqual(details);
      expect(mockLogAdminAction).not.toHaveBeenCalled();
    }
  );
});
