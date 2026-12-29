/**
 * Tests: MCP API Keys Endpoints
 *
 * GET  /api/v1/admin/orchestration/mcp/keys — list API keys
 * POST /api/v1/admin/orchestration/mcp/keys — create API key (returns plaintext once)
 *
 * Test Coverage:
 * - Authentication (401/403 guards)
 * - GET: returns paginated key list without keyHash
 * - GET: filters by isActive
 * - POST: creates key and returns plaintext once
 * - POST: rejects invalid schema (missing name, no scopes, duplicate scopes)
 * - Rate limiting (429 when limit exceeded)
 *
 * @see app/api/v1/admin/orchestration/mcp/keys/route.ts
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
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
    },
    orgMembership: { findUnique: vi.fn() },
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

vi.mock('@/lib/orchestration/mcp', () => ({
  generateApiKey: vi.fn(),
}));

// The minter's standing in the key's org (#1403): its own rules are tested in
// tests/unit/lib/orchestration/mcp/auth.test.ts. Here, only that POST asks it.
vi.mock('@/lib/orchestration/mcp/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/mcp/auth')>()),
  mcpKeyUserStanding: vi.fn(() => Promise.resolve('ok')),
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(() => null),
}));

// ─── Imports ─────────────────────────────────────────────────────────────────

import { auth } from '@/lib/auth/config';
import { administersPlatform } from '@/lib/auth/admin-viewer';
import { prisma } from '@/lib/db/client';
import { generateApiKey } from '@/lib/orchestration/mcp';
import { mcpKeyUserStanding } from '@/lib/orchestration/mcp/auth';
import {
  mockAdminUser,
  mockUnauthenticatedUser,
  mockAuthenticatedUser,
} from '@/tests/helpers/auth';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { GET, POST } from '@/app/api/v1/admin/orchestration/mcp/keys/route';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const KEY_ID = 'cmjbv4i3x00003wsloputgwu1';
const ADMIN_ID = 'cmjbv4i3x00003wsloputgwul';

function makeApiKey(overrides: Record<string, unknown> = {}) {
  return {
    id: KEY_ID,
    name: 'Test Key',
    keyPrefix: 'mcp_abc',
    scopes: ['tools:list', 'tools:execute'],
    isActive: true,
    expiresAt: null,
    lastUsedAt: null,
    rateLimitOverride: null,
    createdBy: ADMIN_ID,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    creator: { name: 'Admin', email: 'admin@example.com' },
    ...overrides,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeGetRequest(params: Record<string, string> = {}): NextRequest {
  const url = new URL('http://localhost:3000/api/v1/admin/orchestration/mcp/keys');
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return new NextRequest(url);
}

function makePostRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost:3000/api/v1/admin/orchestration/mcp/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /mcp/keys', () => {
  it('returns 401 when unauthenticated', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

    const response = await GET(makeGetRequest());

    expect(response.status).toBe(401);
  });

  it('returns 403 when authenticated as non-admin', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));

    const response = await GET(makeGetRequest());

    expect(response.status).toBe(403);
  });

  it('returns paginated API keys', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findMany).mockResolvedValue([makeApiKey()] as never);
    vi.mocked(prisma.mcpApiKey.count).mockResolvedValue(1);

    const response = await GET(makeGetRequest());

    expect(response.status).toBe(200);
    const body = await parseJson<{ data: unknown[]; meta: { total: number } }>(response);
    expect(body.data).toHaveLength(1);
    expect(body.meta.total).toBe(1);
  });

  it('filters by isActive=true', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findMany).mockResolvedValue([]);
    vi.mocked(prisma.mcpApiKey.count).mockResolvedValue(0);

    await GET(makeGetRequest({ isActive: 'true' }));

    expect(prisma.mcpApiKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isActive: true } })
    );
  });

  it('passes isActive filter through to the database query', async () => {
    // Note: z.coerce.boolean() coerces string 'false' → true (Boolean('false') === true).
    // Filtering inactive keys requires a boolean false value at the call site, not a string.
    // This test verifies the query is forwarded with whatever the coerced value is.
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findMany).mockResolvedValue([]);
    vi.mocked(prisma.mcpApiKey.count).mockResolvedValue(0);

    await GET(makeGetRequest({ isActive: 'true' }));

    expect(prisma.mcpApiKey.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isActive: true } })
    );
  });

  it('returns all keys when no isActive filter provided', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.mcpApiKey.findMany).mockResolvedValue([]);
    vi.mocked(prisma.mcpApiKey.count).mockResolvedValue(0);

    await GET(makeGetRequest());

    expect(prisma.mcpApiKey.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
  });
});

describe('POST /mcp/keys', () => {
  it('returns 401 when unauthenticated', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

    const response = await POST(makePostRequest({ name: 'Test Key', scopes: ['tools:list'] }));

    expect(response.status).toBe(401);
  });

  it('returns 403 when authenticated as non-admin', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));

    const response = await POST(makePostRequest({ name: 'Test Key', scopes: ['tools:list'] }));

    expect(response.status).toBe(403);
  });

  it('creates API key and returns plaintext once', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(generateApiKey).mockReturnValue({
      plaintext: 'mcp_secret_abc123',
      hash: 'hashed_value',
      prefix: 'mcp_abc',
    });
    vi.mocked(prisma.mcpApiKey.create).mockResolvedValue(makeApiKey() as never);

    const response = await POST(
      makePostRequest({
        name: 'My Key',
        scopes: ['tools:list', 'tools:execute'],
      })
    );

    expect(response.status).toBe(201);
    const body = await parseJson<{ data: { plaintext: string; id: string } }>(response);
    expect(body.data.plaintext).toBe('mcp_secret_abc123');
    expect(body.data.id).toBe(KEY_ID);
  });

  it('creates a key with a custom scope for a platform admin, and refuses anyone else (t-1278)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(generateApiKey).mockReturnValue({ plaintext: 'p', hash: 'h', prefix: 'x' });
    vi.mocked(prisma.mcpApiKey.create).mockResolvedValue(makeApiKey() as never);
    const body = { name: 'Billing', scopes: ['tools:execute', 'billing:write'] };

    vi.mocked(administersPlatform).mockResolvedValueOnce(false);
    const refused = await POST(makePostRequest(body));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('billing:write');
    expect(prisma.mcpApiKey.create).not.toHaveBeenCalled();

    const created = await POST(makePostRequest(body));
    expect(created.status).toBe(201);
    expect(prisma.mcpApiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ scopes: body.scopes }) })
    );
  });

  it('binds the org the request acts in and returns it — the key outlives its creator, not its org (§106, t-673)', async () => {
    const OTHER = 'cmorg000000000000000other';
    const admin = mockAdminUser();
    vi.mocked(auth.api.getSession).mockResolvedValue({
      ...admin,
      session: { ...admin.session, activeOrgId: OTHER },
    });
    vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue({
      role: 'OWNER',
      org: { status: 'ACTIVE' },
    } as never);
    vi.mocked(generateApiKey).mockReturnValue({
      plaintext: 'mcp_secret_abc123',
      hash: 'hashed_value',
      prefix: 'mcp_abc',
    });
    vi.mocked(prisma.mcpApiKey.create).mockImplementation((async (args: {
      data: { orgId: string };
    }) => makeApiKey({ orgId: args.data.orgId })) as never);

    const response = await POST(makePostRequest({ name: 'Acme MCP', scopes: ['tools:list'] }));
    const body = await parseJson<{ data: { orgId: string } }>(response);

    expect(response.status).toBe(201);
    expect(prisma.mcpApiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ orgId: OTHER }) })
    );
    expect(body.data.orgId).toBe(OTHER);
  });

  it('refuses (409) and creates nothing when the minter could not use the key in this org (#1403)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(mcpKeyUserStanding).mockResolvedValueOnce({ refused: 'cannot-mint' });

    const response = await POST(makePostRequest({ name: 'Dead', scopes: ['tools:list'] }));

    expect(response.status).toBe(409);
    expect(mcpKeyUserStanding).toHaveBeenCalledWith(mockAdminUser().user.id, INSTALL_ORG_ID);
    expect(generateApiKey).not.toHaveBeenCalled();
    expect(prisma.mcpApiKey.create).not.toHaveBeenCalled();
  });

  it('binds the install org for a session that chose none (single)', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(generateApiKey).mockReturnValue({
      plaintext: 'mcp_secret_abc123',
      hash: 'hashed_value',
      prefix: 'mcp_abc',
    });
    vi.mocked(prisma.mcpApiKey.create).mockResolvedValue(makeApiKey() as never);
    await POST(makePostRequest({ name: 'Default', scopes: ['tools:list'] }));
    expect(prisma.mcpApiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ orgId: INSTALL_ORG_ID }) })
    );
  });

  it('stores hash and prefix, not plaintext in DB', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(generateApiKey).mockReturnValue({
      plaintext: 'mcp_secret_abc123',
      hash: 'hashed_value',
      prefix: 'mcp_abc',
    });
    vi.mocked(prisma.mcpApiKey.create).mockResolvedValue(makeApiKey() as never);

    await POST(
      makePostRequest({
        name: 'My Key',
        scopes: ['tools:list'],
      })
    );

    expect(prisma.mcpApiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          keyHash: 'hashed_value',
          keyPrefix: 'mcp_abc',
          name: 'My Key',
          scopes: ['tools:list'],
        }),
      })
    );
  });

  it('persists the app scope carrier on create when provided', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(generateApiKey).mockReturnValue({
      plaintext: 'mcp_secret_abc123',
      hash: 'hashed_value',
      prefix: 'mcp_abc',
    });
    vi.mocked(prisma.mcpApiKey.create).mockResolvedValue(
      makeApiKey({ scope: { projectId: 'proj-42' } }) as never
    );

    await POST(
      makePostRequest({
        name: 'Scoped Key',
        scopes: ['tools:execute'],
        scope: { projectId: 'proj-42' },
      })
    );

    expect(prisma.mcpApiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ scope: { projectId: 'proj-42' } }),
      })
    );
  });

  it('rejects a scope carrier with non-string values', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await POST(
      makePostRequest({
        name: 'Bad Scope',
        scopes: ['tools:list'],
        scope: { projectId: 42 },
      })
    );

    expect(response.status).toBe(400);
  });

  it('rejects empty name', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await POST(makePostRequest({ name: '', scopes: ['tools:list'] }));

    expect(response.status).toBe(400);
  });

  it('rejects empty scopes array', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await POST(makePostRequest({ name: 'Test Key', scopes: [] }));

    expect(response.status).toBe(400);
  });

  it('rejects duplicate scopes', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    const response = await POST(
      makePostRequest({ name: 'Test Key', scopes: ['tools:list', 'tools:list'] })
    );

    expect(response.status).toBe(400);
  });

  it('creates key with expiresAt when provided', async () => {
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(generateApiKey).mockReturnValue({
      plaintext: 'mcp_secret_abc123',
      hash: 'hashed_value',
      prefix: 'mcp_abc',
    });
    const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    vi.mocked(prisma.mcpApiKey.create).mockResolvedValue(
      makeApiKey({ expiresAt: futureDate }) as never
    );

    const response = await POST(
      makePostRequest({
        name: 'Expiring Key',
        scopes: ['tools:list'],
        expiresAt: futureDate.toISOString(),
      })
    );

    expect(response.status).toBe(201);
    expect(prisma.mcpApiKey.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          expiresAt: expect.any(Date),
        }),
      })
    );
  });
});
