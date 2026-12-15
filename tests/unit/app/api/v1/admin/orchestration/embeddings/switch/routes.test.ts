/**
 * Unit Tests: the embedding switch endpoints (§132 t-1252)
 *
 *   GET  /api/v1/admin/orchestration/embeddings/switch
 *   POST /api/v1/admin/orchestration/embeddings/switch
 *   POST /api/v1/admin/orchestration/embeddings/switch/estimate
 *   POST /api/v1/admin/orchestration/embeddings/switch/cancel
 *
 * Real `withAdminAuth` and the request schema; the switch module is mocked,
 * with `EmbeddingSwitchError` real so its status and code reach the answer.
 * Pins, for each of the four: a platform admin at the install org is
 * answered; a user who is not one is refused; at `multi` an admin switched
 * into a customer org is refused before the module is asked. And: a start
 * answers 201 and is audited; a refusal keeps its status and code.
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

const mockSwitch = vi.hoisted(() => ({
  getEmbeddingSwitchView: vi.fn(),
  startEmbeddingSwitch: vi.fn(),
  cancelEmbeddingSwitch: vi.fn(),
  estimateEmbeddingSwitch: vi.fn(),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/read', () => ({
  getEmbeddingSwitchView: mockSwitch.getEmbeddingSwitchView,
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/start', () => ({
  startEmbeddingSwitch: mockSwitch.startEmbeddingSwitch,
  cancelEmbeddingSwitch: mockSwitch.cancelEmbeddingSwitch,
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/estimate', () => ({
  estimateEmbeddingSwitch: mockSwitch.estimateEmbeddingSwitch,
}));

import { GET, POST } from '@/app/api/v1/admin/orchestration/embeddings/switch/route';
import { POST as ESTIMATE } from '@/app/api/v1/admin/orchestration/embeddings/switch/estimate/route';
import { POST as CANCEL } from '@/app/api/v1/admin/orchestration/embeddings/switch/cancel/route';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';
const BASE = 'http://localhost/api/v1/admin/orchestration/embeddings/switch';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return { ...base, session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

const RUN = {
  id: 'cmswitch0000000000000001',
  state: 'embedding',
  fromModelId: 'text-embedding-3-small',
  toModelId: 'nomic-embed-text',
  startedAt: '2026-12-15T17:00:00.000Z',
  startedBy: { id: 'u1', name: 'Ada' },
  chunksDone: 0,
  chunksTotal: 10,
  costUsd: 0,
  failedDocuments: 0,
  orgs: [],
  switchedAt: null,
};

const request = (path: string, method: 'GET' | 'POST', body?: unknown) =>
  new Request(`${BASE}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }) as unknown as NextRequest;

const CALLS = {
  'GET switch': () => GET(request('', 'GET')),
  'POST switch': () => POST(request('', 'POST', { modelId: 'nomic-embed-text' })),
  'POST estimate': () => ESTIMATE(request('/estimate', 'POST', { modelId: 'nomic-embed-text' })),
  'POST cancel': () => CANCEL(request('/cancel', 'POST')),
};

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message?: string; details?: Record<string, unknown> };
  };
}

const anyModuleCall = () => Object.values(mockSwitch).some((fn) => fn.mock.calls.length > 0);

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
  mockSwitch.getEmbeddingSwitchView.mockResolvedValue({ current: null, run: null, candidates: [] });
  mockSwitch.startEmbeddingSwitch.mockResolvedValue(RUN);
  mockSwitch.cancelEmbeddingSwitch.mockResolvedValue({ ...RUN, state: 'cancelled' });
  mockSwitch.estimateEmbeddingSwitch.mockResolvedValue({
    chunks: 10,
    orgs: 2,
    estimatedCostUsd: 0.01,
    local: false,
  });
});

describe('who may call the switch endpoints', () => {
  it.each(Object.entries(CALLS))(
    '%s refuses a user who is not a platform admin',
    async (_, call) => {
      mockGetSession.mockResolvedValue(session('USER'));

      const res = await call();

      expect([401, 403]).toContain(res.status);
      expect(anyModuleCall()).toBe(false);
    }
  );

  it.each(Object.entries(CALLS))(
    '%s refuses, at multi, a platform admin switched into a customer org',
    async (_, call) => {
      registerForkAdmittingOrgOwners();
      mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

      const res = await call();

      expect(res.status).toBe(403);
      expect((await json(res)).error?.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
      expect(anyModuleCall()).toBe(false);
    }
  );

  it.each(Object.entries(CALLS))(
    '%s answers a platform admin at the install org',
    async (_, call) => {
      const res = await call();

      expect(res.status).toBeLessThan(300);
      expect(anyModuleCall()).toBe(true);
    }
  );
});

describe('GET .../embeddings/switch', () => {
  it('answers the view the module reads', async () => {
    const view = {
      current: { modelId: 'a', provider: 'openai', dimensions: 1536 },
      run: RUN,
      candidates: [
        { modelId: 'b', provider: 'ollama', dimensions: 768, selectable: true, whyNot: null },
      ],
    };
    mockSwitch.getEmbeddingSwitchView.mockResolvedValue(view);

    const res = await CALLS['GET switch']();

    expect(res.status).toBe(200);
    expect((await json(res)).data).toEqual(view);
  });
});

describe('POST .../embeddings/switch', () => {
  it('starts the switch with the trimmed body and the admin, answers 201, and audits it', async () => {
    const res = await POST(
      request('', 'POST', { modelId: ' nomic-embed-text ', provider: 'ollama' })
    );

    expect(res.status).toBe(201);
    expect((await json(res)).data).toEqual(RUN);
    expect(mockSwitch.startEmbeddingSwitch).toHaveBeenCalledWith(
      { modelId: 'nomic-embed-text', provider: 'ollama' },
      { userId: createMockAuthSession().user.id }
    );
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'embedding_switch.start',
        entityType: 'embedding_switch',
        entityId: RUN.id,
      })
    );
  });

  it('refuses a body with no model before starting anything', async () => {
    const res = await POST(request('', 'POST', { provider: 'ollama' }));

    expect(res.status).toBe(400);
    expect(mockSwitch.startEmbeddingSwitch).not.toHaveBeenCalled();
  });

  it.each([
    ['SWITCH_RUNNING', 409],
    ['MODEL_NOT_ACTIVE', 422],
    ['MODEL_IN_USE', 422],
    ['EMBEDDING_WIDTH_NOT_INDEXED', 422],
  ] as const)(
    'answers a %s refusal with %i and its code, and audits nothing',
    async (code, status) => {
      mockSwitch.startEmbeddingSwitch.mockRejectedValue(
        new EmbeddingSwitchError(code, `said ${code}`)
      );

      const res = await CALLS['POST switch']();
      const body = await json(res);

      expect(res.status).toBe(status);
      expect(body.error?.code).toBe(code);
      expect(body.error?.message).toBe(`said ${code}`);
      expect(mockLogAdminAction).not.toHaveBeenCalled();
    }
  );
});

describe('POST .../embeddings/switch/estimate', () => {
  it('answers the estimate for the model asked', async () => {
    const res = await CALLS['POST estimate']();

    expect(res.status).toBe(200);
    expect((await json(res)).data).toEqual({
      chunks: 10,
      orgs: 2,
      estimatedCostUsd: 0.01,
      local: false,
    });
    expect(mockSwitch.estimateEmbeddingSwitch).toHaveBeenCalledWith({
      modelId: 'nomic-embed-text',
    });
  });

  it('keeps a refusal’s status', async () => {
    mockSwitch.estimateEmbeddingSwitch.mockRejectedValue(
      new EmbeddingSwitchError('MODEL_AMBIGUOUS', 'name the provider')
    );

    const res = await CALLS['POST estimate']();

    expect(res.status).toBe(422);
    expect((await json(res)).error?.code).toBe('MODEL_AMBIGUOUS');
  });
});

describe('POST .../embeddings/switch/cancel', () => {
  it('answers the cancelled Run and audits it', async () => {
    const res = await CALLS['POST cancel']();

    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ id: RUN.id, state: 'cancelled' });
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'embedding_switch.cancel', entityId: RUN.id })
    );
  });

  it.each([
    ['SWITCH_NOT_FOUND', 404],
    ['SWITCH_NOT_CANCELLABLE', 409],
  ] as const)('answers %s with %i', async (code, status) => {
    mockSwitch.cancelEmbeddingSwitch.mockRejectedValue(new EmbeddingSwitchError(code, 'no'));

    const res = await CALLS['POST cancel']();

    expect(res.status).toBe(status);
    expect((await json(res)).error?.code).toBe(code);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});
