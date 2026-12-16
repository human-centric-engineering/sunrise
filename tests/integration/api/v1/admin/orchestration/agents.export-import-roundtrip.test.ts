// @vitest-environment happy-dom

/**
 * Integration Test: Agent Export → Import Round-Trip
 *
 * Verifies that an exported agent can be re-imported with all its data
 * intact: name, slug, systemInstructions, model, and capabilities.
 *
 * @see app/api/v1/admin/orchestration/agents/export/route.ts
 * @see app/api/v1/admin/orchestration/agents/import/route.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as ExportPOST } from '@/app/api/v1/admin/orchestration/agents/export/route';
import { POST as ImportPOST } from '@/app/api/v1/admin/orchestration/agents/import/route';
import { mockAdminUser } from '@/tests/helpers/auth';

// ─── Mock dependencies ───────────────────────────────────────────────────────

vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(() => Promise.resolve(new Headers())),
}));

/**
 * Shared mock Prisma client. The $transaction mock executes the callback
 * with a transactional client that records create/update calls so we can
 * verify the import wrote the correct data.
 */
// The version helpers read the agent back and write `AiAgentVersion` rows;
// their behaviour is proved in agent-versioning's own tests. Here they are
// stubbed so the test can assert WHEN the import calls them.
vi.mock('@/lib/orchestration/agents/agent-versioning', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/orchestration/agents/agent-versioning')>();
  return {
    ...actual,
    ensureBaselineVersion: vi.fn(async () => undefined),
    recordAgentVersion: vi.fn(async () => 2),
  };
});

vi.mock('@/lib/db/client', () => {
  const txMock = {
    aiAgent: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    aiAgentCapability: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
    aiAgentKnowledgeTag: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
    aiAgentKnowledgeDocument: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
  };

  return {
    prisma: {
      aiAgent: { findMany: vi.fn() },
      aiCapability: { findMany: vi.fn() },
      aiAgentProfile: { findMany: vi.fn() },
      knowledgeTag: { findMany: vi.fn() },
      aiKnowledgeDocument: { findMany: vi.fn() },
      $transaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<void>) => fn(txMock)),
      _txMock: txMock,
    },
  };
});

vi.mock('@/lib/orchestration/capabilities', () => ({
  capabilityDispatcher: { clearCache: vi.fn() },
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
  computeChanges: vi.fn(),
}));

// ─── Imports after mocks ─────────────────────────────────────────────────────

import { auth } from '@/lib/auth/config';
import { prisma } from '@/lib/db/client';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const AGENT_ID = 'cmjbv4i3x00003wsloputgwul';
const CAPABILITY_SLUG = 'search_knowledge_base';
const CAPABILITY_ID = 'cap-search-1';
const PROFILE_SLUG = 'support-persona';
const PROFILE_ID = 'profile-1';
const TAG_SLUG = 'hr-policies';
const TAG_ID = 'tag-1';
const DOC_SLUG = 'employee-handbook-a3f9c1b2';
const DOC_ID = 'doc-1';

function makeDbAgent() {
  return {
    id: AGENT_ID,
    name: 'Research Assistant',
    slug: 'research-assistant',
    description: 'Helps with research tasks',
    systemInstructions: 'You are a research assistant. Always cite sources.',
    systemInstructionsHistory: [],
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
    providerConfig: { timeout: 5000 },
    temperature: 0.7,
    maxTokens: 4096,
    monthlyBudgetUsd: 50,
    maxCostPerTurnUsd: 0.25,
    metadata: null,
    isActive: true,
    fallbackProviders: ['openai'],
    rateLimitRpm: 30,
    inputGuardMode: 'block',
    outputGuardMode: 'warn_and_continue',
    citationGuardMode: 'log_only',
    privacyMode: 'pseudonymise',
    maxHistoryTokens: 8000,
    maxHistoryMessages: 40,
    retentionDays: 60,
    visibility: 'invite_only',
    topicBoundaries: ['politics'],
    brandVoiceInstructions: 'Be formal and concise.',
    // Fields previously dropped by the bundle (#332).
    kind: 'judge',
    knowledgeAccessMode: 'restricted',
    knowledgeRetrievalMode: 'keywords',
    knowledgeTriggerKeywords: ['refund', 'policy'],
    persona: 'A meticulous research librarian.',
    guardrails: 'Never speculate beyond cited sources.',
    personaMode: 'append',
    voiceMode: 'append',
    guardrailsMode: 'append',
    enableVoiceInput: true,
    enableImageInput: true,
    enableDocumentInput: true,
    // Not the default, so a surface that drops it shows (§129 t-1259).
    sendUncheckedAttachments: true,
    runtimePromptManaged: true,
    runtimePromptNote: 'Prompt assembled by the questionnaire capability.',
    widgetConfig: null,
    createdBy: 'admin-1',
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    profile: { slug: PROFILE_SLUG },
    grantedTags: [{ tag: { slug: TAG_SLUG } }],
    grantedDocuments: [{ document: { slug: DOC_SLUG } }],
    capabilities: [
      {
        id: 'link-1',
        agentId: AGENT_ID,
        capabilityId: CAPABILITY_ID,
        isEnabled: true,
        customConfig: null,
        customRateLimit: 10,
        capability: { slug: CAPABILITY_SLUG },
      },
    ],
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeExportRequest(agentIds: string[]): NextRequest {
  return {
    method: 'POST',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: () => Promise.resolve({ agentIds }),
    url: 'http://localhost:3000/api/v1/admin/orchestration/agents/export',
  } as unknown as NextRequest;
}

function makeImportRequest(body: Record<string, unknown>): NextRequest {
  return {
    method: 'POST',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: () => Promise.resolve(body),
    url: 'http://localhost:3000/api/v1/admin/orchestration/agents/import',
  } as unknown as NextRequest;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Agent Export → Import Round-Trip', () => {
  const txMock = (
    prisma as unknown as { _txMock: Record<string, Record<string, ReturnType<typeof vi.fn>>> }
  )._txMock;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth.api.getSession).mockResolvedValue(mockAdminUser());
    // tx.aiAgent.findFirst returns null so import creates a new agent
    txMock.aiAgent.findFirst.mockResolvedValue(null);
    txMock.aiAgent.create.mockResolvedValue({ id: 'new-agent-id', slug: 'research-assistant' });
    txMock.aiAgentCapability.createMany.mockResolvedValue({ count: 1 });
    txMock.aiAgentKnowledgeTag.createMany.mockResolvedValue({ count: 1 });
    txMock.aiAgentKnowledgeDocument.createMany.mockResolvedValue({ count: 1 });
    // By default the referenced profile + tag + document exist in the target env.
    vi.mocked(prisma.aiAgentProfile.findMany).mockResolvedValue([
      { id: PROFILE_ID, slug: PROFILE_SLUG },
    ] as never);
    vi.mocked(prisma.knowledgeTag.findMany).mockResolvedValue([
      { id: TAG_ID, slug: TAG_SLUG },
    ] as never);
    vi.mocked(prisma.aiKnowledgeDocument.findMany).mockResolvedValue([
      { id: DOC_ID, slug: DOC_SLUG },
    ] as never);
  });

  it('a selection that includes a built-in agent exports a bundle the import accepts (#721)', async () => {
    // A platform agent as the reconcile creates it: no provider or model, which
    // the bundle schema rejects. Before #721 its presence failed the whole import.
    const systemAgent = {
      ...makeDbAgent(),
      id: 'cmjbv4i3x00003wsloputgwu9',
      slug: 'pattern-advisor',
      isSystem: true,
      provider: '',
      model: '',
    };
    vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeDbAgent(), systemAgent] as never);
    vi.mocked(prisma.aiCapability.findMany).mockResolvedValue([
      { id: CAPABILITY_ID, slug: CAPABILITY_SLUG },
    ] as never);

    const exportResponse = await ExportPOST(makeExportRequest([AGENT_ID, systemAgent.id]));
    expect(exportResponse.status).toBe(200);
    const { data: bundle } = JSON.parse(await exportResponse.text()) as {
      data: { agents: Array<{ slug: string }> };
    };

    const importResponse = await ImportPOST(makeImportRequest({ bundle }));
    expect(importResponse.status).toBe(200);
    const importData = JSON.parse(await importResponse.text()) as {
      data: { imported: number; skipped: number };
    };
    expect(importData.data.imported).toBe(1);
    expect(importData.data.skipped).toBe(0);
    expect(txMock.aiAgent.create).toHaveBeenCalledOnce();
    const created = (txMock.aiAgent.create.mock.calls[0][0] as { data: Record<string, unknown> })
      .data;
    expect(created.slug).toBe('research-assistant');
  });

  it('re-imported agent matches the original (name, slug, instructions, model, capabilities)', async () => {
    // Step 1: Export an agent with a capability
    vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeDbAgent()] as never);

    const exportResponse = await ExportPOST(makeExportRequest([AGENT_ID]));
    expect(exportResponse.status).toBe(200);

    const exportData = JSON.parse(await exportResponse.text()) as {
      success: boolean;
      data: {
        version: string;
        exportedAt: string;
        agents: Array<{
          name: string;
          slug: string;
          systemInstructions: string;
          model: string;
          capabilities: Array<{ slug: string; isEnabled: boolean }>;
        }>;
      };
    };
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(exportData.success).toBe(true);
    const bundle = exportData.data;

    // Step 2: Import the bundle into a fresh environment
    // Resolve the capability slug to an id
    vi.mocked(prisma.aiCapability.findMany).mockResolvedValue([
      { id: CAPABILITY_ID, slug: CAPABILITY_SLUG },
    ] as never);

    const importResponse = await ImportPOST(makeImportRequest({ bundle }));
    expect(importResponse.status).toBe(200);

    const importData = JSON.parse(await importResponse.text()) as {
      success: boolean;
      data: { imported: number; warnings: string[] };
    };
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(importData.success).toBe(true);
    expect(importData.data.imported).toBe(1);
    expect(importData.data.warnings).toHaveLength(0);

    // Step 3: Verify the agent was created with matching data
    expect(txMock.aiAgent.create).toHaveBeenCalledOnce();
    const createCall = txMock.aiAgent.create.mock.calls[0][0] as { data: Record<string, unknown> };
    const created = createCall.data;

    expect(created.name).toBe('Research Assistant');
    expect(created.slug).toBe('research-assistant');
    expect(created.systemInstructions).toBe('You are a research assistant. Always cite sources.');
    expect(created.model).toBe('claude-sonnet-4-6');
    expect(created.provider).toBe('anthropic');
    expect(created.temperature).toBe(0.7);
    expect(created.maxTokens).toBe(4096);
    expect(created.monthlyBudgetUsd).toBe(50);
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(created.isActive).toBe(true);

    // Step 3b: Verify expanded fields round-tripped correctly
    expect(created.fallbackProviders).toEqual(['openai']);
    expect(created.rateLimitRpm).toBe(30);
    expect(created.inputGuardMode).toBe('block');
    expect(created.outputGuardMode).toBe('warn_and_continue');
    expect(created.privacyMode).toBe('pseudonymise');
    expect(created.maxHistoryTokens).toBe(8000);
    expect(created.retentionDays).toBe(60);
    expect(created.visibility).toBe('invite_only');
    expect(created.topicBoundaries).toEqual(['politics']);
    expect(created.brandVoiceInstructions).toBe('Be formal and concise.');

    // Step 3c: Verify the fields the bundle previously DROPPED now round-trip (#332).
    expect(created.maxCostPerTurnUsd).toBe(0.25); // was in schema+export but never written on import
    expect(created.maxHistoryMessages).toBe(40);
    expect(created.kind).toBe('judge');
    expect(created.knowledgeAccessMode).toBe('restricted');
    expect(created.knowledgeRetrievalMode).toBe('keywords');
    expect(created.knowledgeTriggerKeywords).toEqual(['refund', 'policy']);
    expect(created.persona).toBe('A meticulous research librarian.');
    expect(created.guardrails).toBe('Never speculate beyond cited sources.');
    expect(created.personaMode).toBe('append');
    expect(created.voiceMode).toBe('append');
    expect(created.guardrailsMode).toBe('append');
    expect(created.enableVoiceInput).toBe(true);
    expect(created.enableImageInput).toBe(true);
    expect(created.enableDocumentInput).toBe(true);
    expect(created.sendUncheckedAttachments).toBe(true);
    expect(created.runtimePromptManaged).toBe(true);
    expect(created.runtimePromptNote).toBe('Prompt assembled by the questionnaire capability.');

    // Step 3d: Profile linked by slug → resolved to the target env's profile id.
    expect(created.profileId).toBe(PROFILE_ID);

    // Step 4: Verify capabilities were re-attached
    expect(txMock.aiAgentCapability.createMany).toHaveBeenCalledOnce();
    const pivotCall = txMock.aiAgentCapability.createMany.mock.calls[0][0] as {
      data: Array<{ capabilityId: string; isEnabled: boolean; customRateLimit: number | null }>;
    };
    expect(pivotCall.data).toHaveLength(1);
    expect(pivotCall.data[0].capabilityId).toBe(CAPABILITY_ID);
    // test-review:accept tobe_true — structural boolean assertion on API response field
    expect(pivotCall.data[0].isEnabled).toBe(true);
    expect(pivotCall.data[0].customRateLimit).toBe(10);

    // Step 5: Knowledge-tag grant re-linked by slug → target env's tag id.
    expect(txMock.aiAgentKnowledgeTag.createMany).toHaveBeenCalledOnce();
    const tagCall = txMock.aiAgentKnowledgeTag.createMany.mock.calls[0][0] as {
      data: Array<{ agentId: string; tagId: string }>;
      skipDuplicates?: boolean;
    };
    expect(tagCall.data).toEqual([{ agentId: 'new-agent-id', tagId: TAG_ID }]);
    // skipDuplicates guards against a hand-edited bundle repeating a tag slug
    // (which would otherwise P2002 on the (agentId, tagId) PK) — matches the
    // clone/PATCH convention.
    expect(tagCall.skipDuplicates).toBe(true);

    // Step 6: Knowledge-DOCUMENT grant carried by slug (#338) → re-linked to the
    // target env's document id. The bundle must carry the slug, and the import
    // must reconnect it via the join table.
    expect(bundle.agents[0]).toMatchObject({ knowledgeDocumentSlugs: [DOC_SLUG] });
    expect(txMock.aiAgentKnowledgeDocument.createMany).toHaveBeenCalledOnce();
    const docCall = txMock.aiAgentKnowledgeDocument.createMany.mock.calls[0][0] as {
      data: Array<{ agentId: string; documentId: string }>;
      skipDuplicates?: boolean;
    };
    expect(docCall.data).toEqual([{ agentId: 'new-agent-id', documentId: DOC_ID }]);
    expect(docCall.skipDuplicates).toBe(true);
  });

  it('fails the import when a granted knowledge-document slug does not exist in the target environment', async () => {
    vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeDbAgent()] as never);
    const exportResponse = await ExportPOST(makeExportRequest([AGENT_ID]));
    const bundle = (JSON.parse(await exportResponse.text()) as { data: unknown }).data;

    vi.mocked(prisma.aiCapability.findMany).mockResolvedValue([
      { id: CAPABILITY_ID, slug: CAPABILITY_SLUG },
    ] as never);
    // Target env has the profile + tag but NOT the document.
    vi.mocked(prisma.aiKnowledgeDocument.findMany).mockResolvedValue([] as never);

    const res = await ImportPOST(makeImportRequest({ bundle }));
    expect(res.status).toBe(400);
    const body = JSON.parse(await res.text()) as { error: { message: string } };
    expect(body.error.message).toContain(DOC_SLUG);
    // Whole import rolled back — no agent created (fail-clear, not warn-skip).
    expect(txMock.aiAgent.create).not.toHaveBeenCalled();
  });

  it('fails the import when a referenced profile slug does not exist in the target environment', async () => {
    vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeDbAgent()] as never);
    const exportResponse = await ExportPOST(makeExportRequest([AGENT_ID]));
    const bundle = (JSON.parse(await exportResponse.text()) as { data: unknown }).data;

    vi.mocked(prisma.aiCapability.findMany).mockResolvedValue([
      { id: CAPABILITY_ID, slug: CAPABILITY_SLUG },
    ] as never);
    // Target env has the tag but NOT the profile.
    vi.mocked(prisma.aiAgentProfile.findMany).mockResolvedValue([] as never);

    const res = await ImportPOST(makeImportRequest({ bundle }));
    expect(res.status).toBe(400);
    const body = JSON.parse(await res.text()) as { error: { message: string } };
    expect(body.error.message).toContain(PROFILE_SLUG);
    // Nothing was written — the transaction rolled back.
    expect(txMock.aiAgent.create).not.toHaveBeenCalled();
  });

  it('fails the import when a granted knowledge-tag slug does not exist in the target environment', async () => {
    vi.mocked(prisma.aiAgent.findMany).mockResolvedValue([makeDbAgent()] as never);
    const exportResponse = await ExportPOST(makeExportRequest([AGENT_ID]));
    const bundle = (JSON.parse(await exportResponse.text()) as { data: unknown }).data;

    vi.mocked(prisma.aiCapability.findMany).mockResolvedValue([
      { id: CAPABILITY_ID, slug: CAPABILITY_SLUG },
    ] as never);
    // Target env has the profile but NOT the tag.
    vi.mocked(prisma.knowledgeTag.findMany).mockResolvedValue([] as never);

    const res = await ImportPOST(makeImportRequest({ bundle }));
    expect(res.status).toBe(400);
    const body = JSON.parse(await res.text()) as { error: { message: string } };
    expect(body.error.message).toContain(TAG_SLUG);
    expect(txMock.aiAgent.create).not.toHaveBeenCalled();
  });
});
