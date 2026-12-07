/**
 * The model reaches the spend gate (§144 t-1224).
 *
 * The provider manager's Proxy passes each gated call's model to
 * `assertWithinSpendCaps`, so the gate can refuse a call on a model the org's
 * price list has no rate for before the vendor is reached. These drive the
 * real manager and the real spend caps, with the gate's unrated-model check
 * scripted: which model each method hands it, and that its refusal stops the
 * vendor call, in a stream before the stream is opened.
 *
 * @see lib/orchestration/llm/provider-manager.ts — withInFlightTracking, gatedStream
 * @see tests/unit/lib/billing/balance/unrated-model.test.ts — the check itself
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  aiProviderConfig: { findFirst: vi.fn(), findMany: vi.fn() },
  aiCostLog: { aggregate: vi.fn() },
  aiOrchestrationSettings: { findUnique: vi.fn() },
  org: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: db }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const gate = vi.hoisted(() => ({ unratedModel: vi.fn(), balanceShortfall: vi.fn() }));
vi.mock('@/lib/billing/balance/gate', () => gate);

import {
  clearCache,
  getProvider,
  registerProviderInstance,
} from '@/lib/orchestration/llm/provider-manager';
import { resetProviderEligibility } from '@/lib/orchestration/llm/provider-eligibility';
import type { LlmProvider } from '@/lib/orchestration/llm/provider';
import { resetAllBreakers } from '@/lib/orchestration/llm/circuit-breaker';
import { __resetInFlightCountersForTests } from '@/lib/orchestration/llm/in-flight-counter';
import { forgetOrgProviderPolicy } from '@/lib/orchestration/llm/org-provider-policy';
import { SpendCapExceededError, forgetSpendCaps } from '@/lib/orchestration/llm/spend-caps';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const UNRATED = 'some-new-model';

function fakeProvider(isLocal = false) {
  const streamOpened = vi.fn();
  const transcribeStreamOpened = vi.fn();
  const provider: LlmProvider = {
    name: 'paid',
    isLocal,
    chat: vi.fn().mockResolvedValue({ content: 'ok', usage: { inputTokens: 1, outputTokens: 1 } }),
    chatStream: (): AsyncIterable<never> => {
      streamOpened();
      return (async function* () {
        yield* [];
      })();
    },
    embed: vi.fn().mockResolvedValue([0.1]),
    embedMany: vi.fn().mockResolvedValue({ embeddings: [[0.1]] }),
    transcribe: vi.fn().mockResolvedValue({ text: '' }),
    transcribeStream: (): AsyncIterable<never> => {
      transcribeStreamOpened();
      return (async function* () {
        yield* [];
      })();
    },
    listModels: vi.fn().mockResolvedValue([]),
    testConnection: vi.fn().mockResolvedValue({ ok: true, models: [] }),
  };
  return { provider, streamOpened, transcribeStreamOpened };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
    // nothing
  }
}

const AUDIO = Buffer.from('x');

/** The models the gate was asked about, in order. */
const askedModels = () => gate.unratedModel.mock.calls.map(([, model]) => model as unknown);

beforeEach(() => {
  vi.clearAllMocks();
  clearCache();
  forgetOrgProviderPolicy();
  forgetSpendCaps();
  resetProviderEligibility();
  resetAllBreakers();
  __resetInFlightCountersForTests();
  db.aiOrchestrationSettings.findUnique.mockResolvedValue({ globalMonthlyBudgetUsd: null });
  db.org.findUnique.mockResolvedValue({ settings: null });
  db.aiCostLog.aggregate.mockResolvedValue({ _sum: { totalCostUsd: 0 } });
  gate.balanceShortfall.mockResolvedValue(null);
  gate.unratedModel.mockImplementation(async (_orgId: string | null, model?: string) =>
    model === UNRATED ? { model, priceBookVersionId: 'cmversion0000000000000001' } : null
  );
});

describe('the provider manager hands the gate each call’s model', () => {
  it('passes the model of chat, chatStream, embedMany, transcribe and transcribeStream', async () => {
    registerProviderInstance('paid', fakeProvider().provider);
    const provider = await getProvider('paid');

    await provider.chat([], { model: 'chat-model' });
    await drain(provider.chatStream([], { model: 'stream-model' }));
    await provider.embedMany!(['a'], { model: 'embed-model' });
    await provider.transcribe!(AUDIO, { model: 'stt-model' });
    await drain(provider.transcribeStream!(AUDIO, { model: 'stt-stream-model' }));

    expect(askedModels()).toEqual([
      'chat-model',
      'stream-model',
      'embed-model',
      'stt-model',
      'stt-stream-model',
    ]);
    expect(gate.unratedModel).toHaveBeenCalledWith(INSTALL_ORG_ID, 'chat-model');
  });

  it('passes no model for embed, whose options name none, and for a model that is not a string', async () => {
    registerProviderInstance('paid', fakeProvider().provider);
    const provider = await getProvider('paid');

    await provider.embed('text');
    await provider.embed('text', { inputType: 'query' });
    await provider.chat([], { model: '' });

    expect(askedModels()).toEqual([undefined, undefined, undefined]);
  });

  it('refuses a chat call on an unrated model before the vendor is reached', async () => {
    const paid = fakeProvider();
    registerProviderInstance('paid', paid.provider);
    const provider = await getProvider('paid');

    const err = await provider.chat([], { model: UNRATED }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SpendCapExceededError);
    expect(err).toMatchObject({ cap: 'unrated', code: 'model_unrated' });
    expect(paid.provider.chat).not.toHaveBeenCalled(); // test-review:accept no_arg_called — refused before the vendor
  });

  it('refuses a stream on an unrated model before it is opened', async () => {
    const paid = fakeProvider();
    registerProviderInstance('paid', paid.provider);
    const provider = await getProvider('paid');

    await expect(drain(provider.chatStream([], { model: UNRATED }))).rejects.toMatchObject({
      code: 'model_unrated',
    });
    await expect(
      drain(provider.transcribeStream!(AUDIO, { model: UNRATED }))
    ).rejects.toMatchObject({ code: 'model_unrated' });
    expect(paid.streamOpened).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no connection opened
    expect(paid.transcribeStreamOpened).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no connection opened
  });

  it('never asks about a local provider’s call', async () => {
    const local = fakeProvider(true);
    registerProviderInstance('local', local.provider);
    const provider = await getProvider('local');

    await provider.chat([], { model: UNRATED });

    expect(gate.unratedModel).not.toHaveBeenCalled();
    expect(local.provider.chat).toHaveBeenCalledTimes(1);
  });
});
