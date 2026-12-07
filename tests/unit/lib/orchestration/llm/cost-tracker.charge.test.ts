/**
 * `logCost` and the prepaid ledger (§144 t-1216): the row is charged as a
 * second step after it commits, a failed charge never loses the row, and the
 * caller's `activity` reaches the row's metadata.
 *
 * @see lib/orchestration/llm/cost-tracker.ts — `writeCostLog`
 * @see lib/billing/balance/charge.ts — what charging does
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiCostLog: { create: vi.fn() },
    aiAgent: { update: vi.fn().mockResolvedValue({}) },
  },
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/billing/balance/charge', () => ({ chargeCostRowQuietly: vi.fn() }));

import { chargeCostRowQuietly } from '@/lib/billing/balance/charge';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { logCost } from '@/lib/orchestration/llm/cost-tracker';

const ROW = {
  id: 'cost_1',
  orgId: 'org_1',
  ownKey: false,
  totalCostUsd: 0.01,
  createdAt: new Date('2026-12-07T12:00:00Z'),
};

const call = {
  model: 'claude-haiku-4-5',
  provider: 'anthropic',
  inputTokens: 1000,
  outputTokens: 100,
  operation: 'chat' as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.aiCostLog.create).mockResolvedValue(ROW as never);
  vi.mocked(chargeCostRowQuietly).mockResolvedValue('charged');
});

describe('logCost charges the row it wrote', () => {
  it('charges the created row after the write, and answers the row', async () => {
    const row = await logCost(call);
    expect(row).toBe(ROW);
    expect(chargeCostRowQuietly).toHaveBeenCalledWith(ROW);
    expect(vi.mocked(prisma.aiCostLog.create).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(chargeCostRowQuietly).mock.invocationCallOrder[0]
    );
  });

  it('charges nothing when the row was not written', async () => {
    vi.mocked(prisma.aiCostLog.create).mockRejectedValue(new Error('FK'));
    expect(await logCost(call)).toBeNull();
    expect(chargeCostRowQuietly).not.toHaveBeenCalled();
  });

  it('answers the row when the charge fails: a failed charge never loses a cost row', async () => {
    vi.mocked(chargeCostRowQuietly).mockResolvedValue('failed');
    expect(await logCost(call)).toBe(ROW);
  });
});

describe('LogCostParams.activity', () => {
  it('stores the app’s key in the row’s metadata, beside the caller’s own', async () => {
    await logCost({ ...call, activity: 'report_draft', metadata: { purpose: 'x' } });
    const data = vi.mocked(prisma.aiCostLog.create).mock.calls[0][0].data;
    expect(data.metadata).toEqual({ purpose: 'x', activity: 'report_draft' });
  });

  it('drops a key that is not one, and says so', async () => {
    await logCost({ ...call, activity: 'Report Draft!' });
    const data = vi.mocked(prisma.aiCostLog.create).mock.calls[0][0].data;
    expect(data.metadata).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'Cost log: activity is not a key, so it is left out',
      expect.objectContaining({ activity: 'Report Draft!' })
    );
  });

  it('leaves the metadata as before when no activity is given', async () => {
    await logCost(call);
    const data = vi.mocked(prisma.aiCostLog.create).mock.calls[0][0].data;
    expect(data).not.toHaveProperty('metadata');
  });
});
