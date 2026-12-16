/**
 * Tests for `lib/orchestration/backup/exporter.ts`
 *
 * Verifies that exportOrchestrationConfig(SHARED_SCOPE) queries Prisma correctly,
 * assembles the backup payload structure, and excludes secrets.
 *
 * @see lib/orchestration/backup/exporter.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks (declared before imports) ────────────────────────────────────────

// The backup seal's key (§122 t-902). happy-dom hides the server env.
vi.mock('@/lib/env', async (importOriginal) => ({
  env: {
    ...(await importOriginal<typeof import('@/lib/env')>()).env,
    BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long',
  },
}));

const mockFindMany = vi.fn();
const mockFindUnique = vi.fn();
/** Records `model` and the tenant org each query ran in, in call order. */
const queryLog = vi.hoisted(() => ({
  entries: [] as { model: string; orgId: string | null | undefined }[],
}));
const mockTenantOrg = vi.hoisted(() => ({ read: (): string | null | undefined => undefined }));

function logged(model: string) {
  return (...a: unknown[]) => {
    queryLog.entries.push({ model, orgId: mockTenantOrg.read() });
    return model === 'aiOrchestrationSettings' ? mockFindUnique(...a) : mockFindMany(...a);
  };
}

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: { findMany: logged('aiAgent') },
    aiCapability: { findMany: logged('aiCapability') },
    aiWorkflow: { findMany: logged('aiWorkflow') },
    aiWebhookSubscription: { findMany: logged('aiWebhookSubscription') },
    knowledgeTag: { findMany: logged('knowledgeTag') },
    aiOrchestrationSettings: { findUnique: logged('aiOrchestrationSettings') },
  },
}));

// ─── Imports after mocks ─────────────────────────────────────────────────────

import { exportOrchestrationConfig } from '@/lib/orchestration/backup/exporter';
import { isSealedByThisInstall } from '@/lib/orchestration/backup/export-seal';
import { getTenantContext } from '@/lib/tenancy/context';
import type { BackupScope } from '@/lib/orchestration/backup/scope';
import { BUILTIN_WORKFLOW_TEMPLATES } from '@/prisma/seeds/data/templates';

// The real tenant context is used, so a query's org is observed, not assumed.
mockTenantOrg.read = () => getTenantContext()?.orgId;

const SHARED_SCOPE: BackupScope = { orgId: 'install', includeShared: true };
const OWN_SCOPE: BackupScope = { orgId: 'org_customer', includeShared: false };

// ─── Fixtures ────────────────────────────────────────────────────────────────

const agentRow = {
  name: 'Support Bot',
  slug: 'support-bot',
  description: 'Handles support queries',
  systemInstructions: 'You are helpful.',
  model: 'gpt-4o',
  provider: 'openai',
  fallbackProviders: [],
  temperature: 0.7,
  maxTokens: 2048,
  monthlyBudgetUsd: null,
  visibility: 'internal',
  isActive: true,
  metadata: null,
  knowledgeCategories: [],
  knowledgeAccessMode: 'full',
  knowledgeRetrievalMode: 'keywords',
  topicBoundaries: [],
  brandVoiceInstructions: null,
  widgetConfig: null,
  // Discriminator + inheritance + attachment + runtime-prompt fields — these
  // were silently dropped from config backups before; distinctive values here
  // assert they now round-trip rather than reverting to defaults.
  kind: 'judge',
  reasoningEffort: 'high',
  persona: 'A terse support persona',
  guardrails: 'Never disclose internal pricing',
  personaMode: 'append',
  voiceMode: 'append',
  guardrailsMode: 'append',
  enableVoiceInput: true,
  enableImageInput: true,
  enableDocumentInput: true,
  // Not the default, so an export that drops it shows (§129 t-1259).
  sendUncheckedAttachments: true,
  runtimePromptManaged: true,
  runtimePromptNote: 'Prompt assembled in app code',
  // Include shape from the new exporter query — no grants for the default fixture.
  grantedTags: [],
  grantedDocuments: [],
};

const capabilityRow = {
  name: 'Web Search',
  slug: 'web-search',
  description: 'Searches the web',
  category: 'retrieval',
  functionDefinition: { type: 'object' },
  executionType: 'builtin',
  executionHandler: 'web_search',
  executionConfig: null,
  requiresApproval: false,
  rateLimit: null,
  isActive: true,
};

const workflowRow = {
  name: 'Onboarding Flow',
  slug: 'onboarding-flow',
  description: 'New user onboarding',
  // Definition is now sourced from the published version relation, not a
  // top-level column. The exporter flattens this back to `workflowDefinition`
  // in the wire payload.
  publishedVersion: { snapshot: { steps: [] } },
  patternsUsed: [],
  isActive: true,
  isTemplate: false,
  metadata: null,
};

// Webhook row as returned by Prisma select (no secret field selected)
const webhookRow = {
  url: 'https://example.com/hook',
  events: ['workflow.completed'],
  description: null,
  isActive: true,
};

const settingsRow = {
  defaultModels: { chat: 'gpt-4o' },
  globalMonthlyBudgetUsd: null,
  searchConfig: null,
  defaultApprovalTimeoutMs: null,
  approvalDefaultAction: null,
  inputGuardMode: null,
  outputGuardMode: null,
  citationGuardMode: null,
  webhookRetentionDays: null,
  costLogRetentionDays: null,
  auditLogRetentionDays: null,
  maxConversationsPerUser: null,
  maxMessagesPerConversation: null,
  escalationConfig: null,
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('exportOrchestrationConfig', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    queryLog.entries.length = 0;
  });

  it('returns payload with schemaVersion: 3', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.schemaVersion).toBe(3);
  });

  it('returns payload with exportedAt as an ISO string', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const before = new Date().toISOString();
    const payload = await exportOrchestrationConfig(SHARED_SCOPE);
    const after = new Date().toISOString();

    expect(typeof payload.exportedAt).toBe('string');
    // exportedAt should be a valid ISO date between before and after
    expect(payload.exportedAt.localeCompare(before)).toBeGreaterThanOrEqual(0);
    expect(payload.exportedAt.localeCompare(after)).toBeLessThanOrEqual(0);
  });

  it('stamps exportedAt before any read starts, and seals it (§122 t-902)', async () => {
    // Each read finishes a minute after it starts, on the faked clock: an
    // exportedAt stamped after the reads would be at least a minute late.
    const START = new Date('2026-10-22T12:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    try {
      const later = <T>(value: T) => {
        vi.setSystemTime(new Date(Date.now() + 60_000));
        return Promise.resolve(value);
      };
      mockFindMany.mockImplementation(() => later([]));
      mockFindUnique.mockImplementation(() => later(null));

      const payload = await exportOrchestrationConfig(SHARED_SCOPE);

      expect(payload.exportedAt).toBe(START.toISOString());
      expect(
        isSealedByThisInstall(
          {
            exportedAt: START.toISOString(),
            orgId: 'install',
            contacts: { subscriptions: [], escalation: [], workflows: [] },
          },
          payload.exportSeal
        )
      ).toBe(true);
    } finally {
      vi.useRealTimers();
      mockFindMany.mockReset();
      mockFindUnique.mockReset();
    }
  });

  it('maps agents array from DB rows', async () => {
    mockFindMany
      .mockResolvedValueOnce([agentRow]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents).toHaveLength(1);
    const exported = payload.data.agents[0];
    expect(exported.name).toBe('Support Bot');
    expect(exported.slug).toBe('support-bot');
    // Fields that a config backup previously dropped — assert they survive.
    expect(exported.kind).toBe('judge');
    expect(exported.reasoningEffort).toBe('high');
    expect(exported.persona).toBe('A terse support persona');
    expect(exported.guardrails).toBe('Never disclose internal pricing');
    expect(exported.personaMode).toBe('append');
    expect(exported.voiceMode).toBe('append');
    expect(exported.guardrailsMode).toBe('append');
    expect(exported.enableVoiceInput).toBe(true);
    expect(exported.enableImageInput).toBe(true);
    expect(exported.enableDocumentInput).toBe(true);
    expect(exported.sendUncheckedAttachments).toBe(true);
    // The mock ignores `select`, so assert the column is asked for (t-1259).
    expect(mockFindMany.mock.calls[0][0]).toMatchObject({
      select: expect.objectContaining({ sendUncheckedAttachments: true }),
    });
    expect(exported.runtimePromptManaged).toBe(true);
    expect(exported.runtimePromptNote).toBe('Prompt assembled in app code');
  });

  it('queries agents with where: { isSystem: false }', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    await exportOrchestrationConfig(SHARED_SCOPE);

    // First findMany call is for agents
    const firstCall = mockFindMany.mock.calls[0][0] as { where?: { isSystem?: boolean } };
    expect(firstCall?.where?.isSystem).toBe(false);
  });

  it('returns data.settings as null when no settings record exists', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.settings).toBeNull();
  });

  it('includes settings fields when a settings record exists', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(settingsRow);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.settings).not.toBeNull();
    expect(payload.data.settings?.defaultModels).toEqual({ chat: 'gpt-4o' });
    expect(payload.data.settings?.globalMonthlyBudgetUsd).toBeNull();
  });

  it('exports model pins in defaultModels and in a step modelOverride verbatim (§136 t-1068)', async () => {
    const defaultModels = { chat: 'microsoft::gpt-4o', routing: 'gpt-4o-mini' };
    const snapshot = {
      steps: [
        {
          id: 's1',
          name: 'S1',
          type: 'llm_call',
          config: { prompt: 'hi', modelOverride: 'microsoft::gpt-4o' },
          nextSteps: [],
        },
      ],
      entryStepId: 's1',
      errorStrategy: 'fail',
    };
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([{ ...workflowRow, publishedVersion: { snapshot } }]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue({ ...settingsRow, defaultModels });

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.settings?.defaultModels).toEqual(defaultModels);
    expect(payload.data.workflows[0].workflowDefinition).toEqual(snapshot);
  });

  it('reads and exports the failed-webhook retention window (#838)', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue({ ...settingsRow, webhookDlqRetentionDays: 120 });

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    // The mock ignores `select`, so assert the column is actually asked for.
    expect(mockFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ webhookDlqRetentionDays: true }),
      })
    );
    expect(payload.data.settings?.webhookDlqRetentionDays).toBe(120);
  });

  it('reads and exports the LLM privacy settings (§127)', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue({
      ...settingsRow,
      privacyMode: 'off',
      privacyIgnoredEntityTypes: ['DATE'],
      privacyProtectLocalProviders: true,
      privacyEmbeddingsPolicy: 'local_only',
    });

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(mockFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          privacyMode: true,
          privacyIgnoredEntityTypes: true,
          privacyProtectLocalProviders: true,
          privacyEmbeddingsPolicy: true,
        }),
      })
    );
    expect(payload.data.settings).toMatchObject({
      privacyMode: 'off',
      privacyIgnoredEntityTypes: ['DATE'],
      privacyProtectLocalProviders: true,
      privacyEmbeddingsPolicy: 'local_only',
    });
  });

  it('leaves out a stored privacy mode that is not one, so a restore keeps the target mode', async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue({
      ...settingsRow,
      privacyMode: 'pseudonymize',
      privacyIgnoredEntityTypes: 'DATE',
      privacyProtectLocalProviders: false,
      privacyEmbeddingsPolicy: 'local-only',
    });

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.settings).not.toHaveProperty('privacyMode');
    expect(payload.data.settings?.privacyIgnoredEntityTypes).toEqual([]);
    // An unreadable policy exports as the stricter one, as the layer reads it.
    expect(payload.data.settings?.privacyEmbeddingsPolicy).toBe('local_only');
  });

  it('webhook entries do not have a secret field (secrets are never exported)', async () => {
    // The Prisma select excludes secret — the row never has it
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([webhookRow]); // webhooks — no secret
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.webhooks).toHaveLength(1);
    expect(payload.data.webhooks[0]).not.toHaveProperty('secret');
    expect(payload.data.webhooks[0].url).toBe('https://example.com/hook');
  });

  it("carries no org's own AI key and not the switch for them (§137 t-1044)", async () => {
    mockFindMany.mockResolvedValue([]);
    mockFindUnique.mockResolvedValue(settingsRow);

    await exportOrchestrationConfig(SHARED_SCOPE);

    // The keys' table is never read, so no key or envelope can reach a backup.
    expect(queryLog.entries.map((entry) => entry.model)).not.toContain('aiOrgProviderKey');
    // The switch is this install's custody decision: never asked for, so never
    // written out. (The mock ignores `select`, so the query is what is asserted.)
    const [settingsQuery] = mockFindUnique.mock.calls[0] as [{ select: Record<string, unknown> }];
    expect(settingsQuery.select).not.toHaveProperty('orgProviderKeysEnabled');
  });

  it('narrows an email-channel webhook to the "email" literal', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([
        { ...webhookRow, channel: 'email', emailAddress: 'ops@example.com' },
      ]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.webhooks[0].channel).toBe('email');
  });

  it('seals the org and every contact address it exports, so neither can change (§122 t-902, t-900)', async () => {
    const emailing = {
      steps: [
        {
          id: 'n',
          name: 'N',
          type: 'send_notification',
          config: { channel: 'email', to: 'Flow@Example.com', subject: 's', bodyTemplate: 'b' },
          nextSteps: [],
        },
      ],
      entryStepId: 'n',
      errorStrategy: 'fail',
    };
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([{ ...workflowRow, publishedVersion: { snapshot: emailing } }])
      .mockResolvedValueOnce([
        { ...webhookRow, channel: 'email', emailAddress: 'Ops@Example.com' },
      ]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue({
      ...settingsRow,
      escalationConfig: { emailAddresses: ['oncall@example.com'], notifyOnPriority: 'high' },
    });

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    const facts = {
      exportedAt: payload.exportedAt,
      orgId: 'install',
      contacts: {
        subscriptions: ['ops@example.com'],
        escalation: ['oncall@example.com'],
        workflows: ['flow@example.com'],
      },
    };
    expect(isSealedByThisInstall(facts, payload.exportSeal)).toBe(true);
    expect(isSealedByThisInstall({ ...facts, orgId: 'org_customer' }, payload.exportSeal)).toBe(
      false
    );
    expect(
      isSealedByThisInstall(
        { ...facts, contacts: { ...facts.contacts, escalation: [] } },
        payload.exportSeal
      )
    ).toBe(false);
    expect(
      isSealedByThisInstall(
        { ...facts, contacts: { ...facts.contacts, workflows: [] } },
        payload.exportSeal
      )
    ).toBe(false);
  });

  it('returns all four data collections in the correct positions', async () => {
    mockFindMany
      .mockResolvedValueOnce([agentRow])
      .mockResolvedValueOnce([capabilityRow])
      .mockResolvedValueOnce([workflowRow])
      .mockResolvedValueOnce([webhookRow]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(settingsRow);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents).toHaveLength(1);
    expect(payload.data.capabilities).toHaveLength(1);
    expect(payload.data.workflows).toHaveLength(1);
    expect(payload.data.webhooks).toHaveLength(1);
    expect(payload.data.settings).not.toBeNull();
  });

  describe('the renamed-copy marker', () => {
    /** Export the given workflow rows and return the metadata of each exported workflow. */
    async function exportedMetadata(...metadata: unknown[]) {
      const rows = metadata.map((m, i) => ({ ...workflowRow, slug: `wf-${i}`, metadata: m }));
      mockFindMany
        .mockResolvedValueOnce([]) // agents
        .mockResolvedValueOnce([]) // capabilities
        .mockResolvedValueOnce(rows) // workflows
        .mockResolvedValueOnce([]); // webhooks
      mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
      mockFindUnique.mockResolvedValue(null);
      const payload = await exportOrchestrationConfig(SHARED_SCOPE);
      return payload.data.workflows.map((w) => w.metadata);
    }

    it('strips importedFromSlug and keeps the rest of the metadata', async () => {
      const [meta] = await exportedMetadata({
        owner: 'ops',
        nested: { a: 1 },
        importedFromSlug: 'other-org-slug',
      });

      expect(meta).toEqual({ owner: 'ops', nested: { a: 1 } });
      expect(meta).not.toHaveProperty('importedFromSlug');
    });

    it('leaves metadata without the marker untouched', async () => {
      const original = { owner: 'ops' };

      const [meta] = await exportedMetadata(original);

      expect(meta).toEqual({ owner: 'ops' });
    });

    it('exports metadata holding only the marker as an empty object', async () => {
      const [meta] = await exportedMetadata({ importedFromSlug: 'x' });

      expect(meta).toEqual({});
    });

    it.each([
      ['null', null],
      ['an array', ['importedFromSlug', 'x']],
      ['a string', 'importedFromSlug'],
      ['a number', 7],
    ])('passes %s through unchanged', async (_label, value) => {
      const [meta] = await exportedMetadata(value);

      expect(meta).toEqual(value);
    });
  });

  it('skips workflows that have no published version (no exportable snapshot)', async () => {
    // Edge case: a workflow row with publishedVersion=null can't be exported
    // because the snapshot lives there in the new model. The exporter's
    // flatMap drops such rows rather than emitting an entry with no
    // workflowDefinition.
    const unpublishedRow = { ...workflowRow, slug: 'never-published', publishedVersion: null };
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([workflowRow, unpublishedRow]) // workflows: one with, one without
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.workflows).toHaveLength(1);
    expect(payload.data.workflows[0].slug).toBe('onboarding-flow');
  });

  it('exports knowledgeTags when present in the DB', async () => {
    const tagRow = { slug: 'support', name: 'Support', description: 'support topics' };
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([tagRow]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.knowledgeTags).toHaveLength(1);
    expect(payload.data.knowledgeTags[0].slug).toBe('support');
    expect(payload.data.knowledgeTags[0].name).toBe('Support');
  });

  it('emits knowledgeAccessMode as "restricted" when the DB row has that value', async () => {
    // This exercises the ternary on line ~142: knowledgeAccessMode === 'restricted'
    const restrictedAgentRow = {
      ...agentRow,
      knowledgeAccessMode: 'restricted',
    };
    mockFindMany
      .mockResolvedValueOnce([restrictedAgentRow]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents[0].knowledgeAccessMode).toBe('restricted');
  });

  it.each([
    ['its mode', 'redact', 'redact'],
    ['none for no mode', null, null],
    // Left out, as a settings mode that is not one is: a restore then keeps
    // the target agent's own mode rather than read none and loosen it.
    ['absent for a stored value that is not a mode', 'off', undefined],
  ])("exports an agent's LLM privacy mode as %s", async (_label, stored, exported) => {
    mockFindMany
      .mockResolvedValueOnce([{ ...agentRow, privacyMode: stored }]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents[0].privacyMode).toBe(exported);
    expect('privacyMode' in payload.data.agents[0]).toBe(exported !== undefined);
  });

  it.each([
    ['its policy', 'local_only', 'local_only'],
    ['none for inheriting', null, null],
    ['absent for a stored value that is not a policy', 'ask_first', undefined],
  ])(
    "exports an agent's confidential-content policies as %s (§130 t-1037)",
    async (_label, stored, exported) => {
      mockFindMany
        .mockResolvedValueOnce([
          {
            ...agentRow,
            privacyConfidentialPersonal: stored,
            privacyConfidentialCommercial: stored,
          },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
      mockFindUnique.mockResolvedValue(null);

      const payload = await exportOrchestrationConfig(SHARED_SCOPE);
      const agent = payload.data.agents[0] as Record<string, unknown>;

      for (const field of ['privacyConfidentialPersonal', 'privacyConfidentialCommercial']) {
        expect(agent[field]).toBe(exported);
        expect(field in agent).toBe(exported !== undefined);
      }
    }
  );

  it("exports the install's confidential-content policies, an unreadable one as block (§130 t-1037)", async () => {
    mockFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue({
      ...settingsRow,
      privacyMode: 'detect',
      privacyIgnoredEntityTypes: [],
      privacyProtectLocalProviders: false,
      privacyEmbeddingsPolicy: 'allow',
      privacyConfidentialPersonal: 'warn',
      privacyConfidentialCommercial: 'garbled',
    });

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(mockFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          privacyConfidentialPersonal: true,
          privacyConfidentialCommercial: true,
        }),
      })
    );
    expect(payload.data.settings).toMatchObject({
      privacyConfidentialPersonal: 'warn',
      privacyConfidentialCommercial: 'block',
    });
  });

  it.each([
    [
      'both halves as one binding',
      { confidentialModelProvider: 'ollama-local', confidentialModel: 'llama3.1:8b' },
      { providerSlug: 'ollama-local', model: 'llama3.1:8b' },
    ],
    ['none as null', { confidentialModelProvider: null, confidentialModel: null }, null],
    [
      'half a binding as null',
      { confidentialModelProvider: 'ollama-local', confidentialModel: null },
      null,
    ],
  ])(
    'exports the model for confidential messages: %s (§130 t-1038)',
    async (_l, cols, exported) => {
      mockFindMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
      mockFindUnique.mockResolvedValue({ ...settingsRow, ...cols });

      const payload = await exportOrchestrationConfig(SHARED_SCOPE);

      expect(mockFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            confidentialModelProvider: true,
            confidentialModel: true,
          }),
        })
      );
      expect(payload.data.settings?.confidentialModel).toEqual(exported);
      // The two columns are not on the wire.
      expect(payload.data.settings).not.toHaveProperty('confidentialModelProvider');
    }
  );

  it('emits knowledgeAccessMode as "full" for any non-restricted value', async () => {
    // Any value that is not 'restricted' coerces to 'full' (the else branch)
    const fullAgentRow = {
      ...agentRow,
      knowledgeAccessMode: 'full',
    };
    mockFindMany
      .mockResolvedValueOnce([fullAgentRow]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents[0].knowledgeAccessMode).toBe('full');
  });

  it('narrows the discriminator/inheritance/reasoning enums on the fallback side', async () => {
    // The default fixture exercises judge/append/high/keywords; this row covers
    // the other branch of each narrowing: chat, override, an unrecognised
    // reasoningEffort coerced to null, and an unrecognised retrieval mode coerced
    // to 'model'.
    const fallbackAgentRow = {
      ...agentRow,
      kind: 'chat',
      personaMode: 'override',
      voiceMode: 'override',
      guardrailsMode: 'override',
      reasoningEffort: 'not-a-real-effort',
      knowledgeRetrievalMode: 'not-a-real-mode',
    };
    mockFindMany
      .mockResolvedValueOnce([fallbackAgentRow]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    const exported = payload.data.agents[0];
    expect(exported.kind).toBe('chat');
    expect(exported.personaMode).toBe('override');
    expect(exported.voiceMode).toBe('override');
    expect(exported.guardrailsMode).toBe('override');
    expect(exported.reasoningEffort).toBeNull();
    expect(exported.knowledgeRetrievalMode).toBe('model');
  });

  it('flattens grantedTags into grantedTagSlugs array', async () => {
    const agentWithGrants = {
      ...agentRow,
      grantedTags: [{ tag: { slug: 'billing' } }, { tag: { slug: 'support' } }],
      grantedDocuments: [],
    };
    mockFindMany
      .mockResolvedValueOnce([agentWithGrants]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents[0].grantedTagSlugs).toEqual(['billing', 'support']);
  });

  it('flattens grantedDocuments into grantedDocumentSlugs array (v3 — by slug)', async () => {
    const agentWithDocs = {
      ...agentRow,
      grantedTags: [],
      grantedDocuments: [
        { document: { slug: 'doc-one-abc123ab' } },
        { document: { slug: 'doc-two-def456cd' } },
      ],
    };
    mockFindMany
      .mockResolvedValueOnce([agentWithDocs]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents[0].grantedDocumentSlugs).toEqual([
      'doc-one-abc123ab',
      'doc-two-def456cd',
    ]);
    // v3 no longer emits the legacy fileHash-keyed field.
    expect(payload.data.agents[0].grantedDocumentHashes).toBeUndefined();
  });

  it('always emits empty knowledgeCategories array (legacy field kept on wire)', async () => {
    // knowledgeCategories was dropped from the DB in Phase 6 but the backup
    // schema keeps the field on the wire. The exporter always emits [] for it.
    mockFindMany
      .mockResolvedValueOnce([agentRow]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.agents[0].knowledgeCategories).toEqual([]);
  });

  it('queries capabilities with where: { isSystem: false }', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    await exportOrchestrationConfig(SHARED_SCOPE);

    // Second findMany call is for capabilities
    const capCall = mockFindMany.mock.calls[1][0] as { where?: { isSystem?: boolean } };
    expect(capCall?.where?.isSystem).toBe(false);
  });
  it('leaves out system workflows and template rows holding a built-in slug, and nothing else (§116 t-727, t-729)', async () => {
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]); // webhooks
    mockFindMany.mockResolvedValueOnce([]); // knowledgeTags
    mockFindUnique.mockResolvedValue(null);

    await exportOrchestrationConfig(SHARED_SCOPE);

    // Third findMany call is for workflows. Two kinds are left out: a system
    // workflow, by its flag or its reserved slug (the seed's, as system agents
    // and capabilities are; the importer refuses the slug, so a bundle must
    // not carry it — t-729),
    // and a TEMPLATE row with a built-in slug, a seed-era copy of a template
    // served from code. The same slug on an ordinary workflow (a retired row
    // an install switched back on) is live config and must be backed up.
    const wfCall = mockFindMany.mock.calls[2][0] as {
      where?: {
        isSystem?: boolean;
        slug?: { notIn?: string[] };
        NOT?: { isTemplate?: boolean; slug?: { in?: string[] } };
      };
    };
    expect(wfCall?.where).toEqual({
      isSystem: false,
      slug: { notIn: ['tpl-provider-model-audit'] },
      NOT: { isTemplate: true, slug: { in: expect.any(Array) } },
    });
    expect([...(wfCall?.where?.NOT?.slug?.in ?? [])].sort()).toEqual(
      BUILTIN_WORKFLOW_TEMPLATES.map((t) => t.slug).sort()
    );
  });
});

describe('exportOrchestrationConfig — scope (§109 t-738)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    queryLog.entries.length = 0;
    mockFindMany.mockResolvedValue([]);
    mockFindUnique.mockResolvedValue(null);
  });

  it('runs every query inside the target org, not outside any tenant context', async () => {
    await exportOrchestrationConfig({ orgId: 'org_customer', includeShared: true });

    // All six queries ran, each seeing the target org as its tenant context.
    expect(queryLog.entries.map((e) => e.model).sort()).toEqual([
      'aiAgent',
      'aiCapability',
      'aiOrchestrationSettings',
      'aiWebhookSubscription',
      'aiWorkflow',
      'knowledgeTag',
    ]);
    expect(queryLog.entries.every((e) => e.orgId === 'org_customer')).toBe(true);
    // The scope does not leak out once the export has returned.
    expect(getTenantContext()).toBeNull();
  });

  it('reads no shared-part table when includeShared is false, and emits them empty', async () => {
    mockFindMany.mockResolvedValue([]);

    const payload = await exportOrchestrationConfig(OWN_SCOPE);

    expect(queryLog.entries.map((e) => e.model).sort()).toEqual([
      'aiAgent',
      'aiWebhookSubscription',
      'aiWorkflow',
    ]);
    expect(queryLog.entries.every((e) => e.orgId === 'org_customer')).toBe(true);
    expect(payload.data.capabilities).toEqual([]);
    expect(payload.data.knowledgeTags).toEqual([]);
    expect(payload.data.settings).toBeNull();
  });

  it('keeps the org-owned part when includeShared is false', async () => {
    mockFindMany
      .mockResolvedValueOnce([agentRow]) // agents
      .mockResolvedValueOnce([workflowRow]) // workflows
      .mockResolvedValueOnce([webhookRow]); // webhooks

    const payload = await exportOrchestrationConfig(OWN_SCOPE);

    expect(payload.data.agents.map((a) => a.slug)).toEqual(['support-bot']);
    expect(payload.data.workflows.map((w) => w.slug)).toEqual(['onboarding-flow']);
    expect(payload.data.webhooks.map((w) => w.url)).toEqual(['https://example.com/hook']);
  });

  it('emits capabilities, tags and settings when includeShared is true', async () => {
    mockFindMany.mockImplementation(async () => []);
    mockFindMany
      .mockResolvedValueOnce([]) // agents
      .mockResolvedValueOnce([capabilityRow]) // capabilities
      .mockResolvedValueOnce([]) // workflows
      .mockResolvedValueOnce([]) // webhooks
      .mockResolvedValueOnce([{ slug: 'support', name: 'Support', description: null }]);
    mockFindUnique.mockResolvedValue(settingsRow);

    const payload = await exportOrchestrationConfig(SHARED_SCOPE);

    expect(payload.data.capabilities.map((c) => c.slug)).toEqual(['web-search']);
    expect(payload.data.knowledgeTags).toEqual([
      { slug: 'support', name: 'Support', description: null },
    ]);
    expect(payload.data.settings).toMatchObject({ defaultModels: { chat: 'gpt-4o' } });
    expect(mockFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slug: 'global' } })
    );
  });
});
