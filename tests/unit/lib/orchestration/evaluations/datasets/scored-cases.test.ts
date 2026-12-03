/**
 * Tests: lib/orchestration/evaluations/datasets/scored-cases.ts
 * (§115 t-803, #1249 t-1180)
 *
 * The case behind each evaluation result, as the result was scored against
 * it, read through the dataset's visibility — the read that replaces
 * `include: { datasetCase }`, which the owner layer refuses for a narrowed
 * caller.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: { aiDatasetCase: { findMany: vi.fn() }, aiDataset: { findMany: vi.fn() } },
}));

import { prisma } from '@/lib/db/client';
import {
  isSameQuestion,
  loadScoredCases,
  toScoredCase,
  type ScoredCase,
} from '@/lib/orchestration/evaluations/datasets/scored-cases';

const VISIBLE = { userId: 'cmuser0000000000000000me01' };

/** The run every result here belongs to, pinned to the dataset's original hash. */
const RUNS = [{ id: 'run-1', datasetContentHash: 'HASH_AT_QUEUE' }];

const LIVE = {
  input: 'edited question',
  expectedOutput: 'edited answer',
  metadata: { tag: 'new' },
  referenceCitations: null,
};

const COPY = {
  input: 'original question',
  expectedOutput: 'original answer',
  metadata: { tag: 'old' },
  referenceCitations: [{ source: 'doc-1' }],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.aiDataset.findMany).mockResolvedValue([] as never);
});

describe('loadScoredCases', () => {
  it('reads each case once, narrowed to the datasets the caller may see', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);

    await loadScoredCases(
      [
        { id: 'r1', runId: 'run-1', datasetCaseId: 'c1', scoredCase: COPY },
        { id: 'r2', runId: 'run-1', datasetCaseId: 'c2', scoredCase: COPY },
        { id: 'r3', runId: 'run-1', datasetCaseId: 'c1', scoredCase: null },
      ],
      RUNS,
      VISIBLE
    );

    expect(prisma.aiDatasetCase.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['c1', 'c2'] }, dataset: VISIBLE },
      select: {
        id: true,
        datasetId: true,
        input: true,
        expectedOutput: true,
        metadata: true,
        referenceCitations: true,
      },
    });
  });

  it('returns the copy a result was scored against, not the case as edited since', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);

    const cases = await loadScoredCases(
      [{ id: 'r1', runId: 'run-1', datasetCaseId: 'c1', scoredCase: COPY }],
      RUNS,
      VISIBLE
    );

    expect(cases.get('r1')).toEqual({ ...COPY, recorded: true });
  });

  it('keys by result, so two runs of one case keep their own copies', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);

    const cases = await loadScoredCases(
      [
        { id: 'r-before', runId: 'run-1', datasetCaseId: 'c1', scoredCase: COPY },
        { id: 'r-after', runId: 'run-1', datasetCaseId: 'c1', scoredCase: LIVE },
      ],
      RUNS,
      VISIBLE
    );

    expect(cases.get('r-before')?.input).toBe('original question');
    expect(cases.get('r-after')?.input).toBe('edited question');
  });

  it('falls back to the current case, marked not recorded, for a result with no copy on a changed dataset', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);
    vi.mocked(prisma.aiDataset.findMany).mockResolvedValue([
      { id: 'ds-1', contentHash: 'HASH_AFTER_EDIT' },
    ] as never);

    const cases = await loadScoredCases(
      [
        { id: 'r-legacy', runId: 'run-1', datasetCaseId: 'c1', scoredCase: null },
        // A copy not in the shape the worker writes is not trusted as one.
        { id: 'r-garbled', runId: 'run-1', datasetCaseId: 'c1', scoredCase: { input: 'x' } },
      ],
      RUNS,
      VISIBLE
    );

    expect(cases.get('r-legacy')).toEqual({ ...LIVE, recorded: false });
    expect(cases.get('r-garbled')).toEqual({ ...LIVE, recorded: false });
  });

  it('counts the current case as recorded while the dataset is unchanged since the run was queued', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);
    vi.mocked(prisma.aiDataset.findMany).mockResolvedValue([
      { id: 'ds-1', contentHash: 'HASH_AT_QUEUE' },
    ] as never);

    const cases = await loadScoredCases(
      [{ id: 'r-no-copy', runId: 'run-1', datasetCaseId: 'c1', scoredCase: null }],
      RUNS,
      VISIBLE
    );

    expect(cases.get('r-no-copy')).toEqual({ ...LIVE, recorded: true });
    // The dataset hash is read through the same visibility.
    expect(prisma.aiDataset.findMany).toHaveBeenCalledWith({
      where: { AND: [VISIBLE, { id: { in: ['ds-1'] } }] },
      select: { id: true, contentHash: true },
    });
  });

  it('does not count a result as recorded when its run was not given', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);
    vi.mocked(prisma.aiDataset.findMany).mockResolvedValue([
      { id: 'ds-1', contentHash: 'HASH_AT_QUEUE' },
    ] as never);

    const cases = await loadScoredCases(
      [{ id: 'r1', runId: 'run-unknown', datasetCaseId: 'c1', scoredCase: null }],
      RUNS,
      VISIBLE
    );

    expect(cases.get('r1')?.recorded).toBe(false);
  });

  it('reads no dataset hash when every result kept its copy', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([
      { id: 'c1', datasetId: 'ds-1', ...LIVE },
    ] as never);

    await loadScoredCases(
      [{ id: 'r1', runId: 'run-1', datasetCaseId: 'c1', scoredCase: COPY }],
      RUNS,
      VISIBLE
    );

    expect(prisma.aiDataset.findMany).not.toHaveBeenCalled();
  });

  it('holds the copy to dataset visibility: a dataset the caller can no longer see returns nothing', async () => {
    // The case read is narrowed to visible datasets and returns no row.
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([] as never);

    const cases = await loadScoredCases(
      [{ id: 'r1', runId: 'run-1', datasetCaseId: 'c-claimed', scoredCase: COPY }],
      RUNS,
      VISIBLE
    );

    expect(cases.has('r1')).toBe(false);
  });

  it('asks nothing for no results', async () => {
    const cases = await loadScoredCases([], RUNS, VISIBLE);

    expect(cases.size).toBe(0);
    expect(prisma.aiDatasetCase.findMany).not.toHaveBeenCalled();
  });
});

describe('toScoredCase', () => {
  it('copies every field a grader can read, keeping absent ones as null', () => {
    expect(
      toScoredCase({ input: 'q', expectedOutput: null, metadata: null, referenceCitations: null })
    ).toEqual({ input: 'q', expectedOutput: null, metadata: null, referenceCitations: null });
    expect(toScoredCase(COPY)).toEqual(COPY);
  });
});

describe('isSameQuestion', () => {
  const a: ScoredCase = { ...COPY, recorded: true };

  it('treats key order inside JSON as the same question', () => {
    expect(isSameQuestion({ ...a, input: { a: 1, b: 2 } }, { ...a, input: { b: 2, a: 1 } })).toBe(
      true
    );
  });

  it('tells apart a different input or expected output', () => {
    expect(isSameQuestion(a, { ...a, input: 'other' })).toBe(false);
    expect(isSameQuestion(a, { ...a, expectedOutput: 'other' })).toBe(false);
  });

  it('ignores metadata and citations, which neither the subject nor the judge reads', () => {
    expect(isSameQuestion(a, { ...a, metadata: { tag: 'other' } })).toBe(true);
    expect(isSameQuestion(a, { ...a, referenceCitations: null })).toBe(true);
  });
});
