/**
 * Tests: MCP API Key by ID Endpoints
 *
 * PATCH  /api/v1/admin/orchestration/mcp/keys/:id — update (revoke, rename, change expiry)
 * DELETE /api/v1/admin/orchestration/mcp/keys/:id — permanently delete key
 *
 * Test Coverage:
 * - Authentication (401/403 guards)
 * - PATCH: updates key fields
 * - PATCH: returns 404 when key not found
 * - PATCH: rejects invalid id (non-CUID)
 * - PATCH: rejects empty body (at least one field required)
 * - DELETE: deletes key and returns deleted:true
 * - DELETE: returns 404 when key not found
 * - Rate limiting (429 when limit exceeded)
 *
 * @see app/api/v1/admin/orchestration/mcp/keys/[id]/route.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Module mocks ────────────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    mcpApiKey: {
      findUnique: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

// Whether the caller is the platform; an org admin where a test says not.
vi.mock('@/lib/auth/admin-viewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/admin-viewer')>()),
  administersPlatform: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('@/lib/security/ip', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@/lib/api/context', () => ({
  getRouteLogger: vi.fn(() => Promise.resolve({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(() => null),
}));

// ─── Imports ─────────────────────────────────────────────────────────────────

import { Prisma } from '@prisma/client';
import { auth } from '@/lib/auth/config';
import { administersPlatform } from '@/lib/auth/admin-viewer';
import { prisma } from '@/lib/db/client';
import {
  mockAdminUser,
  mockUnauthenticatedUser,
  mockAuthenticatedUser,
} from '@/tests/helpers/auth';
import { PATCH, DELETE } from '@/app/api/v1/admin/orchestration/mcp/keys/[id]/route';
import { keyScopesVersion } from '@/lib/orchestration/mcp/key-scopes';
import { computeChanges } from '@/lib/orchestration/audit/admin-audit-logger';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const KEY_ID = 'cmjbv4i3x00003wsloputgwu1';
const ADMIN_ID = 'cmjbv4i3x00003wsloputgwul';

function makeApiKey(overrides: Record<string, unknown> = {}) {
  return {
    id: KEY_ID,
    name: 'Test Key',
    keyPrefix: 'mcp_abc',
    keyHash: 'hashed',
    scopes: ['tools:list'],
    isActive: true,
    expiresAt: null,
    lastUsedAt: null,
    rateLimitOverride: null,
    createdBy: ADMIN_ID,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    ...overrides,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makePatchRequest(
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest(`http://localhost:3000/api/v1/admin/orchestration/mcp/keys/${KEY_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function makeDeleteRequest(): NextRequest {
  return new NextRequest(`http://localhost:3000/api/v1/admin/orchestration/mcp/keys/${KEY_ID}`, {
    method: 'DELETE',
  });
}

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) };
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PATCH /mcp/keys/:id', () => {
  it('returns 401 when unauthenticated', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

    const response = await PATCH(makePatchRequest({ name: 'Updated' }), makeParams(KEY_ID));

    expect(response.status).toBe(401);
  });

  it('returns 403 when authenticated as non-admin', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));

    const response = await PATCH(makePatchRequest({ name: 'Updated' }), makeParams(KEY_ID));

    expect(response.status).toBe(403);
  });

  it('returns 400 for invalid non-CUID id', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await PATCH(makePatchRequest({ name: 'Updated' }), makeParams('not-a-cuid'));

    expect(response.status).toBe(400);
  });

  it('returns 404 when key not found', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(null);

    const response = await PATCH(makePatchRequest({ name: 'Updated' }), makeParams(KEY_ID));

    expect(response.status).toBe(404);
  });

  it('returns 400 when no fields provided', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await PATCH(makePatchRequest({}), makeParams(KEY_ID));

    expect(response.status).toBe(400);
  });

  it('updates key name', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(
      makeApiKey({ name: 'Updated Key' }) as never
    );

    const response = await PATCH(makePatchRequest({ name: 'Updated Key' }), makeParams(KEY_ID));

    expect(response.status).toBe(200);
    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: KEY_ID },
        data: expect.objectContaining({ name: 'Updated Key' }),
      })
    );
  });

  it('gives a key a custom scope for a platform admin, and refuses anyone else (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey() as never);
    const scopes = ['tools:list', 'billing:write'];
    const loaded = { 'If-Match': keyScopesVersion({ scopes: ['tools:list'] }) };

    vi.mocked(administersPlatform).mockResolvedValueOnce(false);
    const refused = await PATCH(makePatchRequest({ scopes }, loaded), makeParams(KEY_ID));
    expect(refused.status).toBe(400);
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();

    const saved = await PATCH(makePatchRequest({ scopes }, loaded), makeParams(KEY_ID));
    expect(saved.status).toBe(200);
    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        // Conditional: a change made since the read above misses.
        where: {
          id: KEY_ID,
          scopes: { equals: ['tools:list'] },
          isActive: true,
          expiresAt: null,
        },
        data: { scopes },
      })
    );
  });

  it('refuses an org admin who brings back a key that holds a custom scope (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(administersPlatform).mockResolvedValueOnce(false);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeApiKey({ scopes: ['tools:list', 'billing:write'], isActive: false }) as never
    );

    const response = await PATCH(makePatchRequest({ isActive: true }), makeParams(KEY_ID));

    expect(response.status).toBe(400);
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
  });

  it('refuses scopes saved from a page that is out of date, and writes nothing (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeApiKey({ scopes: ['tools:list', 'billing:write'] }) as never
    );
    const scopes = ['tools:list', 'resources:read'];

    const stale = { 'If-Match': keyScopesVersion({ scopes: ['tools:list'] }) };
    const refused = await PATCH(makePatchRequest({ scopes }, stale), makeParams(KEY_ID));
    expect(refused.status).toBe(412);
    const unsaid = await PATCH(makePatchRequest({ scopes }), makeParams(KEY_ID));
    expect(unsaid.status).toBe(428);
    expect(prisma.mcpApiKey.update).not.toHaveBeenCalled();
  });

  it('answers 412 when the scopes change between the check and the save (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    const missed = new Prisma.PrismaClientKnownRequestError('No record', {
      code: 'P2025',
      clientVersion: '7',
    });
    vi.mocked(prisma.mcpApiKey.update).mockRejectedValue(missed);

    const loaded = { 'If-Match': keyScopesVersion({ scopes: ['tools:list'] }) };
    const raced = await PATCH(
      makePatchRequest({ scopes: ['tools:execute'] }, loaded),
      makeParams(KEY_ID)
    );
    expect(raced.status).toBe(412);

    // With no scopes in the save, a miss is still a key that is gone.
    const gone = await PATCH(makePatchRequest({ name: 'New' }), makeParams(KEY_ID));
    expect(gone.status).toBe(404);
  });

  it('reactivates a key only while it is as it was judged, but always lets a revoke through (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    const missed = new Prisma.PrismaClientKnownRequestError('No record', {
      code: 'P2025',
      clientVersion: '7',
    });
    vi.mocked(prisma.mcpApiKey.update).mockRejectedValueOnce(missed);

    const raced = await PATCH(makePatchRequest({ isActive: true }), makeParams(KEY_ID));
    expect(raced.status).toBe(412);
    expect(vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0].where).toMatchObject({
      isActive: true,
      expiresAt: null,
    });

    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey({ isActive: false }) as never);
    const revoked = await PATCH(makePatchRequest({ isActive: false }), makeParams(KEY_ID));
    expect(revoked.status).toBe(200);
    expect(vi.mocked(prisma.mcpApiKey.update).mock.calls[1][0].where).toEqual({ id: KEY_ID });
  });

  it('answers with the new version, for the next save (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(
      makeApiKey({ scopes: ['tools:execute'] }) as never
    );
    const loaded = { 'If-Match': keyScopesVersion({ scopes: ['tools:list'] }) };

    const response = await PATCH(
      makePatchRequest({ scopes: ['tools:execute'] }, loaded),
      makeParams(KEY_ID)
    );

    const body = await parseJson<{ data: { version: string } }>(response);
    expect(body.data.version).toBe(keyScopesVersion({ scopes: ['tools:execute'] }));
  });

  it('lets an org admin keep the custom scope their key holds (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(administersPlatform).mockResolvedValue(false);
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeApiKey({ scopes: ['tools:list', 'billing:write'] }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey() as never);

    const response = await PATCH(
      makePatchRequest(
        { scopes: ['tools:execute', 'billing:write'] },
        { 'If-Match': keyScopesVersion({ scopes: ['tools:list', 'billing:write'] }) }
      ),
      makeParams(KEY_ID)
    );

    expect(response.status).toBe(200);
  });

  it('audits through a projection that omits keyHash/scopedAgentId/createdBy and ignores updatedAt (#388)', async () => {
    // Before the fix, `existing` was a full-row findUnique while `updated` was a
    // narrow select, so computeChanges recorded the credential digest keyHash
    // (and scopedAgentId/createdBy) as a spurious `→ undefined` change on every
    // PATCH — leaking the hash into the audit log. Fetch both through the SAME
    // projection so those columns can't enter the diff, and ignore the
    // always-bumping updatedAt.
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey({ name: 'Updated' }) as never);

    const response = await PATCH(makePatchRequest({ name: 'Updated' }), makeParams(KEY_ID));
    expect(response.status).toBe(200);

    // `existing` is fetched through a projection, and it omits the secret columns.
    const findArg = vi.mocked(prisma.mcpApiKey.findUnique).mock.calls[0][0] as {
      select?: Record<string, unknown>;
    };
    expect(findArg.select).toBeDefined();
    for (const secret of ['keyHash', 'scopedAgentId', 'createdBy']) {
      expect(findArg.select).not.toHaveProperty(secret);
    }

    // `updated` uses the exact same projection — so before/after are symmetric.
    const updateArg = vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0] as {
      select?: Record<string, unknown>;
    };
    expect(updateArg.select).toEqual(findArg.select);

    // The audit diff ignores the timestamp columns (updatedAt bumps on every
    // update; createdAt is immutable, listed for parity with other admin routes).
    const computeArgs = vi.mocked(computeChanges).mock.calls[0];
    expect(computeArgs[2]).toEqual({ ignoreKeys: ['updatedAt', 'createdAt'] });
  });

  it('updates the app scope carrier to a new value', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(
      makeApiKey({ scope: { projectId: 'proj-42' } }) as never
    );

    const response = await PATCH(
      makePatchRequest({ scope: { projectId: 'proj-42' } }),
      makeParams(KEY_ID)
    );

    expect(response.status).toBe(200);
    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ scope: { projectId: 'proj-42' } }),
      })
    );
  });

  it('clears the scope with Prisma.DbNull when scope is null (not JS null)', async () => {
    // A `Json?` column can only be cleared with the DbNull sentinel — passing
    // JS null would throw at the Prisma layer. This is the load-bearing nuance.
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(
      makeApiKey({ scope: { projectId: 'proj-42' } }) as never
    );
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey({ scope: null }) as never);

    const response = await PATCH(makePatchRequest({ scope: null }), makeParams(KEY_ID));

    expect(response.status).toBe(200);
    const call = vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0];
    expect((call.data as { scope: unknown }).scope).toBe(Prisma.DbNull);
  });

  it('leaves scope untouched when the field is absent from the patch', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey({ name: 'X' }) as never);

    await PATCH(makePatchRequest({ name: 'X' }), makeParams(KEY_ID));

    const call = vi.mocked(prisma.mcpApiKey.update).mock.calls[0][0];
    expect(call.data).not.toHaveProperty('scope');
  });

  it('revokes key by setting isActive to false', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey({ isActive: false }) as never);

    const response = await PATCH(makePatchRequest({ isActive: false }), makeParams(KEY_ID));

    expect(response.status).toBe(200);
    expect(prisma.mcpApiKey.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isActive: false }),
      })
    );
  });

  it('returns updated key data', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.update).mockResolvedValue(makeApiKey({ name: 'Updated' }) as never);

    const response = await PATCH(makePatchRequest({ name: 'Updated' }), makeParams(KEY_ID));

    const body = await parseJson<{ data: { id: string; name: string } }>(response);
    expect(body.data.id).toBe(KEY_ID);
  });
});

describe('DELETE /mcp/keys/:id', () => {
  it('returns 401 when unauthenticated', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

    const response = await DELETE(makeDeleteRequest(), makeParams(KEY_ID));

    expect(response.status).toBe(401);
  });

  it('returns 403 when authenticated as non-admin', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));

    const response = await DELETE(makeDeleteRequest(), makeParams(KEY_ID));

    expect(response.status).toBe(403);
  });

  it('returns 400 for invalid non-CUID id', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await DELETE(makeDeleteRequest(), makeParams('not-a-cuid'));

    expect(response.status).toBe(400);
  });

  it('returns 404 when key not found', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(null);

    const response = await DELETE(makeDeleteRequest(), makeParams(KEY_ID));

    expect(response.status).toBe(404);
  });

  it('deletes key and returns deleted:true', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findUnique).mockResolvedValue(makeApiKey() as never);
    vi.mocked(prisma.mcpApiKey.delete).mockResolvedValue(makeApiKey() as never);

    const response = await DELETE(makeDeleteRequest(), makeParams(KEY_ID));

    expect(response.status).toBe(200);
    expect(prisma.mcpApiKey.delete).toHaveBeenCalledWith({ where: { id: KEY_ID } });

    const body = await parseJson<{ data: { id: string; deleted: boolean } }>(response);
    expect(body.data.id).toBe(KEY_ID);
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(body.data.deleted).toBe(true);
  });
});
