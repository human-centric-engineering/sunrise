/**
 * Integration Test: Admin Orchestration — Settings singleton
 *
 * GET   /api/v1/admin/orchestration/settings
 * PATCH /api/v1/admin/orchestration/settings
 *
 * @see app/api/v1/admin/orchestration/settings/route.ts
 *
 * Key assertions:
 *   - Admin auth required on both verbs (401 / 403)
 *   - GET upserts on first call, returns hydrated defaults
 *   - PATCH happy path merges partial updates
 *   - PATCH rejects unknown task-type model ids (400 ValidationError)
 *   - PATCH rejects negative budgets (400 ValidationError)
 *   - PATCH enforces rate limit (429)
 *   - PATCH invalidates the settings cache
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, PATCH } from '@/app/api/v1/admin/orchestration/settings/route';
import { computeChanges } from '@/lib/orchestration/audit/admin-audit-logger';
import { confidentialModelProblem } from '@/lib/orchestration/llm/confidential-route';
import { isSealedSecretKeyConfigured } from '@/lib/security/sealed-secrets';
import { countOrgsWithProviderKeys } from '@/lib/orchestration/llm/org-provider-keys';
import { forgetMessageEmbeddingFailures } from '@/lib/orchestration/chat/message-embedder';
import {
  clearMessageVectorsAhead,
  planDirectEmbeddingChange,
  removeOtherModelsMessageVectors,
} from '@/lib/orchestration/knowledge/embedding-switch/direct-change';
import {
  embeddingsDefaultHasNoEffect,
  refusedEmbeddingModelChange,
} from '@/lib/orchestration/knowledge/embedding-switch/settings-guard';
import { getTenantContext } from '@/lib/tenancy/context';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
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

vi.mock('@/lib/db/client', () => {
  const prisma = {
    aiOrchestrationSettings: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    // Orgs holding their own AI keys, counted for the switch (§137 t-1044)
    aiOrgProviderKey: { findMany: vi.fn(async () => []) },
    // Watched so a test can show a save asks erasure nothing (t-899)
    dataErasureReceipt: { findMany: vi.fn(async () => []) },
    // The row lock a versioned save of the escalation list takes (t-899)
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(),

    // A default naming its provider must name an active one (§136 t-1068).
    // Default: every slug is an active provider; specific tests override.
    aiProviderConfig: { findFirst: vi.fn(async () => ({ id: 'pc_001' })) },
    aiProviderModel: {
      // Registry hydration: PATCH calls hydrateFromDb() before validating.
      // These fixtures carry no DB-managed rows, so return an empty matrix —
      // model-id validation then falls back to the static/mocked registry.
      findMany: vi.fn(async () => []),
      // Audio default validation: PATCH checks the chosen modelId
      // exists in the matrix with capabilities including 'audio'.
      // Default: every audio-shaped id matches; specific tests
      // override per case.
      findFirst: vi.fn(async () => ({ id: 'cm_audio_001' })),
      // activeEmbeddingModelId validation: PATCH looks up the FK and
      // checks `isActive`, `capabilities`, and `dimensions`. Default:
      // valid embedding-capable row; specific tests override.
      findUnique: vi.fn(async () => ({
        isActive: true,
        capabilities: ['embedding'],
        dimensions: 1536,
      })),
    },
  };
  prisma.$transaction.mockImplementation((cb: (tx: typeof prisma) => unknown) => cb(prisma));
  return { prisma };
});

// Whether a sealed-secret master key is configured decides whether orgs' own
// AI keys can be switched on (§137 t-1044); scripted per test, off by default.
vi.mock('@/lib/security/sealed-secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/security/sealed-secrets')>()),
  isSealedSecretKeyConfigured: vi.fn(() => false),
}));

// How many orgs hold their own AI keys (§137 t-1044): its query, and that it
// counts nothing at single, are the module's own tests. Here only what the
// route does with the answer.
vi.mock('@/lib/orchestration/llm/org-provider-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/llm/org-provider-keys')>()),
  countOrgsWithProviderKeys: vi.fn(async () => 0),
}));

// Whether a save may change the embedding model here or only through the
// switch (§132 t-1252). Its rules are the module's own test; here only what the
// route does with the answer. Allowed unless a test says otherwise.
vi.mock('@/lib/orchestration/knowledge/embedding-switch/settings-guard', () => ({
  refusedEmbeddingModelChange: vi.fn(async () => null),
  embeddingsDefaultHasNoEffect: vi.fn(async () => false),
}));

// What a pick takes out of the message vectors (t-1256) is proved in
// embedding-switch/direct-change.test.ts; here only what the route does with it.
vi.mock('@/lib/orchestration/knowledge/embedding-switch/direct-change', () => ({
  planDirectEmbeddingChange: vi.fn(async () => null),
  clearMessageVectorsAhead: vi.fn(async () => undefined),
  removeOtherModelsMessageVectors: vi.fn(async () => 0),
}));
vi.mock('@/lib/orchestration/chat/message-embedder', () => ({
  forgetMessageEmbeddingFailures: vi.fn(async () => undefined),
}));

// Whether a model can be the model for confidential messages (§130 t-1038)
// reads the provider rows; its own tests prove which it accepts. Usable unless
// a test says otherwise.
vi.mock('@/lib/orchestration/llm/confidential-route', () => ({
  confidentialModelProblem: vi.fn(async () => null),
}));

vi.mock('@/lib/orchestration/llm/model-registry', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    computeDefaultModelMap: vi.fn(() => ({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      // Computed audio default is intentionally empty — audio support
      // is matrix-driven, the operator picks from active rows with
      // capabilities:['audio']. Mocking it as '' mirrors production.
      audio: '',
    })),
    validateTaskDefaults: vi.fn((defaults: Record<string, string>) => {
      const errors: Array<{ task: string; message: string }> = [];
      for (const [task, id] of Object.entries(defaults)) {
        if (id === 'not-a-real-model') {
          errors.push({ task, message: `Unknown model "${id}"` });
        }
      }
      return errors;
    }),
  };
});

vi.mock('@/lib/orchestration/llm/settings-resolver', () => ({
  invalidateSettingsCache: vi.fn(),
  getDefaultModelForTask: vi.fn(),
}));

vi.mock('@/lib/orchestration/llm/embedding-models', () => ({
  // Minimal fixture shaped like EmbeddingModelInfo — only `model` is read.
  // Tests that exercise the embeddings-validation guard override this in
  // their own `beforeEach` if they need a different set.
  getEmbeddingModels: vi.fn(async () => [
    { model: 'text-embedding-3-small' },
    { model: 'voyage-3' },
    { model: 'nomic-embed-text' },
  ]),
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(),
}));

// ─── Imports after mocks ─────────────────────────────────────────────────────

import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';
import { computeDefaultModelMap } from '@/lib/orchestration/llm/model-registry';
import { invalidateSettingsCache } from '@/lib/orchestration/llm/settings-resolver';
import { invalidateOrchestrationSettingsCache } from '@/lib/orchestration/settings';
import { updateOrchestrationSettingsSchema } from '@/lib/validations/orchestration';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const NOW = new Date('2026-04-11T00:00:00.000Z');

function makeSettingsRow(
  overrides: Partial<{
    defaultModels: unknown;
    globalMonthlyBudgetUsd: number | null;
    searchConfig: unknown;
    lastSeededAt: Date | null;
    defaultApprovalTimeoutMs: number | null;
    approvalDefaultAction: string | null;
    inputGuardMode: string | null;
    outputGuardMode: string | null;
    citationGuardMode: string | null;
    webhookRetentionDays: number | null;
    webhookDlqRetentionDays: number | null;
    costLogRetentionDays: number | null;
    auditLogRetentionDays: number | null;
    executionRetentionDays: number | null;
    maxConversationsPerUser: number | null;
    maxMessagesPerConversation: number | null;
    embedAllowedOrigins: unknown;
    voiceInputGloballyEnabled: boolean;
    imageInputGloballyEnabled: boolean;
    documentInputGloballyEnabled: boolean;
    activeEmbeddingModelId: string | null;
  }> = {}
) {
  return {
    id: 'cmjbv4i3x00003wsloputgwu1',
    slug: 'global',
    defaultModels: {
      routing: 'claude-haiku-4-5',
      chat: 'claude-sonnet-4-6',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
    },
    globalMonthlyBudgetUsd: null as number | null,
    searchConfig: null as unknown,
    lastSeededAt: null as Date | null,
    defaultApprovalTimeoutMs: null as number | null,
    approvalDefaultAction: 'deny' as string | null,
    inputGuardMode: 'log_only' as string | null,
    outputGuardMode: 'log_only' as string | null,
    citationGuardMode: 'log_only' as string | null,
    webhookRetentionDays: null as number | null,
    webhookDlqRetentionDays: null as number | null,
    costLogRetentionDays: null as number | null,
    auditLogRetentionDays: null as number | null,
    executionRetentionDays: null as number | null,
    maxConversationsPerUser: null as number | null,
    maxMessagesPerConversation: null as number | null,
    voiceInputGloballyEnabled: true as boolean,
    imageInputGloballyEnabled: true as boolean,
    documentInputGloballyEnabled: true as boolean,
    activeEmbeddingModelId: null as string | null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeGet(): NextRequest {
  return new NextRequest('http://localhost:3000/api/v1/admin/orchestration/settings');
}

function makePatch(body: unknown, ifMatch: string | null = null): NextRequest {
  return new NextRequest('http://localhost:3000/api/v1/admin/orchestration/settings', {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      ...(ifMatch === null ? {} : { 'if-match': ifMatch }),
    },
    body: JSON.stringify(body),
  });
}

async function parseJson<T>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T;
}

import { escalationVersion } from '@/lib/orchestration/config-versions';

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Admin Orchestration — /settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(prisma.dataErasureReceipt.findMany).mockResolvedValue([]);
    // The settings singleton is cached for 30s (#442) — module state that
    // outlives a test, so without this each GET would serve the row the
    // previous test mocked.
    invalidateOrchestrationSettingsCache();
  });

  describe('GET — Authentication & Authorization', () => {
    it('returns 401 when unauthenticated', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());
      const res = await GET(makeGet());
      expect(res.status).toBe(401);
    });

    it('returns 403 when authenticated as non-admin', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));
      const res = await GET(makeGet());
      expect(res.status).toBe(403);
    });
  });

  describe('GET — Successful response', () => {
    it('upserts on first call and returns hydrated settings', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow() as never
      );

      const res = await GET(makeGet());

      expect(res.status).toBe(200);
      expect(prisma.aiOrchestrationSettings.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { slug: 'global' } })
      );
      const body = await parseJson<{
        success: boolean;
        data: {
          slug: string;
          defaultModels: Record<string, string>;
          globalMonthlyBudgetUsd: number | null;
          searchConfig: unknown;
          lastSeededAt: string | null;
        };
      }>(res);
      // test-review:accept tobe_true — structural boolean assertion on API response field
      expect(body.success).toBe(true);
      expect(body.data.slug).toBe('global');
      expect(body.data.defaultModels.chat).toBe('claude-sonnet-4-6');
      expect(body.data.globalMonthlyBudgetUsd).toBeNull();
      expect(body.data.searchConfig).toBeNull();
      expect(body.data.lastSeededAt).toBeNull();
    });

    it('fills missing task keys from computed defaults', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ defaultModels: { chat: 'claude-sonnet-4-6' } }) as never
      );

      const res = await GET(makeGet());
      const body = await parseJson<{ data: { defaultModels: Record<string, string> } }>(res);

      // routing/reasoning/embeddings filled from computeDefaultModelMap mock
      expect(body.data.defaultModels.routing).toBe('claude-haiku-4-5');
      expect(body.data.defaultModels.reasoning).toBe('claude-opus-4-6');
      expect(body.data.defaultModels.embeddings).toBe('claude-haiku-4-5');
      // Stored key wins
      expect(body.data.defaultModels.chat).toBe('claude-sonnet-4-6');
    });
  });

  describe('GET — Malformed stored defaultModels', () => {
    // Exercises parseStoredDefaults() fail branch: whatever the stored JSON
    // is (string, array, null, nested object with non-string values), it
    // must safely collapse to {} and the response must fall back to the
    // computed registry defaults.
    it.each([
      ['string', 'not-an-object'],
      ['array', ['claude-haiku-4-5']],
      ['null', null],
      ['nested non-string values', { chat: 42, routing: { id: 'x' } }],
    ])('collapses %s stored defaultModels to registry defaults', async (_label, stored) => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ defaultModels: stored as never }) as never
      );

      const res = await GET(makeGet());

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { defaultModels: Record<string, string> } }>(res);
      // All five task keys fall back to the computeDefaultModelMap mock.
      // `audio` is intentionally '' — matrix-driven, no registry suggestion.
      expect(body.data.defaultModels).toEqual({
        routing: 'claude-haiku-4-5',
        chat: 'claude-haiku-4-5',
        reasoning: 'claude-opus-4-6',
        embeddings: 'claude-haiku-4-5',
        audio: '',
      });
    });
  });

  describe('PATCH — Authentication & Authorization', () => {
    it('returns 401 when unauthenticated', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());
      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 50 }));
      expect(res.status).toBe(401);
    });

    it('returns 403 when authenticated as non-admin', async () => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAuthenticatedUser('USER'));
      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 50 }));
      expect(res.status).toBe(403);
    });
  });

  describe('PATCH — Happy path', () => {
    beforeEach(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
    });

    it('updates globalMonthlyBudgetUsd and invalidates cache', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ globalMonthlyBudgetUsd: 500 }) as never
      );

      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 500 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { globalMonthlyBudgetUsd: number | null } }>(res);
      expect(body.data.globalMonthlyBudgetUsd).toBe(500);
      expect(vi.mocked(invalidateSettingsCache)).toHaveBeenCalledOnce();
    });

    it('excludes the always-bumping updatedAt/createdAt from the audit diff (#396)', async () => {
      // The settings row carries `updatedAt`/`createdAt`; both change (or are
      // asymmetric) across a save, so the route must filter them out of the
      // audit diff. computeChanges' ignoreKeys behaviour is unit-tested for real
      // in admin-audit-logger.test.ts.
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ globalMonthlyBudgetUsd: 500 }) as never
      );

      await PATCH(makePatch({ globalMonthlyBudgetUsd: 500 }));

      expect(vi.mocked(computeChanges).mock.calls.at(-1)?.[2]).toEqual({
        ignoreKeys: ['updatedAt', 'createdAt'],
      });
    });

    it('clears the global cap when set to null', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ globalMonthlyBudgetUsd: null }) as never
      );

      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: null }));
      expect(res.status).toBe(200);
    });

    describe('stores only what was sent, beside what was stored (t-1283)', () => {
      const suggest = vi.mocked(computeDefaultModelMap).getMockImplementation()!;
      afterEach(() => {
        vi.mocked(computeDefaultModelMap).mockImplementation(suggest);
      });

      /** The stored map this save wrote, on an install whose cheapest model is a speech model. */
      async function savedMap(stored: unknown, sent: Record<string, string>, row = true) {
        vi.mocked(computeDefaultModelMap).mockReturnValue({
          routing: 'whisper-1',
          chat: 'whisper-1',
          reasoning: 'gpt-5',
          embeddings: '',
          audio: '',
        });
        vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
          (row ? makeSettingsRow({ defaultModels: stored }) : null) as never
        );
        vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
          makeSettingsRow() as never
        );
        const res = await PATCH(makePatch({ defaultModels: sent }));
        expect(res.status).toBe(200);
        const [arg] = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls.at(-1)!;
        return row ? arg.update.defaultModels : arg.create.defaultModels;
      }

      it('leaves every row nobody chose unset', async () => {
        expect(await savedMap({}, { embeddings: 'text-embedding-3-small' })).toEqual({
          embeddings: 'text-embedding-3-small',
        });
      });

      it('and when this save creates the settings row', async () => {
        expect(await savedMap(null, { embeddings: 'text-embedding-3-small' }, false)).toEqual({
          embeddings: 'text-embedding-3-small',
        });
      });

      it('leaves a stored value as it is, a wrong one included', async () => {
        const stored = { chat: 'whisper-1', routing: 'whisper-1', reasoning: 'gpt-5', audio: '' };
        expect(await savedMap(stored, { reasoning: 'claude-opus-4-6' })).toEqual({
          ...stored,
          reasoning: 'claude-opus-4-6',
        });
      });

      it('replaces a stored value with the one sent', async () => {
        expect(await savedMap({ chat: 'whisper-1' }, { chat: 'claude-sonnet-4-6' })).toEqual({
          chat: 'claude-sonnet-4-6',
        });
      });
    });

    it('updates defaultModels with a full map (routing key changed)', async () => {
      // Note: z.record(z.enum(TASK_TYPES), ...) requires ALL 4 task keys to be present.
      // The route merges the incoming full map with the existing row on the server side,
      // so a "partial update" from the client perspective means sending all keys but
      // changing only one value — which is what this test verifies.
      //
      // The validateTaskDefaults mock accepts any model id except 'not-a-real-model'.
      // The embeddings slot is also re-validated by the route against the
      // DB-backed embedding-model registry (mocked above), so we use a real
      // embedding id here.
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({
          defaultModels: {
            routing: 'claude-opus-4-6',
            chat: 'claude-sonnet-4-6',
            reasoning: 'claude-opus-4-6',
            embeddings: 'text-embedding-3-small',
          },
        }) as never
      );

      const res = await PATCH(
        makePatch({
          defaultModels: {
            routing: 'claude-opus-4-6', // changed
            chat: 'claude-sonnet-4-6',
            reasoning: 'claude-opus-4-6',
            embeddings: 'text-embedding-3-small',
          },
        })
      );

      // Assert: 200 because all model ids are accepted by the validateTaskDefaults
      // mock and the embeddings id is in the embedding-models mock fixture.
      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { defaultModels: Record<string, string> } }>(res);
      expect(body.data.defaultModels.routing).toBe('claude-opus-4-6');
      expect(vi.mocked(invalidateSettingsCache)).toHaveBeenCalledOnce();
    });

    it('updates searchConfig and invalidates cache', async () => {
      const config = { keywordBoostWeight: -0.05, vectorWeight: 1.2 };
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ searchConfig: config }) as never
      );

      const res = await PATCH(makePatch({ searchConfig: config }));

      expect(res.status).toBe(200);
      const body = await parseJson<{
        data: { searchConfig: { keywordBoostWeight: number; vectorWeight: number } | null };
      }>(res);
      expect(body.data.searchConfig).toEqual(config);
      expect(vi.mocked(invalidateSettingsCache)).toHaveBeenCalledOnce();
    });

    it('updates defaultApprovalTimeoutMs', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ defaultApprovalTimeoutMs: 30_000 }) as never
      );

      const res = await PATCH(makePatch({ defaultApprovalTimeoutMs: 30_000 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { defaultApprovalTimeoutMs: number | null } }>(res);
      expect(body.data.defaultApprovalTimeoutMs).toBe(30_000);
      expect(vi.mocked(invalidateSettingsCache)).toHaveBeenCalledOnce();
    });

    it('updates approvalDefaultAction to allow', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ approvalDefaultAction: 'allow' }) as never
      );

      const res = await PATCH(makePatch({ approvalDefaultAction: 'allow' }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { approvalDefaultAction: string | null } }>(res);
      expect(body.data.approvalDefaultAction).toBe('allow');
    });

    it('updates voiceInputGloballyEnabled to false (org-wide kill switch)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ voiceInputGloballyEnabled: false }) as never
      );

      const res = await PATCH(makePatch({ voiceInputGloballyEnabled: false }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { voiceInputGloballyEnabled: boolean } }>(res);
      expect(body.data.voiceInputGloballyEnabled).toBe(false);

      const upsertCall = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(upsertCall?.update.voiceInputGloballyEnabled).toBe(false);
      expect(vi.mocked(invalidateSettingsCache)).toHaveBeenCalledOnce();
    });

    // t-963: the route accepted these two and dropped them, answering 200, so
    // turning image or PDF input off org-wide said "Saved" and changed nothing.
    it.each([
      ['imageInputGloballyEnabled', 'documentInputGloballyEnabled'],
      ['documentInputGloballyEnabled', 'imageInputGloballyEnabled'],
    ] as const)('writes %s, both ways, and leaves %s alone', async (field, other) => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow() as never
      );

      for (const value of [false, true]) {
        vi.mocked(prisma.aiOrchestrationSettings.upsert).mockClear();
        const res = await PATCH(makePatch({ [field]: value }));

        expect(res.status).toBe(200);
        const update = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0]?.update;
        expect(update?.[field]).toBe(value);
        expect(update).not.toHaveProperty(other);
      }
    });

    /**
     * Every field the PATCH schema accepts reaches the update. The schema,
     * its "at least one field" refine and the route's copy-into-update chain
     * are three hand-kept lists; t-963's two switches were in the first two
     * and missing from the third, so they validated, answered 200 and were
     * dropped. A field added to the schema fails here until the route writes
     * it, or until it is listed below with where it goes.
     */
    describe('every accepted field is written', () => {
      // A valid value for each, and the update key it lands on when that
      // isn't its own name.
      const SAMPLES: Record<string, { value: unknown; writes?: string }> = {
        defaultModels: { value: { chat: 'claude-sonnet-4-6' } },
        globalMonthlyBudgetUsd: { value: 100 },
        searchConfig: { value: null },
        defaultApprovalTimeoutMs: { value: 60_000 },
        approvalDefaultAction: { value: 'allow' },
        voiceInputGloballyEnabled: { value: false },
        imageInputGloballyEnabled: { value: false },
        documentInputGloballyEnabled: { value: false },
        activeEmbeddingModelId: { value: null, writes: 'activeEmbeddingModel' },
        inputGuardMode: { value: 'block' },
        outputGuardMode: { value: 'block' },
        citationGuardMode: { value: 'block' },
        webhookRetentionDays: { value: 30 },
        webhookDlqRetentionDays: { value: 30 },
        // Blank (for ever): the row keeps executions for ever, so a finite
        // cost-log window is refused (#456).
        costLogRetentionDays: { value: null },
        auditLogRetentionDays: { value: 30 },
        executionRetentionDays: { value: 30 },
        evaluationRetentionDays: { value: 30 },
        maxConversationsPerUser: { value: 10 },
        maxMessagesPerConversation: { value: 10 },
        stuckExecutionThresholdMins: { value: 30 },
        embedAllowedOrigins: { value: ['https://example.com'] },
        defaultMaxCostPerExecutionUsd: { value: 1 },
        defaultMaxCostPerTurnUsd: { value: 1 },
        privacyMode: { value: 'detect' },
        privacyIgnoredEntityTypes: { value: ['DATE'] },
        privacyProtectLocalProviders: { value: true },
        privacyEmbeddingsPolicy: { value: 'local_only' },
        privacyConfidentialPersonal: { value: 'local_only' },
        privacyConfidentialCommercial: { value: 'approved_only' },
        confidentialModel: {
          value: { providerSlug: 'ollama-local', model: 'llama3.1:8b' },
          writes: 'confidentialModelProvider',
        },
        // Off: turning it on needs a master key, which its own tests script.
        orgProviderKeysEnabled: { value: false },
      };
      // Written only under If-Match against the list's version (§122): its
      // own tests below send one and assert the write.
      const OWN_TESTS = new Set(['escalationConfig']);

      it('has a sample for every field the schema accepts', () => {
        const accepted = Object.keys(updateOrchestrationSettingsSchema.shape).sort();
        expect(accepted.length).toBeGreaterThan(0);
        expect([...Object.keys(SAMPLES), ...OWN_TESTS].sort()).toEqual(accepted);
      });

      it.each(Object.entries(SAMPLES))('writes %s', async (field, { value, writes }) => {
        vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
          makeSettingsRow() as never
        );

        const res = await PATCH(makePatch({ [field]: value }));

        expect(res.status).toBe(200);
        const update = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0]?.update;
        expect(update).toHaveProperty(writes ?? field);
      });
    });

    it('writes the privacy settings on a first save that creates the row, not the column default', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow() as never
      );
      const privacy = {
        privacyMode: 'off',
        privacyIgnoredEntityTypes: ['DATE'],
        privacyProtectLocalProviders: true,
        privacyEmbeddingsPolicy: 'local_only',
        // Left out, a first save would take the new-install column default
        // (warn) for a policy the admin chose (§130).
        privacyConfidentialPersonal: 'allow',
        privacyConfidentialCommercial: 'block',
      };

      const res = await PATCH(makePatch(privacy));

      expect(res.status).toBe(200);
      const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(args?.create).toMatchObject(privacy);
      expect(args?.update).toMatchObject(privacy);
    });

    describe('the model for confidential messages (§130 t-1038)', () => {
      const MODEL = { providerSlug: 'ollama-local', model: 'llama3.1:8b' };

      it('writes both halves, on a first save as well', async () => {
        vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
          makeSettingsRow() as never
        );

        const res = await PATCH(makePatch({ confidentialModel: MODEL }));

        expect(res.status).toBe(200);
        expect(confidentialModelProblem).toHaveBeenCalledWith(MODEL);
        const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
        const cols = {
          confidentialModelProvider: 'ollama-local',
          confidentialModel: 'llama3.1:8b',
        };
        expect(args?.update).toMatchObject(cols);
        expect(args?.create).toMatchObject(cols);
      });

      it('clears both halves with null, asking nothing about a model', async () => {
        vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
          makeSettingsRow() as never
        );

        const res = await PATCH(makePatch({ confidentialModel: null }));

        expect(res.status).toBe(200);
        expect(confidentialModelProblem).not.toHaveBeenCalled();
        expect(
          vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0]?.update
        ).toMatchObject({ confidentialModelProvider: null, confidentialModel: null });
      });

      it('refuses a model that could not answer a confidential turn, saying why, and saves nothing', async () => {
        vi.mocked(confidentialModelProblem).mockResolvedValueOnce('Its provider is turned off.');

        const res = await PATCH(makePatch({ confidentialModel: MODEL }));

        expect(res.status).toBe(400);
        const body = await parseJson<{ error: { code: string; message: string } }>(res);
        expect(body.error.code).toBe('VALIDATION_ERROR');
        expect(body.error.message).toBe(
          "That model can't be the model for confidential messages. Its provider is turned off."
        );
        expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
      });

      it('refuses half a binding at the schema', async () => {
        const res = await PATCH(makePatch({ confidentialModel: { providerSlug: 'ollama-local' } }));
        expect(res.status).toBe(400);
        expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
      });
    });

    it('updates voiceInputGloballyEnabled back to true', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ voiceInputGloballyEnabled: true }) as never
      );

      const res = await PATCH(makePatch({ voiceInputGloballyEnabled: true }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { voiceInputGloballyEnabled: boolean } }>(res);
      expect(body.data.voiceInputGloballyEnabled).toBe(true);

      const upsertCall = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(upsertCall?.update.voiceInputGloballyEnabled).toBe(true);
    });

    it('rejects non-boolean voiceInputGloballyEnabled (400)', async () => {
      const res = await PATCH(makePatch({ voiceInputGloballyEnabled: 'yes' }));
      expect(res.status).toBe(400);
    });

    it('updates inputGuardMode to block', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ inputGuardMode: 'block' }) as never
      );

      const res = await PATCH(makePatch({ inputGuardMode: 'block' }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { inputGuardMode: string } }>(res);
      expect(body.data.inputGuardMode).toBe('block');
    });

    it('updates inputGuardMode to warn_and_continue', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ inputGuardMode: 'warn_and_continue' }) as never
      );

      const res = await PATCH(makePatch({ inputGuardMode: 'warn_and_continue' }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { inputGuardMode: string } }>(res);
      expect(body.data.inputGuardMode).toBe('warn_and_continue');
    });

    it('updates outputGuardMode to block', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ outputGuardMode: 'block' }) as never
      );

      const res = await PATCH(makePatch({ outputGuardMode: 'block' }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { outputGuardMode: string } }>(res);
      expect(body.data.outputGuardMode).toBe('block');
    });

    it('updates webhookRetentionDays', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ webhookRetentionDays: 30 }) as never
      );

      const res = await PATCH(makePatch({ webhookRetentionDays: 30 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { webhookRetentionDays: number | null } }>(res);
      expect(body.data.webhookRetentionDays).toBe(30);
    });

    it('writes webhookDlqRetentionDays and returns it (#838)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ webhookDlqRetentionDays: 90 }) as never
      );

      const res = await PATCH(makePatch({ webhookDlqRetentionDays: 90 }));

      expect(res.status).toBe(200);
      const call = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0][0];
      expect(call.update).toEqual({ webhookDlqRetentionDays: 90 });
      const body = await parseJson<{ data: { webhookDlqRetentionDays: number | null } }>(res);
      expect(body.data.webhookDlqRetentionDays).toBe(90);
    });

    it('clears webhookDlqRetentionDays back to the webhook window with null', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ webhookDlqRetentionDays: null }) as never
      );

      const res = await PATCH(makePatch({ webhookDlqRetentionDays: null }));

      expect(res.status).toBe(200);
      const call = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0][0];
      expect(call.update).toEqual({ webhookDlqRetentionDays: null });
    });

    it('rejects webhookDlqRetentionDays above 365 (400)', async () => {
      const res = await PATCH(makePatch({ webhookDlqRetentionDays: 366 }));
      expect(res.status).toBe(400);
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('updates costLogRetentionDays', async () => {
      // A finite cost-log window needs a finite execution window under it (#839).
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ executionRetentionDays: 90 }) as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 90 }) as never
      );

      const res = await PATCH(makePatch({ costLogRetentionDays: 90 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { costLogRetentionDays: number | null } }>(res);
      expect(body.data.costLogRetentionDays).toBe(90);
    });

    it('updates auditLogRetentionDays', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ auditLogRetentionDays: 365 }) as never
      );

      const res = await PATCH(makePatch({ auditLogRetentionDays: 365 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { auditLogRetentionDays: number | null } }>(res);
      expect(body.data.auditLogRetentionDays).toBe(365);
    });

    it('rejects auditLogRetentionDays above 3650 (400)', async () => {
      const res = await PATCH(makePatch({ auditLogRetentionDays: 3651 }));
      expect(res.status).toBe(400);
    });

    it('updates maxConversationsPerUser', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ maxConversationsPerUser: 50 }) as never
      );

      const res = await PATCH(makePatch({ maxConversationsPerUser: 50 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { maxConversationsPerUser: number | null } }>(res);
      expect(body.data.maxConversationsPerUser).toBe(50);
    });

    it('updates maxMessagesPerConversation', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ maxMessagesPerConversation: 200 }) as never
      );

      const res = await PATCH(makePatch({ maxMessagesPerConversation: 200 }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { maxMessagesPerConversation: number | null } }>(res);
      expect(body.data.maxMessagesPerConversation).toBe(200);
    });

    it('clears retention days when set to null', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ webhookRetentionDays: null, costLogRetentionDays: null }) as never
      );

      const res = await PATCH(
        makePatch({ webhookRetentionDays: null, costLogRetentionDays: null })
      );

      expect(res.status).toBe(200);
      const body = await parseJson<{
        data: { webhookRetentionDays: number | null; costLogRetentionDays: number | null };
      }>(res);
      expect(body.data.webhookRetentionDays).toBeNull();
      expect(body.data.costLogRetentionDays).toBeNull();
    });

    it('clears searchConfig when set to null', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ searchConfig: null }) as never
      );

      const res = await PATCH(makePatch({ searchConfig: null }));

      expect(res.status).toBe(200);
      const body = await parseJson<{ data: { searchConfig: unknown } }>(res);
      expect(body.data.searchConfig).toBeNull();
    });

    it('accepts activeEmbeddingModelId when matrix row is embedding-capable and active', async () => {
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValueOnce({
        isActive: true,
        capabilities: ['embedding'],
        dimensions: 1536,
      } as never);
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ activeEmbeddingModelId: 'cm_embed_openai' }) as never
      );

      const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_openai' }));

      expect(res.status).toBe(200);
    });

    it('clears activeEmbeddingModelId when set to null', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ activeEmbeddingModelId: null }) as never
      );

      const res = await PATCH(makePatch({ activeEmbeddingModelId: null }));

      expect(res.status).toBe(200);
      // Null bypasses the matrix lookup — explicit clear, no validation hop.
      expect(vi.mocked(prisma.aiProviderModel.findUnique)).not.toHaveBeenCalled();
    });
  });

  describe('PATCH — the embedding model while vectors are stored (§132 t-1252)', () => {
    beforeEach(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ activeEmbeddingModelId: 'cm_embed_new' }) as never
      );
    });

    it.each(['activeEmbeddingModelId', 'defaultModels.embeddings'] as const)(
      'refuses a change of %s with 409, pointing at the switch, and saves nothing',
      async (field) => {
        vi.mocked(refusedEmbeddingModelChange).mockResolvedValueOnce(field);

        const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_new' }));
        const body = await parseJson<{
          error: { code: string; message: string; details: Record<string, unknown> };
        }>(res);

        expect(res.status).toBe(409);
        expect(body.error.code).toBe('EMBEDDING_SWITCH_REQUIRED');
        expect(body.error.message).toContain('Start a switch instead');
        expect(body.error.details).toEqual({
          field,
          switchEndpoint: '/api/v1/admin/orchestration/embeddings/switch',
        });
        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
        expect(vi.mocked(planDirectEmbeddingChange)).not.toHaveBeenCalled();
      }
    );

    it('refuses an embeddings default that would change nothing, naming the card, and saves nothing of that PATCH (t-1282)', async () => {
      vi.mocked(embeddingsDefaultHasNoEffect).mockResolvedValueOnce(true);

      const res = await PATCH(
        makePatch({
          globalMonthlyBudgetUsd: 75,
          defaultModels: { chat: 'claude-sonnet-4-6', embeddings: 'text-embedding-3-small' },
        })
      );
      const body = await parseJson<{
        error: { code: string; message: string; details: Record<string, unknown> };
      }>(res);

      expect(res.status).toBe(409);
      expect(body.error.code).toBe('EMBEDDING_MODEL_PICKED');
      expect(body.error.message).toBe(
        'An embedding model is picked, so this older default is not the setting to change. Use the Embedding model card, under Orchestration → Settings.'
      );
      expect(body.error.details).toEqual({ field: 'defaultModels.embeddings' });
      expect(vi.mocked(embeddingsDefaultHasNoEffect)).toHaveBeenCalledWith({
        activeEmbeddingModelId: undefined,
        defaultEmbeddingsModel: 'text-embedding-3-small',
      });
      expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
    });

    describe('a pick over stored message vectors (t-1256)', () => {
      const change = { modelId: 'new', dimensions: 768 };

      it('removes the old vectors in the save’s transaction, for every org, after the pick', async () => {
        vi.mocked(planDirectEmbeddingChange).mockResolvedValueOnce(change);
        let scope: unknown;
        vi.mocked(removeOtherModelsMessageVectors).mockImplementationOnce(async () => {
          scope = getTenantContext()?.source;
          return 3;
        });

        const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_new' }));

        expect(res.status).toBe(200);
        expect(vi.mocked(planDirectEmbeddingChange)).toHaveBeenCalledWith('cm_embed_new');
        expect(vi.mocked(removeOtherModelsMessageVectors)).toHaveBeenCalledWith(
          expect.anything(),
          change
        );
        expect(scope).toBe('system');
        // The pick first: its row lock is what a reply being stored waits on.
        const [savedAt] = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.invocationCallOrder;
        const [removedAt] = vi.mocked(removeOtherModelsMessageVectors).mock.invocationCallOrder;
        expect(savedAt).toBeLessThan(removedAt);
        // The bulk before the save, the replies' waits after it.
        const [aheadAt] = vi.mocked(clearMessageVectorsAhead).mock.invocationCallOrder;
        const [forgotAt] = vi.mocked(forgetMessageEmbeddingFailures).mock.invocationCallOrder;
        expect(aheadAt).toBeLessThan(savedAt);
        expect(removedAt).toBeLessThan(forgotAt);
      });

      it('removes nothing for a save that changes no model', async () => {
        const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_new' }));

        expect(res.status).toBe(200);
        expect(vi.mocked(removeOtherModelsMessageVectors)).not.toHaveBeenCalled();
        expect(vi.mocked(clearMessageVectorsAhead)).not.toHaveBeenCalled();
        expect(vi.mocked(forgetMessageEmbeddingFailures)).not.toHaveBeenCalled();
      });

      it('writes the pick when the save makes the settings row', async () => {
        await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_new' }));

        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({
              activeEmbeddingModel: { connect: { id: 'cm_embed_new' } },
            }),
          })
        );
      });

      it('answers a model that cannot be used with its refusal, and saves nothing', async () => {
        vi.mocked(planDirectEmbeddingChange).mockRejectedValueOnce(
          new EmbeddingSwitchError('EMBEDDING_WIDTH_NOT_INDEXED', 'No index serves 3072.')
        );

        const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_new' }));
        const body = await parseJson<{ error: { code: string } }>(res);

        expect(res.status).toBe(422);
        expect(body.error.code).toBe('EMBEDDING_WIDTH_NOT_INDEXED');
        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
      });
    });

    it('asks the guard with the pick and the embeddings slot the save carries', async () => {
      const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_embed_new' }));

      expect(res.status).toBe(200);
      expect(vi.mocked(refusedEmbeddingModelChange)).toHaveBeenCalledWith({
        activeEmbeddingModelId: 'cm_embed_new',
        defaultEmbeddingsModel: undefined,
      });
    });
  });

  describe('PATCH — Validation errors', () => {
    beforeEach(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    });

    it('rejects unknown model id (400)', async () => {
      const res = await PATCH(makePatch({ defaultModels: { chat: 'not-a-real-model' } }));
      expect(res.status).toBe(400);
    });

    // Retention coupling (#456). `AiWorkflowExecution.totalCostUsd` is a scalar
    // on the execution row, so pruning cost logs first leaves an execution
    // reporting real spend over an empty breakdown — indistinguishable from a
    // cost-capture bug.
    it('rejects a save where cost-log retention is shorter than execution retention (400)', async () => {
      const res = await PATCH(makePatch({ costLogRetentionDays: 30, executionRetentionDays: 90 }));

      expect(res.status).toBe(400);
    });

    it('rejects lowering cost-log retention below the PERSISTED execution window (400)', async () => {
      // The patch carries one field only — the schema can't see the other side,
      // so this is the route's merged check doing the work.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 180, executionRetentionDays: 90 }) as never
      );

      const res = await PATCH(makePatch({ costLogRetentionDays: 30 }));

      expect(res.status).toBe(400);
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('rejects raising execution retention above the PERSISTED cost-log window (400)', async () => {
      // Same incoherence approached from the other side.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 30, executionRetentionDays: 30 }) as never
      );

      const res = await PATCH(makePatch({ executionRetentionDays: 90 }));

      expect(res.status).toBe(400);
    });

    it('accepts equal retention windows (boundary)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 90, executionRetentionDays: 90 }) as never
      );

      const res = await PATCH(makePatch({ costLogRetentionDays: 90, executionRetentionDays: 90 }));

      expect(res.status).toBe(200);
    });

    it('accepts execution retention when cost-log retention is unset', async () => {
      // Null means that class is never pruned, so there is no coupling to break.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: null }) as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ executionRetentionDays: 3650 }) as never
      );

      const res = await PATCH(makePatch({ executionRetentionDays: 3650 }));

      expect(res.status).toBe(200);
    });

    // #839: null is "keep for ever", so executions kept for ever outlive any
    // finite cost-log window. The old check skipped the pair when either side
    // was null, which let exactly this through.
    it('rejects keeping executions for ever against a PERSISTED finite cost-log window (400)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 90, executionRetentionDays: 90 }) as never
      );

      const res = await PATCH(makePatch({ executionRetentionDays: null }));

      expect(res.status).toBe(400);
      const body = await parseJson<{ error: { message: string } }>(res);
      expect(body.error.message).toContain('executions you are keeping for ever');
      expect(body.error.message).toContain('set it to null to keep cost logs for ever');
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('rejects a finite cost-log window when executions are PERSISTED as kept for ever (400)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: null, executionRetentionDays: null }) as never
      );

      const res = await PATCH(makePatch({ costLogRetentionDays: 90 }));

      expect(res.status).toBe(400);
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('does not refuse an unrelated PATCH over a persisted pre-#839 incoherent pair', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 90, executionRetentionDays: null }) as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ globalMonthlyBudgetUsd: 500 }) as never
      );

      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 500 }));

      expect(res.status).toBe(200);
      expect(prisma.aiOrchestrationSettings.upsert).toHaveBeenCalledTimes(1);
    });

    it('accepts keeping both for ever', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: 90, executionRetentionDays: 90 }) as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ costLogRetentionDays: null, executionRetentionDays: null }) as never
      );

      const res = await PATCH(
        makePatch({ costLogRetentionDays: null, executionRetentionDays: null })
      );

      expect(res.status).toBe(200);
    });

    it('rejects negative budget (400)', async () => {
      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: -1 }));
      expect(res.status).toBe(400);
    });

    it('rejects positive keywordBoostWeight (400)', async () => {
      const res = await PATCH(
        makePatch({ searchConfig: { keywordBoostWeight: 0.5, vectorWeight: 1.0 } })
      );
      expect(res.status).toBe(400);
    });

    it('rejects vectorWeight above max (400)', async () => {
      const res = await PATCH(
        makePatch({ searchConfig: { keywordBoostWeight: -0.02, vectorWeight: 5.0 } })
      );
      expect(res.status).toBe(400);
    });

    it('rejects negative retention days (400)', async () => {
      const res = await PATCH(makePatch({ webhookRetentionDays: -1 }));
      expect(res.status).toBe(400);
    });

    it('rejects retention days above 365 (400)', async () => {
      const res = await PATCH(makePatch({ costLogRetentionDays: 400 }));
      expect(res.status).toBe(400);
    });

    it('rejects negative maxConversationsPerUser (400)', async () => {
      const res = await PATCH(makePatch({ maxConversationsPerUser: -5 }));
      expect(res.status).toBe(400);
    });

    it('rejects maxMessagesPerConversation above 10000 (400)', async () => {
      const res = await PATCH(makePatch({ maxMessagesPerConversation: 99999 }));
      expect(res.status).toBe(400);
    });

    it('rejects empty payload (400)', async () => {
      const res = await PATCH(makePatch({}));
      expect(res.status).toBe(400);
    });

    it('rejects http://attacker.com in embedAllowedOrigins (400)', async () => {
      const res = await PATCH(makePatch({ embedAllowedOrigins: ['http://attacker.com'] }));
      expect(res.status).toBe(400);
    });

    it('rejects malformed URL in embedAllowedOrigins (400)', async () => {
      const res = await PATCH(makePatch({ embedAllowedOrigins: ['not-a-url'] }));
      expect(res.status).toBe(400);
    });

    it('rejects more than 100 origins in embedAllowedOrigins (400)', async () => {
      const origins = Array.from({ length: 101 }, (_, i) => `https://partner${i}.com`);
      const res = await PATCH(makePatch({ embedAllowedOrigins: origins }));
      expect(res.status).toBe(400);
    });

    // Defence-in-depth: the embeddings slot bypasses the chat-registry
    // `getModel()` lookup that backs the other task slots, because the
    // embedding-model registry is DB-backed/async and Zod refinements are
    // sync. Without an explicit server check, an admin (or compromised
    // admin token) could PATCH an arbitrary string into the slot and the
    // failure would only surface at the next embed-using chat turn.
    it('rejects an unknown embedding model id (400)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      const res = await PATCH(
        makePatch({
          defaultModels: {
            routing: 'claude-haiku-4-5',
            chat: 'claude-haiku-4-5',
            reasoning: 'claude-opus-4-6',
            embeddings: 'gpt-4o-mini', // chat model, not an embedding model
          },
        })
      );

      expect(res.status).toBe(400);
      const body = await parseJson<{
        success: boolean;
        error: { code: string; message: string; details?: { task?: string; value?: string } };
      }>(res);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.details?.task).toBe('embeddings');
      expect(body.error.details?.value).toBe('gpt-4o-mini');
      // Upsert must NOT have run — guard rejects before persistence.
      expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
    });

    it('accepts a known embedding model id from the embedding-models registry', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({
          defaultModels: {
            routing: 'claude-haiku-4-5',
            chat: 'claude-haiku-4-5',
            reasoning: 'claude-opus-4-6',
            embeddings: 'voyage-3',
          },
        }) as never
      );

      const res = await PATCH(
        makePatch({
          defaultModels: {
            routing: 'claude-haiku-4-5',
            chat: 'claude-haiku-4-5',
            reasoning: 'claude-opus-4-6',
            embeddings: 'voyage-3',
          },
        })
      );

      expect(res.status).toBe(200);
      expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).toHaveBeenCalledOnce();
    });

    it('skips the embeddings guard when no defaultModels patch is sent', async () => {
      // PATCHes that don't touch defaultModels at all must not invoke
      // the embedding-models registry — saving e.g. just a budget change
      // shouldn't pay an extra DB read or fail if that lookup is broken.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ globalMonthlyBudgetUsd: 250 }) as never
      );
      const { getEmbeddingModels } = await import('@/lib/orchestration/llm/embedding-models');
      vi.mocked(getEmbeddingModels).mockClear();

      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 250 }));

      expect(res.status).toBe(200);
      expect(vi.mocked(getEmbeddingModels)).not.toHaveBeenCalled();
    });

    it('accepts a partial defaultModels map with only one slot set', async () => {
      // The form filters empty slots out of the PATCH payload before
      // sending — picking only `chat` posts `{ defaultModels: { chat: '...' } }`
      // with no other keys. The schema is `z.partialRecord` so this
      // succeeds; the route merges the patch into the existing row,
      // preserving routing/reasoning/embeddings as previously stored.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({
          defaultModels: {
            routing: 'claude-haiku-4-5',
            chat: 'claude-sonnet-4-6',
            reasoning: 'claude-opus-4-6',
            embeddings: 'claude-haiku-4-5',
          },
        }) as never
      );
      const { getEmbeddingModels } = await import('@/lib/orchestration/llm/embedding-models');
      vi.mocked(getEmbeddingModels).mockClear();

      const res = await PATCH(makePatch({ defaultModels: { chat: 'claude-sonnet-4-6' } }));

      expect(res.status).toBe(200);
      // No embeddings slot in the patch, so the registry guard is skipped.
      expect(vi.mocked(getEmbeddingModels)).not.toHaveBeenCalled();
      expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).toHaveBeenCalledOnce();
    });

    // A model pin that names its provider (§136 t-1068). The registry holds
    // one entry per id: `claude-sonnet-4-6` is Anthropic's there. A pin naming
    // `microsoft` can only be accepted on the strength of a catalogue row.
    describe('a defaultModels pin that names its provider (§136 t-1068)', () => {
      beforeEach(() => {
        vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
          makeSettingsRow() as never
        );
        vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
          makeSettingsRow() as never
        );
      });

      afterEach(() => {
        // Put back the file-level default (every audio-shaped id matches).
        vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue({
          id: 'cm_audio_001',
        } as never);
      });

      it('refuses a pair naming a provider that is not active, whatever the catalogue holds (400)', async () => {
        vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue({ id: 'cm_row' } as never);
        vi.mocked(prisma.aiProviderConfig.findFirst).mockResolvedValueOnce(null);

        const res = await PATCH(makePatch({ defaultModels: { chat: 'microsoft::gpt-4o' } }));

        expect(res.status).toBe(400);
        const body = await parseJson<{ error: { code: string; details: unknown } }>(res);
        expect(body.error.code).toBe('VALIDATION_ERROR');
        expect(body.error.details).toEqual({ task: 'chat', value: 'microsoft::gpt-4o' });
        expect(vi.mocked(prisma.aiProviderConfig.findFirst)).toHaveBeenCalledWith({
          where: { slug: 'microsoft', isActive: true },
          select: { id: true },
        });
        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
      });

      it('saves a pair whose catalogue row is active, though the registry gives the id to another provider', async () => {
        vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue({ id: 'cm_row' } as never);

        const res = await PATCH(
          makePatch({ defaultModels: { chat: 'microsoft::claude-sonnet-4-6' } })
        );

        expect(res.status).toBe(200);
        expect(vi.mocked(prisma.aiProviderModel.findFirst)).toHaveBeenCalledWith({
          where: { providerSlug: 'microsoft', modelId: 'claude-sonnet-4-6', isActive: true },
          select: { id: true },
        });
        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).toHaveBeenCalledWith(
          expect.objectContaining({
            update: expect.objectContaining({
              defaultModels: expect.objectContaining({ chat: 'microsoft::claude-sonnet-4-6' }),
            }),
          })
        );
      });

      it('refuses a pair with no active row when the registry gives the id to another provider (400)', async () => {
        vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue(null);

        const res = await PATCH(
          makePatch({ defaultModels: { reasoning: 'microsoft::claude-sonnet-4-6' } })
        );

        expect(res.status).toBe(400);
        const body = await parseJson<{
          error: { code: string; details: { task: string; value: string } };
        }>(res);
        expect(body.error.code).toBe('VALIDATION_ERROR');
        expect(body.error.details).toEqual({
          task: 'reasoning',
          value: 'microsoft::claude-sonnet-4-6',
        });
        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
      });

      it("saves a pair with no row when the registry's own entry is that provider's", async () => {
        vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue(null);

        const res = await PATCH(
          makePatch({ defaultModels: { routing: 'anthropic::claude-sonnet-4-6' } })
        );

        expect(res.status).toBe(200);
        expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).toHaveBeenCalledWith(
          expect.objectContaining({
            update: expect.objectContaining({
              defaultModels: expect.objectContaining({ routing: 'anthropic::claude-sonnet-4-6' }),
            }),
          })
        );
      });

      it('does not ask the catalogue about a bare id', async () => {
        vi.mocked(prisma.aiProviderModel.findFirst).mockClear();

        const res = await PATCH(makePatch({ defaultModels: { chat: 'claude-sonnet-4-6' } }));

        expect(res.status).toBe(200);
        expect(vi.mocked(prisma.aiProviderModel.findFirst)).not.toHaveBeenCalled();
      });
    });

    it('accepts an empty defaultModels patch (no-op merge)', async () => {
      // Edge case: form sends `{ defaultModels: {} }` if every slot was
      // emptied. Schema accepts (partialRecord), route merges nothing,
      // existing values are preserved.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow() as never
      );

      const res = await PATCH(makePatch({ defaultModels: {} }));

      expect(res.status).toBe(200);
    });

    it('accepts a valid audio model id that exists in the matrix with capability:audio', async () => {
      // The audio guard runs a matrix existence check (unlike chat/
      // reasoning which use the in-memory registry). Mock the lookup
      // to return a row, simulating an operator who's already curated
      // a Whisper entry.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({
          defaultModels: {
            routing: 'claude-haiku-4-5',
            chat: 'claude-haiku-4-5',
            reasoning: 'claude-opus-4-6',
            embeddings: 'claude-haiku-4-5',
            audio: 'whisper-1',
          },
        }) as never
      );
      vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue({
        id: 'cm_audio_001',
      } as never);

      const res = await PATCH(makePatch({ defaultModels: { audio: 'whisper-1' } }));

      expect(res.status).toBe(200);
      // Sanity: the matrix lookup ran with the right where clause —
      // capabilities must include 'audio' so a misconfigured chat
      // model can't slip through.
      expect(vi.mocked(prisma.aiProviderModel.findFirst)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            modelId: 'whisper-1',
            isActive: true,
            capabilities: { has: 'audio' },
          }),
        })
      );
    });

    it('rejects an audio model id with no matching matrix row', async () => {
      // Operator typo or bogus PATCH — the matrix has no row that
      // would satisfy getAudioProvider(), so the runtime would fail
      // mysteriously. Guard returns 400 instead.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue(null);

      const res = await PATCH(makePatch({ defaultModels: { audio: 'not-a-real-whisper' } }));
      const body = await parseJson<{
        success: boolean;
        error: { code: string; details?: { task?: string; value?: string } };
      }>(res);

      expect(res.status).toBe(400);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.details?.task).toBe('audio');
      expect(body.error.details?.value).toBe('not-a-real-whisper');
      // Upsert must NOT run — guard rejects before persistence.
      expect(vi.mocked(prisma.aiOrchestrationSettings.upsert)).not.toHaveBeenCalled();
    });

    it('rejects a chat-only model id submitted as the audio default', async () => {
      // The guard's `capabilities: { has: 'audio' }` filter is what
      // stops this — gpt-4o exists in the matrix but doesn't have
      // audio capability. findFirst returns null, route returns 400.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue(null);

      const res = await PATCH(makePatch({ defaultModels: { audio: 'gpt-4o' } }));
      const body = await parseJson<{ error: { details?: { task?: string } } }>(res);

      expect(res.status).toBe(400);
      expect(body.error.details?.task).toBe('audio');
    });

    it('scopes the audio matrix lookup by providerSlug when the value is a composite', async () => {
      // The composite `${providerSlug}::${modelId}` encoding (see
      // `lib/orchestration/llm/audio-default.ts`) is the contract
      // that lets two providers register the same modelId
      // (OpenAI `whisper-1` + Groq `whisper-1`). The PATCH validator
      // must scope `findFirst` by BOTH fields — otherwise the
      // validator would silently accept a composite whose
      // (provider, model) pair has no matching matrix row.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({
          defaultModels: {
            routing: 'claude-haiku-4-5',
            chat: 'claude-haiku-4-5',
            reasoning: 'claude-opus-4-6',
            embeddings: 'claude-haiku-4-5',
            audio: 'groq::whisper-1',
          },
        }) as never
      );
      vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue({
        id: 'cm_audio_groq',
      } as never);

      const res = await PATCH(makePatch({ defaultModels: { audio: 'groq::whisper-1' } }));

      expect(res.status).toBe(200);
      // Both modelId AND providerSlug must appear in the where
      // clause — without the providerSlug scope, the OpenAI row
      // would satisfy the query and the operator's "Whisper (groq)"
      // pick would silently route to OpenAI at runtime.
      expect(vi.mocked(prisma.aiProviderModel.findFirst)).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            providerSlug: 'groq',
            modelId: 'whisper-1',
            isActive: true,
            capabilities: { has: 'audio' },
          }),
        })
      );
    });

    it('rejects a composite whose (provider, model) pair has no matching row', async () => {
      // Operator picked the right shape but the row was deactivated
      // since they last saved (or the provider slug is wrong). The
      // (provider, model)-scoped lookup returns null and the
      // validator surfaces a 400 — the runtime resolver's pinned-
      // then-fallback design would otherwise silently route to a
      // different row.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiProviderModel.findFirst).mockResolvedValue(null);

      const res = await PATCH(makePatch({ defaultModels: { audio: 'groq::whisper-1' } }));
      const body = await parseJson<{
        error: { code: string; details?: { task?: string; value?: string } };
      }>(res);

      expect(res.status).toBe(400);
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.details?.task).toBe('audio');
      expect(body.error.details?.value).toBe('groq::whisper-1');
    });

    it('rejects activeEmbeddingModelId pointing at an inactive model (400)', async () => {
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValueOnce({
        isActive: false,
        capabilities: ['embedding'],
        dimensions: 1536,
      } as never);

      const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_inactive' }));
      const body = await parseJson<{ error: { code: string } }>(res);

      expect(res.status).toBe(400);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('rejects activeEmbeddingModelId pointing at a chat-only model (400)', async () => {
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValueOnce({
        isActive: true,
        capabilities: ['chat'],
        dimensions: null,
      } as never);

      const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_chat_only' }));

      expect(res.status).toBe(400);
    });

    it('rejects activeEmbeddingModelId on a model with no dimensions recorded (400)', async () => {
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValueOnce({
        isActive: true,
        capabilities: ['embedding'],
        dimensions: null,
      } as never);

      const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_no_dim' }));

      expect(res.status).toBe(400);
    });

    it('rejects activeEmbeddingModelId that does not resolve to any row (400)', async () => {
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValueOnce(null);

      const res = await PATCH(makePatch({ activeEmbeddingModelId: 'cm_missing' }));

      expect(res.status).toBe(400);
    });
  });

  describe('the escalation list: a versioned save (t-899)', () => {
    const LOADED = { emailAddresses: ['ops@example.com'], notifyOnPriority: 'all' };
    const NEXT = {
      emailAddresses: ['ops@example.com', 'readded@example.com'],
      notifyOnPriority: 'all',
    };

    beforeEach(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue({
        ...makeSettingsRow(),
        escalationConfig: LOADED,
      } as never);
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue({
        ...makeSettingsRow(),
        escalationConfig: NEXT,
      } as never);
    });

    it('returns the list from the same read as its version, not from the cache', async () => {
      // The cache (filled on first read) holds the list with Jane in it; the
      // row has since been scrubbed. The page must see the row's list with
      // the row's version, or its save would carry Jane back past the check.
      const withJane = {
        emailAddresses: ['ops@example.com', 'jane@example.com'],
        notifyOnPriority: 'all',
      };
      vi.mocked(prisma.aiOrchestrationSettings.findUnique)
        .mockResolvedValueOnce({ ...makeSettingsRow(), escalationConfig: withJane } as never)
        .mockResolvedValue({ ...makeSettingsRow(), escalationConfig: LOADED } as never);

      const res = await GET(makeGet());
      const body = await parseJson<{
        data: { escalationConfig: { emailAddresses: string[] }; escalationVersion: string };
      }>(res);

      expect(body.data.escalationConfig.emailAddresses).toEqual(['ops@example.com']);
      expect(body.data.escalationVersion).toBe(escalationVersion(LOADED));
    });

    it("returns the list's version from GET, read from the row", async () => {
      const res = await GET(makeGet());
      const body = await parseJson<{ data: { escalationVersion: string } }>(res);

      expect(body.data.escalationVersion).toBe(escalationVersion(LOADED));
    });

    it('saves a list typed into a freshly loaded form, erased or not, without asking who was erased', async () => {
      const res = await PATCH(makePatch({ escalationConfig: NEXT }, escalationVersion(LOADED)));
      const body = await parseJson<{ data: { escalationVersion: string } }>(res);

      expect(res.status).toBe(200);
      expect(prisma.aiOrchestrationSettings.upsert).toHaveBeenCalledOnce();
      expect(prisma.dataErasureReceipt.findMany).not.toHaveBeenCalled();
      expect(body.data.escalationVersion).toBe(escalationVersion(NEXT));
    });

    it('writes the list on a first save that creates the row, as well as on an update', async () => {
      await PATCH(makePatch({ escalationConfig: NEXT }, escalationVersion(LOADED)));

      const upsert = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0] as {
        create: { escalationConfig?: unknown };
        update: { escalationConfig?: unknown };
      };
      expect(upsert.create.escalationConfig).toEqual(NEXT);
      expect(upsert.update.escalationConfig).toEqual(NEXT);
    });

    it("answers a weak tag sent as If-Match (the GET's ETag) with 428, not as stale", async () => {
      const res = await PATCH(makePatch({ escalationConfig: NEXT }, 'W/"whole-body"'));

      expect(res.status).toBe(428);
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('refuses a save of the list with no If-Match with 428, writing nothing', async () => {
      const res = await PATCH(makePatch({ escalationConfig: NEXT }));
      const body = await parseJson<{ error: { code: string } }>(res);

      expect(res.status).toBe(428);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('refuses a save loaded before an erasure took someone off the list, with 412, writing nothing', async () => {
      const loadedWithJane = {
        emailAddresses: ['ops@example.com', 'jane@example.com'],
        notifyOnPriority: 'all',
      };

      const res = await PATCH(
        makePatch({ escalationConfig: loadedWithJane }, escalationVersion(loadedWithJane))
      );
      const body = await parseJson<{ error: { code: string } }>(res);

      expect(res.status).toBe(412);
      expect(body.error.code).toBe('STALE_RECORD');
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
      expect(vi.mocked(invalidateSettingsCache)).not.toHaveBeenCalled();
    });

    it('clears no message vector for a stale form that also picks an embedding model (t-1256)', async () => {
      vi.mocked(planDirectEmbeddingChange).mockResolvedValueOnce({
        modelId: 'new',
        dimensions: 768,
      });
      vi.mocked(prisma.aiProviderModel.findUnique).mockResolvedValueOnce({
        id: 'cm_embed_new',
        isActive: true,
        capabilities: ['embedding'],
        dimensions: 768,
      } as never);
      const loadedWithJane = {
        emailAddresses: ['ops@example.com', 'jane@example.com'],
        notifyOnPriority: 'all',
      };

      const res = await PATCH(
        makePatch(
          { escalationConfig: loadedWithJane, activeEmbeddingModelId: 'cm_embed_new' },
          escalationVersion(loadedWithJane)
        )
      );

      expect(res.status).toBe(412);
      expect(vi.mocked(clearMessageVectorsAhead)).not.toHaveBeenCalled();
    });

    it('locks the row before reading the version it checks', async () => {
      await PATCH(makePatch({ escalationConfig: NEXT }, escalationVersion(LOADED)));

      const lockedAt = vi.mocked(prisma.$queryRaw).mock.invocationCallOrder[0];
      const reads = vi.mocked(prisma.aiOrchestrationSettings.findUnique).mock.invocationCallOrder;
      expect(lockedAt).toBeDefined();
      expect(reads.at(-1)).toBeGreaterThan(lockedAt);
    });

    it('needs no If-Match, and takes no lock, for a save that does not write the list', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ globalMonthlyBudgetUsd: 5 }) as never
      );

      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 5 }));

      expect(res.status).toBe(200);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('PATCH — embedAllowedOrigins (write-side normalisation)', () => {
    beforeEach(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
    });

    it('normalises trailing slash before persistence', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ embedAllowedOrigins: ['https://partner.com'] }) as never
      );

      const res = await PATCH(makePatch({ embedAllowedOrigins: ['https://partner.com/'] }));

      expect(res.status).toBe(200);
      const upsertCall = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(upsertCall?.update.embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('strips explicit default ports before persistence', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ embedAllowedOrigins: ['https://partner.com'] }) as never
      );

      const res = await PATCH(makePatch({ embedAllowedOrigins: ['https://partner.com:443'] }));

      expect(res.status).toBe(200);
      const upsertCall = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(upsertCall?.update.embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('strips paths before persistence', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ embedAllowedOrigins: ['https://partner.com'] }) as never
      );

      const res = await PATCH(makePatch({ embedAllowedOrigins: ['https://partner.com/widget'] }));

      expect(res.status).toBe(200);
      const upsertCall = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(upsertCall?.update.embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('accepts http://localhost for development', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ embedAllowedOrigins: ['http://localhost:3000'] }) as never
      );

      const res = await PATCH(makePatch({ embedAllowedOrigins: ['http://localhost:3000'] }));

      expect(res.status).toBe(200);
    });

    it('persists empty array (clear allowlist)', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow({ embedAllowedOrigins: [] }) as never
      );

      const res = await PATCH(makePatch({ embedAllowedOrigins: [] }));

      expect(res.status).toBe(200);
      const upsertCall = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(upsertCall?.update.embedAllowedOrigins).toEqual([]);
    });
  });

  describe("organisations' own AI keys (§137 t-1044)", () => {
    beforeEach(() => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
        makeSettingsRow() as never
      );
      vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
        makeSettingsRow() as never
      );
    });

    it('refuses to turn them on while no master key is configured, writing nothing', async () => {
      vi.mocked(isSealedSecretKeyConfigured).mockReturnValue(false);

      const res = await PATCH(makePatch({ orgProviderKeysEnabled: true }));

      expect(res.status).toBe(400);
      const body = await parseJson<{ error: { code: string; details: unknown } }>(res);
      expect(body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { field: 'orgProviderKeysEnabled' },
      });
      expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
    });

    it('turns them on once a master key is configured, on a first save as well', async () => {
      vi.mocked(isSealedSecretKeyConfigured).mockReturnValue(true);

      const res = await PATCH(makePatch({ orgProviderKeysEnabled: true }));

      expect(res.status).toBe(200);
      const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(args?.update).toMatchObject({ orgProviderKeysEnabled: true });
      expect(args?.create).toMatchObject({ orgProviderKeysEnabled: true });
    });

    it('accepts a resent `true` with no master key, so other settings still save', async () => {
      vi.mocked(isSealedSecretKeyConfigured).mockReturnValue(false);
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue({
        ...makeSettingsRow(),
        orgProviderKeysEnabled: true,
      } as never);

      const res = await PATCH(
        makePatch({ orgProviderKeysEnabled: true, globalMonthlyBudgetUsd: 500 })
      );

      expect(res.status).toBe(200);
      const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(args?.update).toMatchObject({ globalMonthlyBudgetUsd: 500 });
    });

    it('still answers the settings when the orgs holding keys cannot be counted', async () => {
      vi.mocked(countOrgsWithProviderKeys).mockRejectedValueOnce(new Error('relation missing'));

      const res = await GET(makeGet());

      expect(res.status).toBe(200);
      const { data } = await parseJson<{ data: Record<string, unknown> }>(res);
      expect(data.orgsWithProviderKeys).toBeNull();
    });

    it('turns them off with no master key: switching off never needs one', async () => {
      vi.mocked(isSealedSecretKeyConfigured).mockReturnValue(false);

      const res = await PATCH(makePatch({ orgProviderKeysEnabled: false }));

      expect(res.status).toBe(200);
      const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(args?.update).toMatchObject({ orgProviderKeysEnabled: false });
    });

    it('leaves the switch alone on a save that does not name it', async () => {
      const res = await PATCH(makePatch({ globalMonthlyBudgetUsd: 10 }));

      expect(res.status).toBe(200);
      const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0]?.[0];
      expect(args?.update).not.toHaveProperty('orgProviderKeysEnabled');
    });

    it('reads the switch, how many orgs hold keys, and whether a master key is configured', async () => {
      vi.mocked(isSealedSecretKeyConfigured).mockReturnValue(true);
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue({
        ...makeSettingsRow(),
        orgProviderKeysEnabled: true,
      } as never);
      vi.mocked(countOrgsWithProviderKeys).mockResolvedValueOnce(2);

      const res = await GET(makeGet());

      expect(res.status).toBe(200);
      const { data } = await parseJson<{ data: Record<string, unknown> }>(res);
      expect(data).toMatchObject({
        orgProviderKeysEnabled: true,
        orgsWithProviderKeys: 2,
        sealedSecretKeyConfigured: true,
      });
    });
  });
});
