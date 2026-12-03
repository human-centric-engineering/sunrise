/**
 * Integration Test: Bulk-create provider models
 *
 * POST /api/v1/admin/orchestration/provider-models/bulk
 *
 * Key behaviours:
 *   - Validates the envelope shape + each row
 *   - Pre-checks for existing (providerSlug, modelId) pairs and
 *     reports them in `conflicts` rather than failing the batch
 *   - createMany with skipDuplicates so partial success is honest
 *   - Auto-derives slug from (providerSlug + modelId)
 *
 * @see app/api/v1/admin/orchestration/provider-models/bulk/route.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

import {
  mockAdminUser,
  mockAuthenticatedUser,
  mockUnauthenticatedUser,
} from '@/tests/helpers/auth';

// ─── Mock dependencies ───────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiProviderModel: {
      findMany: vi.fn(() => Promise.resolve([])),
      createMany: vi.fn(() => Promise.resolve({ count: 0 })),
    },
    aiAdminAuditLog: {
      create: vi.fn(() => Promise.resolve({})),
    },
  },
}));

vi.mock('@/lib/orchestration/llm/provider-selector', () => ({
  invalidateModelCache: vi.fn(),
}));

import { POST } from '@/app/api/v1/admin/orchestration/provider-models/bulk/route';
import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';

// ─── Fixtures ────────────────────────────────────────────────────────────────

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    modelId: 'gpt-4o-mini',
    name: 'GPT-4o mini',
    description: 'Fast cheap chat model',
    capabilities: ['chat'],
    tierRole: 'worker',
    reasoningDepth: 'medium',
    latency: 'fast',
    costEfficiency: 'very_high',
    contextLength: 'high',
    toolUse: 'strong',
    bestRole: 'Quick worker for tool calls',
    ...overrides,
  };
}

function makeRequest(body: Record<string, unknown>): NextRequest {
  const bodyStr = JSON.stringify(body);
  const base = {
    method: 'POST',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(bodyStr),
    url: 'http://localhost:3000/api/v1/admin/orchestration/provider-models/bulk',
  };
  return {
    ...base,
    clone: () => ({ ...base }),
  } as unknown as NextRequest;
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('POST /api/v1/admin/orchestration/provider-models/bulk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Authentication', () => {
    it('returns 401 when unauthenticated', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());
      const response = await POST(makeRequest({ providerSlug: 'openai', models: [makeRow()] }));
      expect(response.status).toBe(401);
    });

    it('returns 403 when authenticated as non-admin', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));
      const response = await POST(makeRequest({ providerSlug: 'openai', models: [makeRow()] }));
      expect(response.status).toBe(403);
    });
  });

  describe('Validation', () => {
    it('returns 400 when providerSlug is missing', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const response = await POST(makeRequest({ models: [makeRow()] }));
      expect(response.status).toBe(400);
    });

    it('returns 400 when models array is empty', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const response = await POST(makeRequest({ providerSlug: 'openai', models: [] }));
      expect(response.status).toBe(400);
    });

    it('returns 400 when a row is missing required fields', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [{ modelId: 'gpt-4o' }], // missing tierRole, etc
        })
      );
      expect(response.status).toBe(400);
    });

    it('returns 400 when more than 50 models are submitted', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      const tooMany = Array.from({ length: 51 }, (_, i) => makeRow({ modelId: `gpt-clone-${i}` }));
      const response = await POST(makeRequest({ providerSlug: 'openai', models: tooMany }));
      expect(response.status).toBe(400);
    });
  });

  describe('Successful bulk create', () => {
    it('creates all rows when none conflict', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 3 });

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [
            makeRow({ modelId: 'gpt-4o-mini', name: 'GPT-4o mini' }),
            makeRow({ modelId: 'gpt-4o', name: 'GPT-4o' }),
            makeRow({ modelId: 'gpt-5', name: 'GPT-5' }),
          ],
        })
      );

      expect(response.status).toBe(201);
      const data = await parseJson<{
        data: { created: number; skipped: number; conflicts: Array<{ modelId: string }> };
      }>(response);
      expect(data.data.created).toBe(3);
      expect(data.data.skipped).toBe(0);
      expect(data.data.conflicts).toEqual([]);
    });

    it('writes one admin audit row for the batch (§136 t-1064)', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 2 });

      await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [makeRow({ modelId: 'gpt-4o' }), makeRow({ modelId: 'gpt-5', name: 'GPT-5' })],
        })
      );

      expect(prisma.aiAdminAuditLog.create).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prisma.aiAdminAuditLog.create).mock.calls[0][0].data).toMatchObject({
        action: 'provider_model.bulk_create',
        entityType: 'provider_model',
        entityName: '2 openai models',
        metadata: { providerSlug: 'openai', created: 2, modelIds: ['gpt-4o', 'gpt-5'] },
      });
    });

    it('writes no audit row when nothing was created', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 0 });

      await POST(makeRequest({ providerSlug: 'openai', models: [makeRow()] }));

      expect(prisma.aiAdminAuditLog.create).not.toHaveBeenCalled();
    });

    it('reports partial success when some rows already exist', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      // 2 of the 3 already in matrix (both active — so the conflict
      // reason should be `already_in_matrix`, not `..._inactive`).
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([
        { providerSlug: 'openai', modelId: 'gpt-4o', slug: 'openai-gpt-4o', isActive: true },
        { providerSlug: 'openai', modelId: 'gpt-5', slug: 'openai-gpt-5', isActive: true },
      ] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 1 });

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [
            makeRow({ modelId: 'gpt-4o-mini', name: 'GPT-4o mini' }),
            makeRow({ modelId: 'gpt-4o', name: 'GPT-4o' }),
            makeRow({ modelId: 'gpt-5', name: 'GPT-5' }),
          ],
        })
      );

      expect(response.status).toBe(201);
      const data = await parseJson<{
        data: {
          created: number;
          skipped: number;
          conflicts: Array<{ modelId: string; reason: string }>;
        };
      }>(response);
      expect(data.data.created).toBe(1);
      expect(data.data.skipped).toBe(2);
      expect(data.data.conflicts).toHaveLength(2);
      expect(data.data.conflicts.map((c) => c.modelId).sort()).toEqual(['gpt-4o', 'gpt-5']);
      expect(data.data.conflicts[0].reason).toBe('already_in_matrix');

      // Only the non-conflict row should be passed to createMany.
      const createCall = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      const insertedIds = (createCall?.data as Array<{ modelId: string }>).map((r) => r.modelId);
      expect(insertedIds).toEqual(['gpt-4o-mini']);
    });

    it('reports all-conflict batch as 0 created / N skipped', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([
        {
          providerSlug: 'openai',
          modelId: 'gpt-4o-mini',
          slug: 'openai-gpt-4o-mini',
          isActive: true,
        },
        { providerSlug: 'openai', modelId: 'gpt-4o', slug: 'openai-gpt-4o', isActive: true },
      ] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 0 });

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [makeRow({ modelId: 'gpt-4o-mini' }), makeRow({ modelId: 'gpt-4o' })],
        })
      );

      expect(response.status).toBe(201);
      const data = await parseJson<{ data: { created: number; skipped: number } }>(response);
      expect(data.data.created).toBe(0);
      expect(data.data.skipped).toBe(2);
    });

    it('derives slug from (providerSlug + modelId)', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 1 });

      await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [makeRow({ modelId: 'gpt-4.1', name: 'GPT-4.1' })],
        })
      );

      const call = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      const inserted = (call?.data as Array<{ slug: string; modelId: string }>)[0];
      expect(inserted.slug).toBe('openai-gpt-4-1'); // dot collapses to hyphen
      expect(inserted.modelId).toBe('gpt-4.1');
    });

    it('marks isDefault false and isActive true on created rows', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 1 });

      await POST(makeRequest({ providerSlug: 'openai', models: [makeRow()] }));

      const call = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      const inserted = (call?.data as Array<{ isDefault: boolean; isActive: boolean }>)[0];
      expect(inserted.isDefault).toBe(false);
      expect(inserted.isActive).toBe(true);
    });

    it('flags inactive conflicts with the already_in_matrix_inactive reason', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      // Inactive (soft-deleted) row blocks re-add. Discovery filters
      // these out so the operator sees them as "Discovered", but the
      // unique constraint still applies; the bulk endpoint surfaces
      // the deactivation explicitly so the dialog can prompt for
      // reactivation instead of letting the row silently skip.
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([
        {
          providerSlug: 'openai',
          modelId: 'gpt-4o-mini',
          slug: 'openai-gpt-4o-mini',
          isActive: false,
        },
      ] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 0 });

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [makeRow({ modelId: 'gpt-4o-mini', name: 'GPT-4o mini' })],
        })
      );

      expect(response.status).toBe(201);
      const data = await parseJson<{
        data: {
          created: number;
          skipped: number;
          conflicts: Array<{ modelId: string; reason: string }>;
        };
      }>(response);
      expect(data.data.created).toBe(0);
      expect(data.data.skipped).toBe(1);
      expect(data.data.conflicts).toEqual([
        { modelId: 'gpt-4o-mini', reason: 'already_in_matrix_inactive' },
      ]);
      // Pre-detected — must NOT be passed to createMany. Otherwise the
      // unique constraint would silently drop and the count math
      // would still work but for the wrong reason.
      const createCall = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      expect((createCall?.data as Array<unknown>) ?? []).toHaveLength(0);
    });
  });

  describe('slug clashes (#1116)', () => {
    it('reports a model whose slug a row already holds as a conflict, and does not insert it', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      // A dotted row folds into the same slug as the dashed id.
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([
        {
          providerSlug: 'anthropic',
          modelId: 'claude-haiku-5.5',
          slug: 'anthropic-claude-haiku-5-5',
          isActive: true,
        },
      ] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 1 });

      const response = await POST(
        makeRequest({
          providerSlug: 'anthropic',
          models: [
            makeRow({ modelId: 'claude-haiku-5-5', name: 'claude-haiku-5-5' }),
            makeRow({ modelId: 'claude-opus-5-5', name: 'claude-opus-5-5' }),
          ],
        })
      );

      expect(response.status).toBe(201);
      const data = await parseJson<{
        data: {
          created: number;
          skipped: number;
          conflicts: Array<{ modelId: string; reason: string }>;
        };
      }>(response);
      expect(data.data.conflicts).toEqual([
        { modelId: 'claude-haiku-5-5', reason: 'already_in_matrix' },
      ]);
      expect(data.data.skipped).toBe(1);

      const createCall = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      const insertedIds = (createCall?.data as Array<{ modelId: string }>).map((r) => r.modelId);
      expect(insertedIds).toEqual(['claude-opus-5-5']);

      // The pre-flight looks the derived slugs up as well as the model ids.
      const where = vi.mocked(prisma.aiProviderModel.findMany).mock.calls[0]?.[0]?.where;
      expect(where).toEqual({
        OR: [
          { providerSlug: 'anthropic', modelId: { in: ['claude-haiku-5-5', 'claude-opus-5-5'] } },
          { slug: { in: ['anthropic-claude-haiku-5-5', 'anthropic-claude-opus-5-5'] } },
        ],
      });
    });

    it('flags a slug clash with a deactivated row as already_in_matrix_inactive', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([
        {
          providerSlug: 'anthropic',
          modelId: 'claude-haiku-5.5',
          slug: 'anthropic-claude-haiku-5-5',
          isActive: false,
        },
      ] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 0 });

      const response = await POST(
        makeRequest({
          providerSlug: 'anthropic',
          models: [makeRow({ modelId: 'claude-haiku-5-5', name: 'claude-haiku-5-5' })],
        })
      );

      const data = await parseJson<{
        data: { conflicts: Array<{ modelId: string; reason: string }> };
      }>(response);
      expect(data.data.conflicts).toEqual([
        { modelId: 'claude-haiku-5-5', reason: 'already_in_matrix_inactive' },
      ]);
    });

    it('inserts the first of two requested models that share a slug and reports the second', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([]);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 1 });

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [
            makeRow({ modelId: 'x-1.5', name: 'x-1.5' }),
            makeRow({ modelId: 'x-1-5', name: 'x-1-5' }),
          ],
        })
      );

      expect(response.status).toBe(201);
      const data = await parseJson<{
        data: { skipped: number; conflicts: Array<{ modelId: string; reason: string }> };
      }>(response);
      expect(data.data.conflicts).toEqual([{ modelId: 'x-1-5', reason: 'already_in_matrix' }]);
      expect(data.data.skipped).toBe(1);

      const createCall = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      const insertedIds = (createCall?.data as Array<{ modelId: string }>).map((r) => r.modelId);
      expect(insertedIds).toEqual(['x-1.5']);
    });
  });

  describe('split input/output prices (t-774)', () => {
    it('carries both prices on each row to createMany, null where absent', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiProviderModel.findMany).mockResolvedValue([] as never);
      vi.mocked(prisma.aiProviderModel.createMany).mockResolvedValue({ count: 2 });

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [
            makeRow({
              modelId: 'gpt-4o',
              inputCostPerMillionTokens: 2.5,
              outputCostPerMillionTokens: 10,
            }),
            makeRow({ modelId: 'gpt-4o-mini' }),
          ],
        })
      );

      expect(response.status).toBe(201);
      const call = vi.mocked(prisma.aiProviderModel.createMany).mock.calls[0]?.[0];
      const rows = call?.data as Array<{
        modelId: string;
        inputCostPerMillionTokens: number | null;
        outputCostPerMillionTokens: number | null;
      }>;
      const priced = rows.find((r) => r.modelId === 'gpt-4o');
      const unpriced = rows.find((r) => r.modelId === 'gpt-4o-mini');
      expect(priced?.inputCostPerMillionTokens).toBe(2.5);
      expect(priced?.outputCostPerMillionTokens).toBe(10);
      expect(unpriced?.inputCostPerMillionTokens).toBeNull();
      expect(unpriced?.outputCostPerMillionTokens).toBeNull();
    });

    it('returns 400 and writes nothing when a row sets only one price', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

      const response = await POST(
        makeRequest({
          providerSlug: 'openai',
          models: [
            makeRow({ modelId: 'gpt-4o', inputCostPerMillionTokens: 2.5 }),
            makeRow({ modelId: 'gpt-5' }),
          ],
        })
      );

      expect(response.status).toBe(400);
      const body = await parseJson<{ error: { code: string; details: Record<string, unknown> } }>(
        response
      );
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(body.error.details)).toContain('outputCostPerMillionTokens');
      expect(prisma.aiProviderModel.createMany).not.toHaveBeenCalled();
    });
  });
});
