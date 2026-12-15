/**
 * Unit Tests: which embedding model an org searches with (§132 t-1253)
 *
 * Prisma, the embedder, the switch's embed call and the cost log are mocked.
 * Pins: the message store and a quiet install always answer "in use"; an org
 * is "switched" only when a switch is `switching` AND that org's progress row
 * reads `switched` (the row is looked up for THIS switch and THIS org, the
 * install org's for a call with none); a moved org's query goes through the
 * switch model and its cost is logged with the caller's attribution; and a
 * reply of anything but one vector is refused.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  aiEmbeddingSwitch: { findFirst: vi.fn() },
  aiEmbeddingSwitchOrg: { findFirst: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

vi.mock('@/lib/orchestration/knowledge/embedder', () => ({ embedText: vi.fn() }));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/embed', () => ({
  callSwitchModel: vi.fn(),
}));
vi.mock('@/lib/orchestration/llm/cost-tracker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orchestration/llm/cost-tracker')>()),
  logCost: vi.fn(),
}));
vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  orgIdForCall: vi.fn(),
}));

import {
  embeddingModelForOrg,
  embedQueryForOrg,
} from '@/lib/orchestration/knowledge/embedding-switch/model-for-org';
import { embedText } from '@/lib/orchestration/knowledge/embedder';
import { callSwitchModel } from '@/lib/orchestration/knowledge/embedding-switch/embed';
import { logCost } from '@/lib/orchestration/llm/cost-tracker';
import { orgIdForCall } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { CostOperation } from '@/types/orchestration';

const SWITCH_ROW = {
  id: 'sw-1',
  toModelId: 'text-embedding-3-large',
  toProvider: 'openai',
  toDimensions: 3072,
  toProviderModelId: 'pm-large',
};

const SWITCH_MODEL = {
  modelId: 'text-embedding-3-large',
  provider: 'openai',
  dimensions: 3072,
  providerModelId: 'pm-large',
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(orgIdForCall).mockReturnValue('org-ctx');
});

describe('embeddingModelForOrg', () => {
  it('answers "in use" for the message store without reading anything', async () => {
    const answer = await embeddingModelForOrg('message');

    expect(answer).toEqual({ kind: 'in-use' });
    expect(mockPrisma.aiEmbeddingSwitch.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.aiEmbeddingSwitchOrg.findFirst).not.toHaveBeenCalled();
  });

  it('answers "in use" with one read when no switch is switching', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(null);

    const answer = await embeddingModelForOrg('knowledge');

    expect(answer).toEqual({ kind: 'in-use' });
    expect(mockPrisma.aiEmbeddingSwitch.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { state: 'switching' } })
    );
    expect(mockPrisma.aiEmbeddingSwitchOrg.findFirst).not.toHaveBeenCalled();
  });

  it('answers "in use" for an org whose progress row is not switched', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(SWITCH_ROW);
    mockPrisma.aiEmbeddingSwitchOrg.findFirst.mockResolvedValue(null);

    const answer = await embeddingModelForOrg('knowledge', 'org-a');

    expect(answer).toEqual({ kind: 'in-use' });
  });

  it('answers with the switch’s new model for an org already moved, looked up for that switch and that org', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(SWITCH_ROW);
    mockPrisma.aiEmbeddingSwitchOrg.findFirst.mockResolvedValue({ id: 'row-1' });

    const answer = await embeddingModelForOrg('knowledge', 'org-a');

    expect(answer).toEqual({ kind: 'switched', switchId: 'sw-1', model: SWITCH_MODEL });
    expect(mockPrisma.aiEmbeddingSwitchOrg.findFirst).toHaveBeenCalledWith({
      where: { switchId: 'sw-1', orgId: 'org-a', state: 'switched' },
      select: { id: true },
    });
  });

  it('defaults to the tenant context’s org', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(SWITCH_ROW);
    mockPrisma.aiEmbeddingSwitchOrg.findFirst.mockResolvedValue(null);

    await embeddingModelForOrg();

    expect(mockPrisma.aiEmbeddingSwitchOrg.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: 'org-ctx' }) })
    );
  });

  it('reads the install org’s row for a call with no org', async () => {
    mockPrisma.aiEmbeddingSwitch.findFirst.mockResolvedValue(SWITCH_ROW);
    mockPrisma.aiEmbeddingSwitchOrg.findFirst.mockResolvedValue({ id: 'row-install' });

    const answer = await embeddingModelForOrg('knowledge', null);

    expect(answer.kind).toBe('switched');
    expect(mockPrisma.aiEmbeddingSwitchOrg.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: INSTALL_ORG_ID }) })
    );
  });
});

describe('embedQueryForOrg', () => {
  const switchedAnswer = { kind: 'switched', switchId: 'sw-1', model: SWITCH_MODEL } as const;

  function switchCall(overrides: Record<string, unknown> = {}) {
    return {
      embeddings: [[0.1, 0.2, 0.3]],
      inputTokens: 1_000_000,
      ownKey: false,
      isLocal: false,
      providerType: 'openai',
      ...overrides,
    };
  }

  it('is exactly embedText for the in-use answer, and never touches the switch model', async () => {
    const embedded = {
      embedding: [1],
      model: 'm',
      provider: 'p',
      dimensions: 1,
      inputTokens: 2,
      costUsd: 0.1,
    };
    vi.mocked(embedText).mockResolvedValue(embedded);

    const result = await embedQueryForOrg('hello', { kind: 'in-use' }, { userId: 'u1' });

    expect(embedText).toHaveBeenCalledWith('hello', 'query', { userId: 'u1' });
    expect(result).toBe(embedded);
    expect(callSwitchModel).not.toHaveBeenCalled();
    expect(logCost).not.toHaveBeenCalled();
  });

  it('embeds a moved org’s query with the switch model and reports the model’s width and the priced cost', async () => {
    vi.mocked(callSwitchModel).mockResolvedValue(switchCall());

    const result = await embedQueryForOrg('hello', switchedAnswer);

    expect(callSwitchModel).toHaveBeenCalledWith(['hello'], SWITCH_MODEL, 'query');
    expect(embedText).not.toHaveBeenCalled();
    expect(result).toEqual({
      embedding: [0.1, 0.2, 0.3],
      model: 'text-embedding-3-large',
      provider: 'openai',
      // The model's width, not the length of the vector it answered.
      dimensions: 3072,
      inputTokens: 1_000_000,
      // text-embedding-3-large: $0.13 per million tokens.
      costUsd: 0.13,
      ownKey: false,
    });
  });

  it('reports a local provider’s call as free', async () => {
    vi.mocked(callSwitchModel).mockResolvedValue(switchCall({ isLocal: true }));

    const result = await embedQueryForOrg('hello', switchedAnswer);

    expect(result.costUsd).toBe(0);
    expect(vi.mocked(logCost).mock.calls[0][0]).toMatchObject({ isLocal: true });
  });

  it('logs the cost row with the caller’s attribution, the model and the key that paid', async () => {
    vi.mocked(callSwitchModel).mockResolvedValue(switchCall({ ownKey: true }));

    await embedQueryForOrg('hello', switchedAnswer, {
      agentId: 'agent-1',
      conversationId: 'conv-1',
      workflowExecutionId: 'wf-1',
      userId: 'user-1',
      metadata: { kind: 'conversation_search' },
    });

    expect(logCost).toHaveBeenCalledWith({
      agentId: 'agent-1',
      conversationId: 'conv-1',
      workflowExecutionId: 'wf-1',
      userId: 'user-1',
      metadata: { kind: 'conversation_search' },
      model: 'text-embedding-3-large',
      provider: 'openai',
      ownKey: true,
      inputTokens: 1_000_000,
      outputTokens: 0,
      operation: CostOperation.EMBEDDING,
      isLocal: false,
    });
  });

  it('leaves out attribution the caller did not give, so no empty foreign key reaches the cost log', async () => {
    vi.mocked(callSwitchModel).mockResolvedValue(switchCall());

    await embedQueryForOrg('hello', switchedAnswer, { userId: 'user-1' });

    const row = vi.mocked(logCost).mock.calls[0][0];
    expect(row.userId).toBe('user-1');
    for (const key of ['agentId', 'conversationId', 'workflowExecutionId', 'metadata']) {
      expect(row).not.toHaveProperty(key);
    }
  });

  it.each([
    ['no vector', []],
    ['two vectors', [[1], [2]]],
  ])('refuses a reply of %s for one query', async (_label, embeddings) => {
    vi.mocked(callSwitchModel).mockResolvedValue(switchCall({ embeddings }));

    await expect(embedQueryForOrg('hello', switchedAnswer)).rejects.toThrow(
      /text-embedding-3-large.*answered \d vectors for one query/
    );
  });
});
