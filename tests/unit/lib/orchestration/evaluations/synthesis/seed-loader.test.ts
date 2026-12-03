/**
 * Unit tests for the synthesis seed loaders.
 *
 * Coverage:
 * - loadKbSeed: full-access mode skips the doc filter
 * - loadKbSeed: restricted mode joins granted + system docs
 * - loadKbSeed: restricted + zero grants returns []
 * - loadKbSeed: chunks are truncated to MAX_KB_CHUNK_CHARS
 * - loadKbSeed: query failure falls back to []
 * - loadFailureSeed: empty when no completed runs exist
 * - loadFailureSeed: filters to mean-score < 0.6 across metricScores
 * - loadFailureSeed: surfaces worst-grader reasoning, truncated
 * - loadFailureSeed: query failure falls back to []
 *
 * @see lib/orchestration/evaluations/synthesis/seed-loader.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiKnowledgeChunk: { findMany: vi.fn() },
    aiKnowledgeDocument: { findMany: vi.fn() },
    aiEvaluationRun: { findMany: vi.fn() },
    aiEvaluationCaseResult: { findMany: vi.fn() },
    aiDatasetCase: { findMany: vi.fn() },
    aiDataset: { findMany: vi.fn() },
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/orchestration/knowledge/resolveAgentDocumentAccess', () => ({
  resolveAgentDocumentAccess: vi.fn(),
}));

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { resolveAgentDocumentAccess } from '@/lib/orchestration/knowledge/resolveAgentDocumentAccess';
import { loadFailureSeed, loadKbSeed } from '@/lib/orchestration/evaluations/synthesis/seed-loader';

const mockedResolveAccess = vi.mocked(resolveAgentDocumentAccess);

/** The caller's dataset visibility, as the route passes it. */
const VISIBLE = { userId: 'u-1' };

interface ResultFixture {
  datasetCaseId: string;
  datasetCase?: { input: unknown; expectedOutput: string | null };
}

/**
 * A result row that kept the case it was scored against (`scoredCase`), with
 * the live case (`datasetCase`) the case read answers from: the same content
 * unless a test says otherwise.
 */
function scored(c: { input: unknown; expectedOutput: string | null }) {
  return {
    datasetCase: c,
    scoredCase: {
      input: c.input ?? null,
      expectedOutput: c.expectedOutput,
      metadata: null,
      referenceCitations: null,
    },
  };
}

/**
 * The case read answers from the case results the test just returned: each
 * fixture row carries the case it scored, as the old include did.
 */
async function casesFromResults(args: { where: { id: { in: string[] } } }) {
  const last = vi.mocked(prisma.aiEvaluationCaseResult.findMany).mock.results.at(-1);
  const rows = ((await last?.value) ?? []) as ResultFixture[];
  return rows
    .filter((r) => r.datasetCase !== undefined && args.where.id.in.includes(r.datasetCaseId))
    .map((r) => ({ id: r.datasetCaseId, datasetId: 'ds-1', metadata: null, ...r.datasetCase }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.aiDatasetCase.findMany).mockImplementation(casesFromResults as never);
});

describe('loadKbSeed — full-access mode', () => {
  it('queries chunks without a document filter and maps the result', async () => {
    mockedResolveAccess.mockResolvedValue({ mode: 'full' });
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([
      {
        documentId: 'd1',
        content: 'Refunds within 30 days.',
        chunkType: 'overview',
        document: { name: 'Refund policy' },
      },
    ] as never);

    const result = await loadKbSeed({ agentId: 'a-1' });

    expect(result).toEqual([
      {
        documentId: 'd1',
        documentName: 'Refund policy',
        chunkType: 'overview',
        content: 'Refunds within 30 days.',
      },
    ]);
    const findManyArgs = vi.mocked(prisma.aiKnowledgeChunk.findMany).mock.calls[0][0];
    expect(findManyArgs?.where).toEqual({});
  });

  it('caps the result at MAX_KB_CHUNKS even when the caller passes a larger limit', async () => {
    mockedResolveAccess.mockResolvedValue({ mode: 'full' });
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    await loadKbSeed({ agentId: 'a-1', limit: 999 });
    const args = vi.mocked(prisma.aiKnowledgeChunk.findMany).mock.calls[0][0];
    expect(args?.take).toBe(12);
  });

  it('truncates chunk content to ~800 chars with an ellipsis', async () => {
    mockedResolveAccess.mockResolvedValue({ mode: 'full' });
    const longContent = 'x'.repeat(1500);
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([
      {
        documentId: 'd1',
        content: longContent,
        chunkType: 'overview',
        document: { name: 'Long doc' },
      },
    ] as never);

    const result = await loadKbSeed({ agentId: 'a-1' });
    expect(result[0].content.length).toBeLessThanOrEqual(801); // 800 + ellipsis char
    expect(result[0].content.endsWith('…')).toBe(true);
  });
});

describe('loadKbSeed — restricted mode', () => {
  it('joins granted doc IDs with system-scope docs when includeSystemScope is true', async () => {
    mockedResolveAccess.mockResolvedValue({
      mode: 'restricted',
      documentIds: ['granted-1', 'granted-2'],
      includeSystemScope: true,
    });
    vi.mocked(prisma.aiKnowledgeDocument.findMany).mockResolvedValue([
      { id: 'sys-1' },
      { id: 'sys-2' },
    ] as never);
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    await loadKbSeed({ agentId: 'a-1' });

    const args = vi.mocked(prisma.aiKnowledgeChunk.findMany).mock.calls[0][0];
    expect(args?.where).toEqual({
      documentId: { in: expect.arrayContaining(['granted-1', 'granted-2', 'sys-1', 'sys-2']) },
    });
  });

  it('uses only granted IDs without querying aiKnowledgeDocument when includeSystemScope is false', async () => {
    // Gap 7: restricted + includeSystemScope: false → no aiKnowledgeDocument.findMany call.
    // NOTE: AgentDocumentAccess types includeSystemScope as literal `true` so this path is
    // structurally unreachable via the normal call chain. We force the value with `as never`
    // to exercise the `!includeSystemScope` guard in loadAllowedDocIds directly; this is the
    // only way to hit that branch from a unit test without extracting and exporting the helper.
    mockedResolveAccess.mockResolvedValue({
      mode: 'restricted',
      documentIds: ['granted-1', 'granted-2'],
      includeSystemScope: false as never,
    });
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([] as never);

    await loadKbSeed({ agentId: 'a-1' });

    // The system-docs query must NOT have been called
    expect(vi.mocked(prisma.aiKnowledgeDocument.findMany)).not.toHaveBeenCalled();
    // The chunk query must be scoped to the granted IDs only
    const args = vi.mocked(prisma.aiKnowledgeChunk.findMany).mock.calls[0][0];
    expect(args?.where).toEqual({
      documentId: { in: expect.arrayContaining(['granted-1', 'granted-2']) },
    });
  });

  it('falls back to granted-only IDs when aiKnowledgeDocument.findMany throws (includeSystemScope: true)', async () => {
    // Gap 8: restricted + system-scope ON + document query throws → falls back to granted-only
    mockedResolveAccess.mockResolvedValue({
      mode: 'restricted',
      documentIds: ['granted-1'],
      includeSystemScope: true,
    });
    vi.mocked(prisma.aiKnowledgeDocument.findMany).mockRejectedValue(new Error('db error'));
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockResolvedValue([
      {
        documentId: 'granted-1',
        content: 'fallback content',
        chunkType: 'body',
        document: { name: 'Doc' },
      },
    ] as never);

    const result = await loadKbSeed({ agentId: 'a-1' });

    // Fell back to granted-only → chunk query was still called, result came through
    expect(result).toHaveLength(1);
    expect(result[0].documentId).toBe('granted-1');
    // The chunk filter should only include the granted IDs (no system docs because fallback applies)
    const args = vi.mocked(prisma.aiKnowledgeChunk.findMany).mock.calls[0][0];
    expect(args?.where).toEqual({
      documentId: { in: ['granted-1'] },
    });
  });

  it('returns [] when the agent has no granted docs (restricted mode, no system scope)', async () => {
    mockedResolveAccess.mockResolvedValue({
      mode: 'restricted',
      documentIds: [],
      includeSystemScope: true,
    });
    vi.mocked(prisma.aiKnowledgeDocument.findMany).mockResolvedValue([] as never);

    const result = await loadKbSeed({ agentId: 'a-1' });

    expect(result).toEqual([]);
    expect(vi.mocked(prisma.aiKnowledgeChunk.findMany)).not.toHaveBeenCalled();
  });
});

describe('loadKbSeed — error handling', () => {
  it('falls back to [] when the chunk query throws', async () => {
    mockedResolveAccess.mockResolvedValue({ mode: 'full' });
    vi.mocked(prisma.aiKnowledgeChunk.findMany).mockRejectedValue(new Error('db down'));

    const result = await loadKbSeed({ agentId: 'a-1' });
    expect(result).toEqual([]);
  });
});

describe('loadFailureSeed — no data', () => {
  it('returns [] when no completed runs exist for the agent', async () => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toEqual([]);
    expect(vi.mocked(prisma.aiEvaluationCaseResult.findMany)).not.toHaveBeenCalled();
  });
});

describe('loadFailureSeed — score filtering', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it("reads results through the caller's runs and cases through the dataset visibility, skipping a case it cannot see", async () => {
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-1',
        datasetCaseId: 'case-visible',
        metricScores: { 'eval-judge-relevance': { score: 0.1, reasoning: 'r' } },
        ...scored({ input: 'mine', expectedOutput: null }),
      },
      // Its dataset is now another admin's: the case read does not return it.
      {
        id: 'r-gone',
        datasetCaseId: 'case-gone',
        metricScores: { 'eval-judge-relevance': { score: 0.1 } },
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });

    expect(vi.mocked(prisma.aiEvaluationCaseResult.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ run: { userId: 'u-1' } }),
      })
    );
    expect(vi.mocked(prisma.aiDatasetCase.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['case-visible', 'case-gone'] }, dataset: VISIBLE },
      })
    );
    expect(result.map((f) => f.caseId)).toEqual(['case-visible']);
  });

  it('returns only cases whose mean metricScore is below the 0.6 threshold', async () => {
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-2',
        datasetCaseId: 'case-good',
        metricScores: {
          'eval-judge-relevance': { score: 0.9, reasoning: 'nice' },
        },
        ...scored({ input: 'good q', expectedOutput: 'good a' }),
      },
      {
        id: 'r-3',
        datasetCaseId: 'case-bad',
        metricScores: {
          'eval-judge-relevance': { score: 0.2, reasoning: 'missed citation' },
          'eval-judge-faithfulness': { score: 0.4, reasoning: 'partial cite' },
        },
        ...scored({ input: 'bad q', expectedOutput: 'bad a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });

    expect(result).toHaveLength(1);
    expect(result[0].caseId).toBe('case-bad');
    // mean(0.2, 0.4) = 0.3
    expect(result[0].score).toBeCloseTo(0.3, 6);
  });

  it('surfaces the worst-scoring grader reasoning', async () => {
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-4',
        datasetCaseId: 'case-x',
        metricScores: {
          a: { score: 0.5, reasoning: 'okay-ish' },
          b: { score: 0.1, reasoning: 'really bad — missed all citations' },
        },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result[0].reasoning).toContain('really bad');
  });

  it('truncates very long reasoning text', async () => {
    const longReason = 'x'.repeat(800);
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-5',
        datasetCaseId: 'case-x',
        metricScores: {
          a: { score: 0.2, reasoning: longReason },
        },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect((result[0].reasoning ?? '').length).toBeLessThan(longReason.length);
    expect(result[0].reasoning?.endsWith('…')).toBe(true);
  });

  it('deduplicates by datasetCaseId across multiple runs', async () => {
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-6',
        datasetCaseId: 'case-dup',
        metricScores: { a: { score: 0.2 } },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
      {
        id: 'r-7',
        datasetCaseId: 'case-dup',
        metricScores: { a: { score: 0.3 } },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result.filter((r) => r.caseId === 'case-dup')).toHaveLength(1);
  });
});

describe('loadFailureSeed — score threshold boundary', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('score exactly 0.6 is NOT a failure (threshold is strictly < 0.6)', async () => {
    // Gap 9: boundary value exactly at threshold — should be excluded from failures
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-8',
        datasetCaseId: 'case-boundary',
        metricScores: {
          a: { score: 0.6, reasoning: 'just at threshold' },
        },
        ...scored({ input: 'boundary q', expectedOutput: 'boundary a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });

    // Score of 0.6 is NOT less than 0.6 — must NOT be returned as a failure
    expect(result).toHaveLength(0);
  });

  it('score of 0.59 IS a failure (just below the 0.6 threshold)', async () => {
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-9',
        datasetCaseId: 'case-just-below',
        metricScores: {
          a: { score: 0.59, reasoning: 'just below threshold' },
        },
        ...scored({ input: 'almost q', expectedOutput: 'almost a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    expect(result[0].caseId).toBe('case-just-below');
  });
});

describe('loadFailureSeed — invalid score values (NaN / Infinity)', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('ignores a metric entry with a NaN score — resulting meanScore is null → case not returned', async () => {
    // Gap 10: NaN is not finite, must be skipped; if all scores are invalid → meanScore null → case skipped
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-10',
        datasetCaseId: 'case-nan',
        metricScores: {
          a: { score: NaN, reasoning: 'broken scorer' },
        },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(0);
  });

  it('ignores a metric entry with an Infinity score — resulting meanScore is null → case not returned', async () => {
    // Gap 10: Infinity is not finite, must be skipped
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-11',
        datasetCaseId: 'case-inf',
        metricScores: {
          a: { score: Infinity, reasoning: 'overflow scorer' },
        },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(0);
  });

  it('skips entries with invalid scores but still processes valid ones in the same metricScores', async () => {
    // Mixed: one NaN entry, one valid 0.3 entry → mean should only use the valid one → 0.3 → failure
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-12',
        datasetCaseId: 'case-mixed',
        metricScores: {
          bad: { score: NaN, reasoning: 'nan scorer' },
          good: { score: 0.3, reasoning: 'poor result' },
        },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    expect(result[0].score).toBeCloseTo(0.3, 6);
  });
});

describe('loadFailureSeed — metricScores shape guards', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('returns no failure when metricScores is an array (not an object)', async () => {
    // Gap 11: Array.isArray guard → meanScore null → case skipped
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-13',
        datasetCaseId: 'case-array',
        metricScores: [{ score: 0.1, reasoning: 'should not parse' }],
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(0);
  });

  it('returns no failure when metricScores is null', async () => {
    // Gap 12: null → meanScore null → case skipped
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-14',
        datasetCaseId: 'case-null-scores',
        metricScores: null,
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(0);
  });

  it('returns null worstReasoning when the worst-scoring metric has a non-string reasoning', async () => {
    // Gap 13: reasoning is a number → worstReasoning must be null (not the number)
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-15',
        datasetCaseId: 'case-numeric-reasoning',
        metricScores: {
          a: { score: 0.1, reasoning: 42 }, // worst scorer, numeric reasoning
          b: { score: 0.5, reasoning: 'this is fine' },
        },
        ...scored({ input: 'q', expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    // mean(0.1, 0.5) = 0.3 → below threshold
    expect(result[0].score).toBeCloseTo(0.3, 6);
    // reasoning field is numeric on the worst scorer → must map to null
    expect(result[0].reasoning).toBeNull();
  });
});

describe('loadFailureSeed — expectedOutput null', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('sets seed expectedOutput to null when datasetCase.expectedOutput is null', async () => {
    // Gap 14: null expectedOutput → truncation branch skipped → seed has null
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-16',
        datasetCaseId: 'case-no-output',
        metricScores: {
          a: { score: 0.2, reasoning: 'poor' },
        },
        ...scored({ input: 'q', expectedOutput: null }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    expect(result[0].expectedOutput).toBeNull();
  });
});

describe('loadFailureSeed — limit early-break', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('stops collecting once the limit is reached even when more failures exist', async () => {
    // Gap 15: provide 12 failing candidates with limit: 8 → exactly 8 returned
    // All have unique caseIds and scores below 0.6 so they all qualify
    const candidates = Array.from({ length: 12 }, (_, i) => ({
      id: `r-${i}`,
      datasetCaseId: `case-${i}`,
      metricScores: { a: { score: 0.2, reasoning: `fail ${i}` } },
      ...scored({ input: `q${i}`, expectedOutput: `a${i}` }),
    }));
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue(candidates as never);

    const result = await loadFailureSeed({
      agentId: 'a-1',
      userId: 'u-1',
      datasetWhere: VISIBLE,
      limit: 8,
    });

    // Exactly the limit — NOT 12
    expect(result).toHaveLength(8);
  });
});

describe('loadFailureSeed — candidates query throws', () => {
  it('falls back to [] when the candidates (case-result) query throws', async () => {
    // Gap 16: second query throws → falls back to []
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockRejectedValue(
      new Error('candidates db error')
    );

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toEqual([]);
  });
});

describe('loadFailureSeed — stringifyInput variants', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('JSON-stringifies an object input', async () => {
    // Gap 17: object input → JSON.stringify
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-18',
        datasetCaseId: 'case-obj',
        metricScores: { a: { score: 0.2, reasoning: 'bad' } },
        ...scored({ input: { q: 'hello' }, expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    // The code transforms the object to JSON — assert the transformation, not just presence
    expect(result[0].input).toBe('{"q":"hello"}');
  });

  it('converts null input to empty string', async () => {
    // Gap 18: null input → ''
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-19',
        datasetCaseId: 'case-null-input',
        metricScores: { a: { score: 0.2, reasoning: 'bad' } },
        ...scored({ input: null, expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    expect(result[0].input).toBe('');
  });

  it('converts undefined input to empty string', async () => {
    // Gap 19: undefined input → ''
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-20',
        datasetCaseId: 'case-undef-input',
        metricScores: { a: { score: 0.2, reasoning: 'bad' } },
        ...scored({ input: undefined, expectedOutput: 'a' }),
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toHaveLength(1);
    expect(result[0].input).toBe('');
  });
});

describe('loadFailureSeed — error handling', () => {
  it('falls back to [] when the runs query throws', async () => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockRejectedValue(new Error('db down'));

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });
    expect(result).toEqual([]);
  });
});

describe('loadFailureSeed — cross-user isolation', () => {
  it('scopes the past-runs query to the caller userId so admin B cannot pull admin A runs', async () => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([] as never);

    await loadFailureSeed({ agentId: 'shared-agent', userId: 'caller-id', datasetWhere: VISIBLE });

    const args = vi.mocked(prisma.aiEvaluationRun.findMany).mock.calls[0][0];
    expect(args?.where).toMatchObject({
      agentId: 'shared-agent',
      userId: 'caller-id',
      subjectKind: 'agent',
      status: 'completed',
    });
  });
});

describe('loadFailureSeed — the case as it was scored (#1249)', () => {
  beforeEach(() => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([{ id: 'run-1' }] as never);
  });

  it('seeds from the copy the result was scored against, not the case as edited since', async () => {
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-edited',
        datasetCaseId: 'case-edited',
        metricScores: { a: { score: 0.1, reasoning: 'wrong refund window' } },
        // The live case was edited after the run…
        datasetCase: { input: 'edited question', expectedOutput: 'edited answer' },
        // …and the result kept what it was scored against.
        scoredCase: {
          input: 'original question',
          expectedOutput: 'original answer',
          metadata: null,
          referenceCitations: null,
        },
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });

    expect(result).toHaveLength(1);
    expect(result[0].input).toBe('original question');
    expect(result[0].expectedOutput).toBe('original answer');
  });

  it('leaves out a result whose scored copy was not kept, rather than pairing its score with the current case', async () => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([
      { id: 'run-1', datasetContentHash: 'hash-at-queue' },
    ] as never);
    // The dataset has been edited since that run was queued.
    vi.mocked(prisma.aiDataset.findMany).mockResolvedValue([
      { id: 'ds-1', contentHash: 'hash-after-edit' },
    ] as never);
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-legacy',
        runId: 'run-1',
        datasetCaseId: 'case-legacy',
        metricScores: { a: { score: 0.1 } },
        datasetCase: { input: 'maybe edited since', expectedOutput: null },
        scoredCase: null,
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });

    expect(result).toEqual([]);
    // Left out by the rule, not by a failed read falling back to no seeds.
    expect(prisma.aiDataset.findMany).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('seeds from a result with no copy while its dataset is unchanged since the run', async () => {
    vi.mocked(prisma.aiEvaluationRun.findMany).mockResolvedValue([
      { id: 'run-1', datasetContentHash: 'hash-at-queue' },
    ] as never);
    vi.mocked(prisma.aiDataset.findMany).mockResolvedValue([
      { id: 'ds-1', contentHash: 'hash-at-queue' },
    ] as never);
    vi.mocked(prisma.aiEvaluationCaseResult.findMany).mockResolvedValue([
      {
        id: 'r-legacy',
        runId: 'run-1',
        datasetCaseId: 'case-legacy',
        metricScores: { a: { score: 0.1 } },
        datasetCase: { input: 'unchanged question', expectedOutput: null },
        scoredCase: null,
      },
    ] as never);

    const result = await loadFailureSeed({ agentId: 'a-1', userId: 'u-1', datasetWhere: VISIBLE });

    expect(result.map((f) => f.input)).toEqual(['unchanged question']);
  });
});
