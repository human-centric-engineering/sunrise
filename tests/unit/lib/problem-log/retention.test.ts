/**
 * @see lib/problem-log/retention.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { app, logger, db } = vi.hoisted(() => ({
  app: { init: (): void => {} },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  db: { prisma: {} },
}));
vi.mock('@/lib/app/problem-log', () => ({ initAppProblemLog: () => app.init() }));
vi.mock('@/lib/logging', () => ({ logger }));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db.prisma;
  },
}));

import { __resetProblemRegistryForTests, configureProblemLog } from '@/lib/problem-log/registry';
import {
  PROBLEM_RETENTION_BATCH,
  PROBLEM_RETENTION_MAX_BATCHES,
  pruneProblems,
} from '@/lib/problem-log/retention';
import { createProblemStore, problemRow } from '@/tests/helpers/problem-store';

const NOW = new Date('2026-12-24T00:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
let store: ReturnType<typeof createProblemStore>;

beforeEach(() => {
  vi.clearAllMocks();
  app.init = () => {};
  __resetProblemRegistryForTests();
  store = createProblemStore();
  db.prisma = { orgProblem: store.orgProblem };
});

describe('pruneProblems', () => {
  const add = (...days: number[]) =>
    days.forEach((d) =>
      store.rows.push(problemRow({ id: `d${d}`, orgId: `org-${d}`, createdAt: daysAgo(d) }))
    );

  it('deletes every org’s entries past 90 days, and no others', async () => {
    add(1, 89, 90, 91, 400);
    expect(await pruneProblems(NOW)).toEqual({ deleted: 2 });
    expect(store.rows.map((row) => row.id)).toEqual(['d1', 'd89', 'd90']);
  });

  it('uses the period the app sets', async () => {
    app.init = () => configureProblemLog({ retentionDays: 7 });
    add(6, 8);
    expect(await pruneProblems(NOW)).toEqual({ deleted: 1 });
  });

  it('deletes nothing when the app’s init failed, and says so', async () => {
    app.init = () => {
      throw new Error('broken');
    };
    add(4000);
    expect(await pruneProblems(NOW)).toEqual({ deleted: 0 });
    expect(store.rows).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('retention period'));
  });

  it('works through a backlog a batch at a time, and stops', async () => {
    const limit = PROBLEM_RETENTION_BATCH * PROBLEM_RETENTION_MAX_BATCHES;
    const findMany = vi.fn(() =>
      Promise.resolve(Array.from({ length: PROBLEM_RETENTION_BATCH }, (_, i) => ({ id: `${i}` })))
    );
    const deleteMany = vi.fn(() => Promise.resolve({ count: PROBLEM_RETENTION_BATCH }));
    db.prisma = { orgProblem: { findMany, deleteMany } };
    expect(await pruneProblems(NOW)).toEqual({ deleted: limit });
    expect(deleteMany).toHaveBeenCalledTimes(PROBLEM_RETENTION_MAX_BATCHES);
  });
});
