// @vitest-environment happy-dom

/**
 * Tests: Admin Orchestration — Restore Agent Version
 *
 * POST /api/v1/admin/orchestration/agents/:id/versions/:versionId/restore
 *
 * Restores an agent to a previous version snapshot. Applies snapshot fields
 * to the agent and creates a new version entry recording the restore action.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';

// ─── Module mocks ───────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: {
      findUnique: vi.fn(),
    },
    aiAgentVersion: {
      findFirst: vi.fn(),
    },
    // Used to drop grants that reference tags/documents deleted since the
    // snapshot was taken (so a stale id can't FK-fail the restore).
    knowledgeTag: {
      findMany: vi.fn(),
    },
    aiKnowledgeDocument: {
      findMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock('@/lib/orchestration/knowledge/resolveAgentDocumentAccess', () => ({
  invalidateAgentAccess: vi.fn(),
}));

vi.mock('@/lib/security/ip', () => ({
  getClientIP: vi.fn(() => '127.0.0.1'),
}));

// The real approval check, observable: a test can make it refuse a provider.
vi.mock('@/lib/orchestration/agents/provider-approval', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/orchestration/agents/provider-approval')>();
  return { ...actual, assertAgentProvidersApproved: vi.fn(actual.assertAgentProvidersApproved) };
});

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(),
}));

// ─── Imports ────────────────────────────────────────────────────────────

import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';
import { invalidateAgentAccess } from '@/lib/orchestration/knowledge/resolveAgentDocumentAccess';
import { mockAdminUser, mockUnauthenticatedUser } from '@/tests/helpers/auth';
import { POST } from '@/app/api/v1/admin/orchestration/agents/[id]/versions/[versionId]/restore/route';
import { updateAgentObjectSchema } from '@/lib/validations/orchestration';
import { assertAgentProvidersApproved } from '@/lib/orchestration/agents/provider-approval';

// ─── Fixtures ───────────────────────────────────────────────────────────

const AGENT_ID = 'cmjbv4i3x00003wsloputgwu2';
const VERSION_ID = 'cmjbv4i3x00004wsloputgwu3';

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    id: AGENT_ID,
    systemInstructions: 'current instructions',
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
    fallbackProviders: [],
    temperature: 0.7,
    maxTokens: 4096,
    topicBoundaries: [],
    brandVoiceInstructions: null,
    metadata: null,
    knowledgeCategories: [],
    rateLimitRpm: null,
    visibility: 'internal',
    ...overrides,
  };
}

function makeVersion(overrides: Record<string, unknown> = {}) {
  return {
    orgId: null,
    id: VERSION_ID,
    agentId: AGENT_ID,
    version: 2,
    snapshot: {
      systemInstructions: 'old instructions',
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      fallbackProviders: [],
      temperature: 0.7,
      maxTokens: 4096,
      topicBoundaries: [],
      brandVoiceInstructions: null,
      metadata: null,
      knowledgeCategories: [],
      rateLimitRpm: null,
      visibility: 'internal',
    },
    changeSummary: 'systemInstructions changed',
    createdBy: 'admin-1',
    createdAt: new Date('2025-01-01'),
    ...overrides,
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────

function makeRequest(agentId: string, versionId: string): NextRequest {
  return new NextRequest(
    `http://localhost:3000/api/v1/admin/orchestration/agents/${agentId}/versions/${versionId}/restore`,
    { method: 'POST' }
  );
}

function makeParams(id: string, versionId: string) {
  return { params: Promise.resolve({ id, versionId }) };
}

async function parseJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

// ─── Tests ──────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /agents/:id/versions/:versionId/restore', () => {
  // ── Authentication ─────────────────────────────────────────────────

  it('returns 401 when unauthenticated', async () => {
    // Arrange
    vi.mocked(auth.api.getSession).mockResolvedValue(mockUnauthenticatedUser());

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert
    expect(response.status).toBe(401);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  // ── Rate limiting ──────────────────────────────────────────────────

  // ── Validation ─────────────────────────────────────────────────────

  it('returns 400 for invalid agent CUID', async () => {
    // Arrange: non-CUID agent id
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    // Act
    const response = await POST(
      makeRequest('bad-agent-id', VERSION_ID),
      makeParams('bad-agent-id', VERSION_ID)
    );

    // Assert
    expect(response.status).toBe(400);
    const body = await parseJson<{ success: boolean; error: { code: string } }>(response);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for invalid version CUID', async () => {
    // Arrange: non-CUID version id
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, 'not-a-cuid'),
      makeParams(AGENT_ID, 'not-a-cuid')
    );

    // Assert
    expect(response.status).toBe(400);
    const body = await parseJson<{ success: boolean; error: { code: string } }>(response);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  // ── System agent protection ────────────────────────────────────────

  it('restores only the org-tunable fields of a system agent (§116 t-725)', async () => {
    // A system agent is a platform agent: the platform owns every field the
    // registry marks 'code' (the PATCH route refuses a change to them, and the
    // next reconcile writes them back), so a restore must bring back only what
    // the org tunes. A green-bar version would let the snapshot's temperature
    // or instructions through; this proves they are held back while the
    // org's model, provider and budget ARE restored.
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(
      makeAgent({
        isSystem: true,
        slug: 'sys-current',
        systemInstructions: 'current instructions',
        isActive: true,
      }) as never
    );
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
      makeVersion({
        snapshot: {
          slug: 'sys-old',
          systemInstructions: 'old instructions',
          isActive: false,
          temperature: 0.2,
          persona: 'an old persona',
          model: 'claude-opus-4-8',
          provider: 'anthropic',
          monthlyBudgetUsd: 12,
          grantedTagIds: ['cmjbv4i3x00003wsloputgta1'],
          grantedDocumentIds: [],
        },
      })
    );
    const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent({ isSystem: true }));
    const tagDeleteMany = vi.fn();
    const docDeleteMany = vi.fn();
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: txAgentUpdate },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 2 }),
          create: vi.fn().mockResolvedValue({}),
        },
        aiAgentKnowledgeTag: { deleteMany: tagDeleteMany, createMany: vi.fn() },
        aiAgentKnowledgeDocument: { deleteMany: docDeleteMany, createMany: vi.fn() },
      };
      return callback(tx as never);
    });

    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    expect(response.status).toBe(200);
    expect(prisma.$transaction).toHaveBeenCalled();
    const data = (txAgentUpdate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    // Platform-owned fields are NOT reverted by the restore…
    for (const field of [
      'slug',
      'systemInstructions',
      'systemInstructionsHistory',
      'isActive',
      'temperature',
      'persona',
    ]) {
      expect(data).not.toHaveProperty(field);
    }
    // …nor are the grants…
    expect(tagDeleteMany).not.toHaveBeenCalled();
    expect(docDeleteMany).not.toHaveBeenCalled();
    // …but the org's own settings ARE restored.
    expect(data.model).toBe('claude-opus-4-8');
    expect(data.provider).toBe('anthropic');
    expect(data.monthlyBudgetUsd).toBe(12);
  });

  // ── Not found ──────────────────────────────────────────────────────

  it('returns 404 when agent does not exist', async () => {
    // Arrange
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(null);

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert
    expect(response.status).toBe(404);
    const body = await parseJson<{ success: boolean; error: { code: string } }>(response);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
    // Transaction must not be called when agent is missing
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns 404 when version does not exist for the given agent', async () => {
    // Arrange: agent exists but version does not (or belongs to different agent)
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(null);

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert
    expect(response.status).toBe(404);
    const body = await parseJson<{ success: boolean; error: { code: string } }>(response);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  // ── Snapshot validation ────────────────────────────────────────────

  it('returns 400 when version snapshot contains invalid data', async () => {
    // Arrange: snapshot has a field that fails the versionSnapshotSchema
    // (e.g. visibility is not one of the allowed enum values)
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
      makeVersion({
        snapshot: { visibility: 'not_a_valid_enum_value' },
      })
    );

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert
    expect(response.status).toBe(400);
    const body = await parseJson<{ success: boolean; error: { code: string } }>(response);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  // ── Happy path ─────────────────────────────────────────────────────

  it('restores agent and returns correct response envelope', async () => {
    // Arrange
    const updatedAgent = makeAgent({ systemInstructions: 'old instructions' });
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(makeVersion());
    // The transaction callback is invoked with a tx client; mock it to
    // return the {updated, nextVersion} shape that the handler destructures.
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: {
          update: vi.fn().mockResolvedValue(updatedAgent),
        },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 2 }),
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return callback(tx as never);
    });

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert — route wraps result in { success, data: { agent, restoredFromVersion, newVersion } }
    expect(response.status).toBe(200);
    const body = await parseJson<{
      success: boolean;
      data: { agent: Record<string, unknown>; restoredFromVersion: number; newVersion: number };
    }>(response);
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(body.success).toBe(true);
    expect(body.data.agent).toMatchObject({ id: AGENT_ID });
    // version was 2, nextVersion = 2 + 1 = 3
    expect(body.data.restoredFromVersion).toBe(2);
    expect(body.data.newVersion).toBe(3);
  });

  it.each([
    [
      'restores a version saved before the send-unchecked switch existed with it off (t-1259)',
      {},
      false,
    ],
    ['restores the switch as the version saved it', { sendUncheckedAttachments: true }, true],
  ])('%s', async (_label, extra, expected) => {
    const version = makeVersion();
    version.snapshot = { ...version.snapshot, ...extra };
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(
      makeAgent({ sendUncheckedAttachments: !expected }) as never
    );
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(version);
    const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent());
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) =>
      callback({
        aiAgent: { update: txAgentUpdate },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 2 }),
          create: vi.fn().mockResolvedValue({}),
        },
      } as never)
    );

    await POST(makeRequest(AGENT_ID, VERSION_ID), makeParams(AGENT_ID, VERSION_ID));

    expect(txAgentUpdate.mock.calls[0][0]).toMatchObject({
      data: { sendUncheckedAttachments: expected },
    });
  });

  it('invokes transaction with update + create calls against the right agent', async () => {
    // Arrange: verify the transaction performs the correct DB operations
    const version = makeVersion();
    const updatedAgent = makeAgent();
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(version);

    const txAgentUpdate = vi.fn().mockResolvedValue(updatedAgent);
    const txVersionFindFirst = vi.fn().mockResolvedValue({ version: 5 });
    const txVersionCreate = vi.fn().mockResolvedValue({});
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: txAgentUpdate },
        aiAgentVersion: { findFirst: txVersionFindFirst, create: txVersionCreate },
      };
      return callback(tx as never);
    });

    // Act
    await POST(makeRequest(AGENT_ID, VERSION_ID), makeParams(AGENT_ID, VERSION_ID));

    // Assert — the transaction executed the right DB calls
    expect(txAgentUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: AGENT_ID } })
    );
    expect(txVersionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          agentId: AGENT_ID,
          changeSummary: `Restored from version ${version.version}`,
        }),
      })
    );
    expect(txVersionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { agentId: AGENT_ID }, orderBy: { version: 'desc' } })
    );
  });

  describe('a version saved on inherit (t-820)', () => {
    async function restoreSnapshot(snapshot: Record<string, unknown>) {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
      vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
        makeVersion({ snapshot: { ...makeVersion().snapshot, ...snapshot } })
      );
      const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent());
      vi.mocked(prisma.$transaction).mockImplementation(async (callback) =>
        callback({
          aiAgent: { update: txAgentUpdate },
          aiAgentVersion: {
            findFirst: vi.fn().mockResolvedValue({ version: 2 }),
            create: vi.fn().mockResolvedValue({}),
          },
        } as never)
      );
      const response = await POST(
        makeRequest(AGENT_ID, VERSION_ID),
        makeParams(AGENT_ID, VERSION_ID)
      );
      return { response, txAgentUpdate };
    }

    it('restores an empty provider and model, putting the agent back on inherit', async () => {
      const { response, txAgentUpdate } = await restoreSnapshot({ provider: '', model: '' });

      expect(response.status).toBe(200);
      expect(txAgentUpdate.mock.calls[0][0].data).toMatchObject({ provider: '', model: '' });
    });

    it('restores a named provider and model as before', async () => {
      const { response, txAgentUpdate } = await restoreSnapshot({
        provider: 'openai',
        model: 'gpt-5',
      });

      expect(response.status).toBe(200);
      expect(txAgentUpdate.mock.calls[0][0].data).toMatchObject({
        provider: 'openai',
        model: 'gpt-5',
      });
    });

    it('restores a version holding a privacy mode this release does not know, keeping it (§127 t-1010)', async () => {
      // Refusing it would make every other field in the version unrecoverable;
      // restored, the agent stays where it was: every call refused until a
      // mode is chosen.
      const { response, txAgentUpdate } = await restoreSnapshot({
        privacyMode: 'strict_block',
        description: 'Restored description',
      });

      expect(response.status).toBe(200);
      expect(txAgentUpdate.mock.calls[0][0].data).toMatchObject({
        privacyMode: 'strict_block',
        description: 'Restored description',
      });
    });

    it('restores a known privacy mode as before', async () => {
      const { response, txAgentUpdate } = await restoreSnapshot({ privacyMode: 'redact' });

      expect(response.status).toBe(200);
      expect(txAgentUpdate.mock.calls[0][0].data).toMatchObject({ privacyMode: 'redact' });
    });

    it('restores the confidential-content policies, a value this release does not know included (§130 t-1037)', async () => {
      const { response, txAgentUpdate } = await restoreSnapshot({
        privacyConfidentialPersonal: 'local_only',
        privacyConfidentialCommercial: 'ask_first',
      });

      expect(response.status).toBe(200);
      expect(txAgentUpdate.mock.calls[0][0].data).toMatchObject({
        privacyConfidentialPersonal: 'local_only',
        privacyConfidentialCommercial: 'ask_first',
      });
    });

    it('still refuses a snapshot whose provider is not a string', async () => {
      const { response, txAgentUpdate } = await restoreSnapshot({ provider: 42 });

      expect(response.status).toBe(400);
      expect(txAgentUpdate).not.toHaveBeenCalled();
    });

    it('leaves the PATCH body refusing an empty provider or model', () => {
      expect(updateAgentObjectSchema.safeParse({ provider: '' }).success).toBe(false);
      expect(updateAgentObjectSchema.safeParse({ model: '' }).success).toBe(false);
    });
  });

  describe('a platform agent that picks its own provider and model (t-798, t-821)', () => {
    // The clean-up agent picks its own binding; an org's own agent does not.
    const cleanup = (bindingOwner: string | null) => ({
      isSystem: true,
      slug: 'cleanup-agent',
      bindingOwner,
    });
    const restoreWith = async (
      snapshot: Record<string, unknown>,
      agent: Record<string, unknown>
    ) => {
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent(agent) as never);
      vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
        makeVersion({ snapshot: { ...makeVersion().snapshot, ...snapshot } })
      );
      const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent());
      vi.mocked(prisma.$transaction).mockImplementation(async (callback) =>
        callback({
          aiAgent: { update: txAgentUpdate },
          aiAgentVersion: {
            findFirst: vi.fn().mockResolvedValue({ version: 2 }),
            create: vi.fn().mockResolvedValue({}),
          },
        } as never)
      );
      const response = await POST(
        makeRequest(AGENT_ID, VERSION_ID),
        makeParams(AGENT_ID, VERSION_ID)
      );
      return {
        status: response.status,
        data: txAgentUpdate.mock.calls[0]?.[0].data as Record<string, unknown> | undefined,
      };
    };

    it('leaves provider and model, and the owner, as they are while the platform owns them', async () => {
      // An older pick, as almost every version of this agent holds.
      const { status, data } = await restoreWith(
        { provider: 'openai', model: 'gpt-5', monthlyBudgetUsd: 40 },
        cleanup('platform')
      );

      expect(status).toBe(200);
      expect(data).toMatchObject({ monthlyBudgetUsd: 40 });
      expect(data).not.toHaveProperty('provider');
      expect(data).not.toHaveProperty('model');
      expect(data).not.toHaveProperty('bindingOwner');
    });

    it('leaves the provider configuration too, and drops a restored fallback that is now the primary', async () => {
      // v3 was on anthropic with openai as its fallback; the platform has since
      // moved the agent to openai.
      const { data } = await restoreWith(
        {
          provider: 'anthropic',
          model: 'claude',
          providerConfig: { anthropicOnly: true },
          fallbackProviders: ['openai', 'mistral'],
        },
        { ...cleanup('platform'), provider: 'openai', model: 'gpt-4.1' }
      );

      expect(data).not.toHaveProperty('providerConfig');
      expect(data).toMatchObject({ fallbackProviders: ['mistral'] });
    });

    it('restores the org’s settings even when that older pick’s provider has since been revoked', async () => {
      // The provider it leaves alone is not one the restore brings back, so it
      // is not one it asks approval for.
      vi.mocked(assertAgentProvidersApproved).mockImplementationOnce(async (next) => {
        if (next.provider === 'revoked') throw new Error('not approved: revoked');
      });

      const { status, data } = await restoreWith(
        { provider: 'revoked', model: 'old-model', monthlyBudgetUsd: 40 },
        cleanup('platform')
      );

      expect(status).toBe(200);
      expect(data).toMatchObject({ monthlyBudgetUsd: 40 });
      expect(vi.mocked(assertAgentProvidersApproved).mock.calls[0][0]).toMatchObject({
        provider: undefined,
      });
    });

    it('brings provider and model back once the org owns them, keeping the owner the org’s', async () => {
      const { data } = await restoreWith(
        {
          provider: 'openai',
          model: 'gpt-5',
          providerConfig: { openaiOnly: true },
          fallbackProviders: ['anthropic'],
        },
        cleanup('org')
      );

      expect(data).toMatchObject({
        provider: 'openai',
        model: 'gpt-5',
        bindingOwner: 'org',
        providerConfig: { openaiOnly: true },
        fallbackProviders: ['anthropic'],
      });
    });

    it('treats one nobody has classified yet as before: another pair makes it the org’s', async () => {
      const { data } = await restoreWith({ provider: 'openai', model: 'gpt-5' }, cleanup(null));

      expect(data).toMatchObject({ provider: 'openai', model: 'gpt-5', bindingOwner: 'org' });
    });

    it('refuses with 409, writing nothing, when the binding changed after it was read', async () => {
      // A reconcile or a hand-back moved the agent between the read and the
      // write: the conditional update matches no row.
      vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
      vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(
        makeAgent({ ...cleanup('org'), provider: 'anthropic', model: 'claude' }) as never
      );
      vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(makeVersion());
      const txAgentUpdate = vi.fn().mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        })
      );
      const versionCreate = vi.fn();
      vi.mocked(prisma.$transaction).mockImplementation(async (callback) =>
        callback({
          aiAgent: { update: txAgentUpdate },
          aiAgentVersion: { findFirst: vi.fn(), create: versionCreate },
        } as never)
      );

      const response = await POST(
        makeRequest(AGENT_ID, VERSION_ID),
        makeParams(AGENT_ID, VERSION_ID)
      );

      expect(response.status).toBe(409);
      // Conditional on the owner and binding the restore was decided from.
      expect(txAgentUpdate.mock.calls[0][0].where).toEqual({
        id: AGENT_ID,
        bindingOwner: 'org',
        provider: 'anthropic',
        model: 'claude',
      });
      expect(versionCreate).not.toHaveBeenCalled(); // test-review:accept no_arg_called — a refused restore records no version
    });

    it('gives any other agent no owner, whatever the restore brings back', async () => {
      const { data } = await restoreWith(
        { provider: 'openai', model: 'gpt-5' },
        { isSystem: false, slug: 'mine', bindingOwner: null }
      );

      expect(data).toMatchObject({ provider: 'openai', model: 'gpt-5' });
      expect(data).not.toHaveProperty('bindingOwner');
    });
  });

  it('coerces null JSON columns to Prisma.JsonNull and restores knowledgeAccessMode', async () => {
    // metadata/providerConfig are nullable Json columns — Prisma rejects a
    // literal null on write, so restore must coerce to Prisma.JsonNull (as the
    // create/clone/import paths do). knowledgeAccessMode is now restored too:
    // #330 reapplies it alongside the knowledge grants + a cache invalidation
    // (it was deferred in #333 only because grants weren't yet reapplied).
    const snapshot = {
      systemInstructions: 'x',
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      metadata: null,
      providerConfig: null,
      knowledgeAccessMode: 'restricted',
      knowledgeRetrievalMode: 'every_turn',
    };
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(makeVersion({ snapshot }));
    const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent());
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: txAgentUpdate },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 1 }),
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return callback(tx as never);
    });

    await POST(makeRequest(AGENT_ID, VERSION_ID), makeParams(AGENT_ID, VERSION_ID));

    const data = (txAgentUpdate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data.metadata).toBe(Prisma.JsonNull);
    expect(data.providerConfig).toBe(Prisma.JsonNull);
    expect(data.knowledgeAccessMode).toBe('restricted');
    expect(data.knowledgeRetrievalMode).toBe('every_turn');
  });

  it('restores knowledge grants from the snapshot, dropping ids deleted since, and invalidates the cache', async () => {
    // The snapshot grants two tags and one document; one tag was deleted since,
    // so it must be filtered out (a stale id would FK-fail the restore). The
    // surviving grants are written and the access-resolver cache is evicted.
    // Grant ids must be valid CUIDs — the snapshot is validated against the same
    // per-field schema a PATCH uses.
    const TAG_KEEP = 'cmjbv4i3x00003wsloputgta1';
    const TAG_GONE = 'cmjbv4i3x00003wsloputgta2';
    const DOC_KEEP = 'cmjbv4i3x00003wsloputgdo1';
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(
      makeAgent({
        grantedTags: [{ tagId: 'cmjbv4i3x00003wsloputgta9' }],
        grantedDocuments: [],
      }) as never
    );
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
      makeVersion({
        snapshot: {
          model: 'claude-sonnet-4-6',
          provider: 'anthropic',
          grantedTagIds: [TAG_KEEP, TAG_GONE],
          grantedDocumentIds: [DOC_KEEP],
        },
      })
    );
    // TAG_GONE no longer exists; DOC_KEEP does.
    vi.mocked(prisma.knowledgeTag.findMany).mockResolvedValue([{ id: TAG_KEEP }] as never);
    vi.mocked(prisma.aiKnowledgeDocument.findMany).mockResolvedValue([{ id: DOC_KEEP }] as never);

    const txTagDelete = vi.fn();
    const txTagCreate = vi.fn();
    const txDocDelete = vi.fn();
    const txDocCreate = vi.fn();
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: vi.fn().mockResolvedValue(makeAgent()) },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 2 }),
          create: vi.fn().mockResolvedValue({}),
        },
        aiAgentKnowledgeTag: { deleteMany: txTagDelete, createMany: txTagCreate },
        aiAgentKnowledgeDocument: { deleteMany: txDocDelete, createMany: txDocCreate },
      };
      return callback(tx as never);
    });

    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    expect(response.status).toBe(200);
    // TAG_GONE filtered out; only TAG_KEEP written.
    expect(txTagDelete).toHaveBeenCalledWith({ where: { agentId: AGENT_ID } });
    expect(txTagCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: [{ agentId: AGENT_ID, tagId: TAG_KEEP }] })
    );
    expect(txDocCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: [{ agentId: AGENT_ID, documentId: DOC_KEEP }] })
    );
    // Cache eviction so the next chat turn sees the restored access.
    expect(vi.mocked(invalidateAgentAccess)).toHaveBeenCalledWith(AGENT_ID);
  });

  it('uses nextVersion = 1 when no prior versions exist in the transaction', async () => {
    // Arrange: lastVersion query returns null — (null?.version ?? 0) + 1 = 1
    const updatedAgent = makeAgent();
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(makeVersion());
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: vi.fn().mockResolvedValue(updatedAgent) },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue(null), // no prior versions
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return callback(tx as never);
    });

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert
    expect(response.status).toBe(200);
    const body = await parseJson<{ data: { newVersion: number } }>(response);
    expect(body.data.newVersion).toBe(1);
  });

  it('returns 500 when the Prisma transaction throws', async () => {
    // Arrange: transaction fails mid-execution (DB error, constraint, etc.)
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(makeVersion());
    vi.mocked(prisma.$transaction).mockRejectedValue(new Error('Transaction failed'));

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert — unhandled DB errors surface as 500
    expect(response.status).toBe(500);
    const body = await parseJson<{ success: boolean }>(response);
    expect(body.success).toBe(false);
  });

  it('applies only snapshot fields that are present — skips undefined fields', async () => {
    // Arrange: sparse snapshot — only systemInstructions is set; all other fields are
    // undefined (absent from snapshot). The handler must not set those fields on updateData.
    const sparseSnapshot = { systemInstructions: 'sparse instructions' };
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
      makeVersion({ snapshot: sparseSnapshot })
    );

    const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent());
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: txAgentUpdate },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 1 }),
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return callback(tx as never);
    });

    // Act
    await POST(makeRequest(AGENT_ID, VERSION_ID), makeParams(AGENT_ID, VERSION_ID));

    // Assert — updateData only contains systemInstructions, not model/provider/etc.
    expect(txAgentUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ systemInstructions: 'sparse instructions' }),
      })
    );
    const callArgs = txAgentUpdate.mock.calls[0] as [{ data: Record<string, unknown> }];
    expect(callArgs[0].data).not.toHaveProperty('model');
    expect(callArgs[0].data).not.toHaveProperty('provider');
    expect(callArgs[0].data).not.toHaveProperty('temperature');
  });

  it('restores expanded snapshot fields (guard modes, budget, history tokens)', async () => {
    const fullSnapshot = {
      systemInstructions: 'old',
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      inputGuardMode: 'block',
      outputGuardMode: 'warn_and_continue',
      maxHistoryTokens: 8000,
      retentionDays: 30,
      providerConfig: { timeout: 5000 },
      monthlyBudgetUsd: 100,
    };
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
      makeVersion({ snapshot: fullSnapshot })
    );

    const txAgentUpdate = vi.fn().mockResolvedValue(makeAgent());
    vi.mocked(prisma.$transaction).mockImplementation(async (callback) => {
      const tx = {
        aiAgent: { update: txAgentUpdate },
        aiAgentVersion: {
          findFirst: vi.fn().mockResolvedValue({ version: 1 }),
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return callback(tx as never);
    });

    await POST(makeRequest(AGENT_ID, VERSION_ID), makeParams(AGENT_ID, VERSION_ID));

    const callArgs = txAgentUpdate.mock.calls[0] as [{ data: Record<string, unknown> }];
    expect(callArgs[0].data).toHaveProperty('inputGuardMode', 'block');
    expect(callArgs[0].data).toHaveProperty('outputGuardMode', 'warn_and_continue');
    expect(callArgs[0].data).toHaveProperty('maxHistoryTokens', 8000);
    expect(callArgs[0].data).toHaveProperty('retentionDays', 30);
    expect(callArgs[0].data).toHaveProperty('monthlyBudgetUsd', 100);
  });

  it('rejects a snapshot with null in a non-nullable column (temperature/maxTokens)', async () => {
    // The snapshot is validated against the same per-field rules a PATCH uses
    // (updateAgentObjectSchema). temperature/maxTokens are non-nullable there, so
    // a null — which can only come from a corrupt/synthetic snapshot, never the
    // snapshot writer — is a clean 400 rather than a silent partial restore.
    const snapshotWithNulls = {
      systemInstructions: 'test',
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      temperature: null,
      maxTokens: null,
    };
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    vi.mocked(prisma.aiAgent.findUnique).mockResolvedValue(makeAgent() as never);
    vi.mocked(prisma.aiAgentVersion.findFirst).mockResolvedValue(
      makeVersion({ snapshot: snapshotWithNulls })
    );

    // Act
    const response = await POST(
      makeRequest(AGENT_ID, VERSION_ID),
      makeParams(AGENT_ID, VERSION_ID)
    );

    // Assert — rejected before any write
    expect(response.status).toBe(400);
    const body = await parseJson<{ success: boolean; error: { code: string } }>(response);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
