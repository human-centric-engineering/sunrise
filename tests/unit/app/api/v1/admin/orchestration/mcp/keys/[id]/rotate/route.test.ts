/**
 * Tests: MCP API Key Rotation
 *
 * POST /api/v1/admin/orchestration/mcp/keys/:id/rotate
 *
 * @see app/api/v1/admin/orchestration/mcp/keys/[id]/rotate/route.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Mocks ──────────────────────────────────────────────────────────────────
// Whether a person could use the key in its org (t-1132); its own rules are
// tested in the MCP auth suite. Keyed by user id, so a test says who can.
const usable = vi.hoisted(() => ({ all: true, ids: new Set<string>() }));
// A support session's tenant context, when a test enters one.
const supportContext = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/tenancy/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tenancy/context')>();
  return {
    ...actual,
    getTenantContext: () =>
      supportContext.on ? { orgId: 'org-x', source: 'support' } : actual.getTenantContext(),
  };
});

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

// Whether the caller is the platform; an org admin where a test says not.
vi.mock('@/lib/auth/admin-viewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/admin-viewer')>()),
  administersPlatform: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('@/lib/security/ip', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    mcpApiKey: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('@/lib/orchestration/mcp/auth', () => ({
  generateApiKey: vi.fn(() => ({
    plaintext: 'smcp_newkey123456789',
    hash: 'sha256_newhash',
    prefix: 'smcp_newkey1',
  })),
  mcpKeyUserStanding: vi.fn((userId: string) =>
    Promise.resolve(usable.all || usable.ids.has(userId) ? 'ok' : { refused: 'cannot-mint' })
  ),
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(() => null),
}));

// ─── Imports ────────────────────────────────────────────────────────────────

import { Prisma } from '@prisma/client';
import { auth } from '@/lib/auth/config';
import { administersPlatform } from '@/lib/auth/admin-viewer';
import { prisma } from '@/lib/db/client';
import { generateApiKey } from '@/lib/orchestration/mcp/auth';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import {
  mockAdminUser,
  mockAuthenticatedUser,
  mockUnauthenticatedUser,
} from '@/tests/helpers/auth';
import { POST } from '@/app/api/v1/admin/orchestration/mcp/keys/[id]/rotate/route';

// ─── Helpers ────────────────────────────────────────────────────────────────

const VALID_ID = 'clg1234567890abcdef12345';

function makeRequest(body: Record<string, unknown> = {}): NextRequest {
  return new NextRequest(
    `http://localhost:3000/api/v1/admin/orchestration/mcp/keys/${VALID_ID}/rotate`,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }
  );
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

const EXISTING_KEY = {
  id: VALID_ID,
  name: 'Test Key',
  keyHash: 'sha256_oldhash',
  keyPrefix: 'smcp_oldkey1',
  scopes: ['admin'],
  isActive: true,
  expiresAt: null,
  lastUsedAt: null,
  rateLimitOverride: null,
  createdAt: new Date('2026-04-01'),
  updatedAt: new Date('2026-04-01'),
};

const UPDATED_KEY = {
  id: VALID_ID,
  name: 'Test Key',
  keyPrefix: 'smcp_newkey1',
  scopes: ['admin'],
  isActive: true,
  expiresAt: null,
  lastUsedAt: null,
  rateLimitOverride: null,
  createdAt: new Date('2026-04-01'),
  updatedAt: new Date('2026-04-20'),
};

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('POST /api/v1/admin/orchestration/mcp/keys/:id/rotate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usable.all = true;
    supportContext.on = false;
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(EXISTING_KEY as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(UPDATED_KEY as never);
  });

  // ── Auth ───────────────────────────────────────────────────────────────

  it('returns 401 for unauthenticated requests', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());
    const response = await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    expect(response.status).toBe(401);
  });

  it('returns 403 for non-admin users', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));
    const response = await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    expect(response.status).toBe(403);
  });

  // ── Rate limiting ─────────────────────────────────────────────────────

  // ── Not found ─────────────────────────────────────────────────────────

  it('returns 404 when key not found', async () => {
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(null);
    const response = await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    expect(response.status).toBe(404);
  });

  // ── Happy path ────────────────────────────────────────────────────────

  it('rotates key and returns new plaintextKey', async () => {
    const response = await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    const body = await parseJson<{ success: boolean; data: Record<string, unknown> }>(response);

    expect(response.status).toBe(200);
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(body.success).toBe(true);
    expect(body.data.plaintextKey).toBe('smcp_newkey123456789');
    expect(body.data.keyPrefix).toBe('smcp_newkey1');
  });

  it('refuses an org admin a later expiry for a key that holds a custom scope (t-1278)', async () => {
    vi.mocked(administersPlatform).mockResolvedValueOnce(false);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue({
      ...EXISTING_KEY,
      scopes: ['tools:list', 'billing:write'],
      expiresAt: new Date('2030-01-01'),
    } as never);

    const response = await POST(makeRequest({ expiresAt: null }), {
      params: Promise.resolve({ id: VALID_ID }),
    });

    expect(response.status).toBe(400);
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
  });

  it('refuses an org admin who takes over a dead key that holds a custom scope (t-1278)', async () => {
    // The creator can no longer use it; the admin rotating it can.
    usable.all = false;
    usable.ids = new Set([mockAdminUser().user.id]);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue({
      ...EXISTING_KEY,
      createdBy: 'someone-who-left',
      orgId: 'install',
      scopes: ['tools:list', 'billing:write'],
    } as never);
    const rotate = () => POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });

    vi.mocked(administersPlatform).mockResolvedValueOnce(false);
    expect((await rotate()).status).toBe(400);
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();

    // A platform admin may, and only while the key is as it was judged.
    expect((await rotate()).status).toBe(200);
    expect(vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0].where).toMatchObject({
      isActive: true,
      scopes: { equals: ['tools:list', 'billing:write'] },
    });
  });

  it('answers 412, with no new key, when the key changes between the check and a new expiry (t-1278)', async () => {
    vi.mocked(prisma.mcpApiKey.update).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record', { code: 'P2025', clientVersion: '7' })
    );

    const response = await POST(makeRequest({ expiresAt: '2031-01-01T00:00:00.000Z' }), {
      params: Promise.resolve({ id: VALID_ID }),
    });

    expect(response.status).toBe(412);
    expect(await response.text()).not.toContain('smcp_newkey');
    expect(logAdminAction).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0].where).toEqual({
      id: VALID_ID,
      scopes: { equals: ['admin'] },
      isActive: true,
      expiresAt: null,
    });
  });

  it('calls generateApiKey to create new key material', async () => {
    await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    expect(generateApiKey).toHaveBeenCalledTimes(1);
  });

  it('updates keyHash and keyPrefix in database', async () => {
    await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });

    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: VALID_ID },
        data: expect.objectContaining({
          keyHash: 'sha256_newhash',
          keyPrefix: 'smcp_newkey1',
        }),
      })
    );
  });

  describe('who the key acts as after a rotation (t-1132)', () => {
    const CREATOR = 'creator-1';
    const rotate = () => POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    const updateData = () => vi.mocked(prisma.mcpApiKey.update).mock.calls[0]?.[0].data;

    beforeEach(() => {
      usable.all = false;
      usable.ids.clear();
      supportContext.on = false;
      vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue({
        ...EXISTING_KEY,
        createdBy: CREATOR,
        orgId: null,
      } as never);
    });

    it('keeps the creator when they can still use it: fresh key material, same identity', async () => {
      usable.ids.add(CREATOR);

      const response = await rotate();
      const body = await parseJson<{ data: Record<string, unknown> }>(response);

      expect(response.status).toBe(200);
      expect(updateData()).not.toHaveProperty('creator');
      expect(body.data.createdBy).toBe(CREATOR);
      expect(logAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ previousCreatedBy: CREATOR, createdBy: CREATOR }),
        })
      );
    });

    it('hands a key its creator can no longer use to the admin rotating it, who can', async () => {
      const session = mockAdminUser();
      vi.mocked(auth.api.getSession).mockResolvedValue(session);
      const admin = session?.user.id ?? '';
      usable.ids.add(admin);

      const response = await rotate();
      const body = await parseJson<{ data: Record<string, unknown> }>(response);

      expect(response.status).toBe(200);
      expect(updateData()).toMatchObject({ creator: { connect: { id: admin } } });
      expect(body.data.createdBy).toBe(admin);
      expect(logAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ previousCreatedBy: CREATOR, createdBy: admin }),
        })
      );
    });

    it('refuses with 409, writing nothing, when neither creator nor rotator could use it', async () => {
      const response = await rotate();

      expect(response.status).toBe(409);
      expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
    });

    it('treats an erased creator as one who cannot use it', async () => {
      vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue({
        ...EXISTING_KEY,
        createdBy: null,
        orgId: null,
      } as never);
      const session = mockAdminUser();
      vi.mocked(auth.api.getSession).mockResolvedValue(session);
      usable.ids.add(session?.user.id ?? '');

      await rotate();

      expect(updateData()).toMatchObject({ creator: { connect: { id: session?.user.id } } });
    });

    it('refuses inside a support session before looking the key up', async () => {
      supportContext.on = true;

      const response = await rotate();

      expect(response.status).toBe(403);
      expect(prisma.mcpApiKey.findUnique).not.toHaveBeenCalled();
      expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
    });
  });

  it('does not include keyHash in response', async () => {
    const response = await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    const body = await parseJson<{ data: Record<string, unknown> }>(response);

    expect(body.data).not.toHaveProperty('keyHash');
  });

  it('updates expiresAt when provided in body', async () => {
    // Relative to now: the schema rejects an expiry that is not in the future.
    const expiry = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const response = await POST(makeRequest({ expiresAt: expiry }), {
      params: Promise.resolve({ id: VALID_ID }),
    });

    expect(response.status).toBe(200);
    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expiresAt: new Date(expiry),
        }),
      })
    );
  });

  it('does not change expiresAt when not provided in body', async () => {
    await POST(makeRequest({}), { params: Promise.resolve({ id: VALID_ID }) });

    const updateCall = vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0];
    expect(updateCall.data).not.toHaveProperty('expiresAt');
  });

  it('allows setting expiresAt to null (no expiry)', async () => {
    await POST(makeRequest({ expiresAt: null }), { params: Promise.resolve({ id: VALID_ID }) });

    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expiresAt: null,
        }),
      })
    );
  });

  // ── The org axis (§106, t-673) ─────────────────────────────────────────

  it('never touches the org — rotation replaces the material, not where the key acts', async () => {
    const response = await POST(makeRequest(), { params: Promise.resolve({ id: VALID_ID }) });
    expect(response.status).toBe(200);
    const [args] = vi.mocked(prisma.mcpApiKey.update).mock.calls[0] as [
      { data: Record<string, unknown>; select: Record<string, unknown> },
    ];
    expect(Object.keys(args.data)).not.toContain('orgId');
    // …and reports it, so the operator sees which org the rotated key still serves.
    expect(args.select.orgId).toBe(true);
  });
});
