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
  prisma: { aiDatasetCase: { findMany: vi.fn() } },
}));

import { prisma } from '@/lib/db/client';
import {
  isSameScoredCase,
  loadScoredCases,
  toScoredCase,
  type ScoredCase,
} from '@/lib/orchestration/evaluations/datasets/scored-cases';

const VISIBLE = { userId: 'cmuser0000000000000000me01' };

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
});

describe('loadScoredCases', () => {
  it('reads each case once, narrowed to the datasets the caller may see', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([{ id: 'c1', ...LIVE }] as never);

    await loadScoredCases(
      [
        { id: 'r1', datasetCaseId: 'c1', scoredCase: COPY },
        { id: 'r2', datasetCaseId: 'c2', scoredCase: COPY },
        { id: 'r3', datasetCaseId: 'c1', scoredCase: null },
      ],
      VISIBLE
    );

    expect(prisma.aiDatasetCase.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['c1', 'c2'] }, dataset: VISIBLE },
      select: {
        id: true,
        input: true,
        expectedOutput: true,
        metadata: true,
        referenceCitations: true,
      },
    });
  });

  it('returns the copy a result was scored against, not the case as edited since', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([{ id: 'c1', ...LIVE }] as never);

    const cases = await loadScoredCases(
      [{ id: 'r1', datasetCaseId: 'c1', scoredCase: COPY }],
      VISIBLE
    );

    expect(cases.get('r1')).toEqual({ ...COPY, recorded: true });
  });

  it('keys by result, so two runs of one case keep their own copies', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([{ id: 'c1', ...LIVE }] as never);

    const cases = await loadScoredCases(
      [
        { id: 'r-before', datasetCaseId: 'c1', scoredCase: COPY },
        { id: 'r-after', datasetCaseId: 'c1', scoredCase: LIVE },
      ],
      VISIBLE
    );

    expect(cases.get('r-before')?.input).toBe('original question');
    expect(cases.get('r-after')?.input).toBe('edited question');
  });

  it('falls back to the current case, marked not recorded, for a result with no copy', async () => {
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([{ id: 'c1', ...LIVE }] as never);

    const cases = await loadScoredCases(
      [
        { id: 'r-legacy', datasetCaseId: 'c1', scoredCase: null },
        // A copy not in the shape the worker writes is not trusted as one.
        { id: 'r-garbled', datasetCaseId: 'c1', scoredCase: { input: 'x' } },
      ],
      VISIBLE
    );

    expect(cases.get('r-legacy')).toEqual({ ...LIVE, recorded: false });
    expect(cases.get('r-garbled')).toEqual({ ...LIVE, recorded: false });
  });

  it('holds the copy to dataset visibility: a dataset the caller can no longer see returns nothing', async () => {
    // The case read is narrowed to visible datasets and returns no row.
    vi.mocked(prisma.aiDatasetCase.findMany).mockResolvedValue([] as never);

    const cases = await loadScoredCases(
      [{ id: 'r1', datasetCaseId: 'c-claimed', scoredCase: COPY }],
      VISIBLE
    );

    expect(cases.has('r1')).toBe(false);
  });

  it('asks nothing for no results', async () => {
    const cases = await loadScoredCases([], VISIBLE);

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

describe('isSameScoredCase', () => {
  const a: ScoredCase = { ...COPY, recorded: true };

  it('treats key order inside JSON as the same case', () => {
    const reordered: ScoredCase = {
      ...a,
      metadata: { tag: 'old' },
      input: { b: 2, a: 1 },
    };
    const original: ScoredCase = { ...a, input: { a: 1, b: 2 } };
    expect(isSameScoredCase(original, reordered)).toBe(true);
  });

  it('tells apart cases that differ in any graded field', () => {
    expect(isSameScoredCase(a, { ...a, input: 'other' })).toBe(false);
    expect(isSameScoredCase(a, { ...a, expectedOutput: 'other' })).toBe(false);
    expect(isSameScoredCase(a, { ...a, metadata: { tag: 'other' } })).toBe(false);
    expect(isSameScoredCase(a, { ...a, referenceCitations: null })).toBe(false);
  });
});
