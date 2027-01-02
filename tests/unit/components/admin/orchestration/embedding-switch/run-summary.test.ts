/**
 * The embedding switch card's rules, read off a `Run` (§132 t-1254).
 *
 * @see components/admin/orchestration/embedding-switch/run-summary.ts
 */

import { describe, it, expect } from 'vitest';

import {
  candidateKey,
  isRunInProgress,
  orgRowState,
  progressOf,
  shouldPoll,
  tableRows,
  unfinished,
  unfinishedIn,
} from '@/components/admin/orchestration/embedding-switch/run-summary';
import type {
  EmbeddingSwitchRun,
  EmbeddingSwitchRunOrg,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

function org(over: Partial<EmbeddingSwitchRunOrg> = {}): EmbeddingSwitchRunOrg {
  return {
    orgId: 'org_a',
    name: 'A',
    documentsDone: 0,
    documentsTotal: 4,
    state: 'embedding',
    costUsd: 0,
    failed: [],
    ...over,
  };
}

const FAILED = { documentId: 'd1', name: 'a.pdf', reason: 'refused' };

function run(over: Partial<EmbeddingSwitchRun> = {}): EmbeddingSwitchRun {
  return {
    id: 'sw',
    state: 'embedding',
    fromModelId: 'a',
    toModelId: 'b',
    startedAt: '2026-12-15T00:00:00.000Z',
    startedBy: null,
    chunksDone: 0,
    chunksTotal: 0,
    costUsd: 0,
    failedDocuments: 0,
    orgs: [],
    switchedAt: null,
    providerUnreachableSince: null,
    ...over,
  };
}

describe('which states poll and which show the run', () => {
  it.each([
    ['embedding', true, true],
    ['ready', false, true],
    ['switching', true, true],
    ['done', false, false],
    ['cancelled', false, false],
  ] as const)('%s: polls %s, run panel %s', (state, polls, panel) => {
    expect(shouldPoll(run({ state }))).toBe(polls);
    expect(isRunInProgress(run({ state }))).toBe(panel);
  });

  it('does not poll with no run', () => {
    expect(shouldPoll(null)).toBe(false);
  });
});

describe('orgRowState', () => {
  it('names a row with a failed document failed, whatever its state', () => {
    expect(orgRowState(org({ state: 'ready', failed: [FAILED] }))).toBe('failed');
  });
  it('names a ready row done', () => {
    expect(orgRowState(org({ state: 'ready', documentsDone: 4 }))).toBe('done');
  });
  it('names a row with nothing done waiting', () => {
    expect(orgRowState(org())).toBe('waiting');
  });
  it('names a row under way re-embedding', () => {
    expect(orgRowState(org({ documentsDone: 1 }))).toBe('embedding');
  });
});

describe('tableRows', () => {
  it('lists failures first, then those under way, then done, and counts the waiting', () => {
    const r = run({
      orgs: [
        org({ orgId: 'done', state: 'ready', documentsDone: 4 }),
        org({ orgId: 'wait' }),
        org({ orgId: 'busy', documentsDone: 2 }),
        org({ orgId: 'fail', failed: [FAILED] }),
      ],
    });
    const { listed, waiting } = tableRows(r);
    expect(listed.map((o) => o.orgId)).toEqual(['fail', 'busy', 'done']);
    expect(waiting).toBe(1);
  });
});

describe('unfinished', () => {
  it('counts failed documents and those not done apart, never below zero', () => {
    expect(
      unfinishedIn(org({ documentsTotal: 9, documentsDone: 7, failed: [FAILED, FAILED] }))
    ).toEqual({
      failed: 2,
      pending: 0,
    });
    expect(unfinishedIn(org({ documentsTotal: 5, documentsDone: 2, failed: [FAILED] }))).toEqual({
      failed: 1,
      pending: 2,
    });
    expect(
      unfinishedIn(org({ documentsTotal: 1, documentsDone: 1, failed: [FAILED] })).pending
    ).toBe(0);
  });

  it('sums every org and lists only those with something left', () => {
    const r = run({
      orgs: [
        org({ orgId: 'x', documentsTotal: 3, documentsDone: 3, state: 'ready' }),
        org({ orgId: 'y', documentsTotal: 3, documentsDone: 1, failed: [FAILED] }),
        org({ orgId: null, name: null, documentsTotal: 2, documentsDone: 1 }),
      ],
    });
    const left = unfinished(r);
    expect(left.count).toBe(3);
    expect(left.orgs.map((o) => o.orgId)).toEqual(['y', null]);
  });
});

describe('progressOf', () => {
  it('rounds down, so it never reads 100% before it is', () => {
    expect(progressOf(run({ chunksDone: 2984, chunksTotal: 4812 }))).toBe(0.62);
    expect(progressOf(run({ chunksDone: 4811, chunksTotal: 4812 }))).toBe(0.99);
    expect(progressOf(run({ chunksDone: 4812, chunksTotal: 4812 }))).toBe(1);
    // 0.29 * 100 is 28.999… in floating point; the percent must still read 29.
    expect(progressOf(run({ chunksDone: 29, chunksTotal: 100 }))).toBe(0.29);
  });
  it('with nothing to embed, is empty while embedding and full after', () => {
    expect(progressOf(run({ state: 'embedding' }))).toBe(0);
    expect(progressOf(run({ state: 'ready' }))).toBe(1);
  });
});

describe('candidateKey', () => {
  it('tells apart one id offered by two providers', () => {
    expect(candidateKey({ provider: 'openai', modelId: 'm' })).not.toBe(
      candidateKey({ provider: 'azure', modelId: 'm' })
    );
  });
});
