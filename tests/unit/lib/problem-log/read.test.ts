/**
 * Reading the log: an org's own entries only, and staff's lookup across orgs.
 *
 * @see lib/problem-log/read.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { env, db } = vi.hoisted(() => ({
  env: { TENANCY_MODE: 'multi' },
  db: { prisma: {} },
}));
vi.mock('@/lib/env', () => ({ env }));
vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db.prisma;
  },
}));

import { findProblemsByReference, listProblems } from '@/lib/problem-log/read';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { createProblemStore, problemRow } from '@/tests/helpers/problem-store';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 10, minute));
const all = { page: 1, limit: 50 };
let store: ReturnType<typeof createProblemStore>;

const listIn = (orgId: string, options: Partial<Parameters<typeof listProblems>[0]> = {}) =>
  runAsOrg(orgId, () => listProblems({ ...all, ...options }));

beforeEach(() => {
  env.TENANCY_MODE = 'multi';
  store = createProblemStore();
  store.names.u1 = 'Ada';
  db.prisma = { orgProblem: store.orgProblem };
  store.rows.push(
    problemRow({ id: 'a1', orgId: 'org-a', userId: 'u1', requestId: 'req-a1', createdAt: at(1) }),
    problemRow({
      id: 'a2',
      orgId: 'org-a',
      area: 'chat',
      code: 'CHAT_FAILED',
      reference: '2222-2222',
      relatedKind: 'conversation',
      relatedId: 'c1',
      createdAt: at(2),
    }),
    problemRow({ id: 'b1', orgId: 'org-b', requestId: 'req-b1', createdAt: at(3) })
  );
});

describe('an org’s own list', () => {
  it('is its entries only, newest first, in words, without the request id', async () => {
    const { problems, total } = await listIn('org-a');
    expect(total).toBe(2);
    expect(problems).toEqual([
      {
        id: 'a2',
        reference: '2222-2222',
        area: { key: 'chat', label: 'Chat' },
        code: 'CHAT_FAILED',
        message: 'A chat reply could not be finished.',
        createdAt: at(2),
        person: null,
        related: { kind: 'conversation', id: 'c1' },
      },
      {
        id: 'a1',
        reference: 'K7QM-3XTP',
        area: { key: 'requests', label: 'Requests' },
        code: 'REQUEST_FAILED',
        message: 'Something went wrong while handling a request.',
        createdAt: at(1),
        person: { id: 'u1', name: 'Ada' },
        related: null,
      },
    ]);
  });

  it('is bounded to the org at single too, where no policy is on', async () => {
    env.TENANCY_MODE = 'single';
    const { problems } = await listProblems(all);
    expect(problems).toEqual([]);
  });

  it('narrows by each filter, and never past the org', async () => {
    const ids = async (options: Partial<Parameters<typeof listProblems>[0]>) =>
      (await listIn('org-a', options)).problems.map((problem) => problem.id);
    expect(await ids({ area: 'chat' })).toEqual(['a2']);
    expect(await ids({ code: 'REQUEST_FAILED' })).toEqual(['a1']);
    expect(await ids({ userId: 'u1' })).toEqual(['a1']);
    // org-b has one under this reference as well.
    expect(await ids({ reference: 'K7QM-3XTP' })).toEqual(['a1']);
    expect(await ids({ from: at(2) })).toEqual(['a2']);
    expect(await ids({ to: at(2) })).toEqual(['a1']);
  });

  it('is paged', async () => {
    const { problems, total } = await listIn('org-a', { page: 2, limit: 1 });
    expect(problems.map((problem) => problem.id)).toEqual(['a1']);
    expect(total).toBe(2);
  });

  it('is refused outside an org, and to the system scope', async () => {
    await expect(listProblems(all)).rejects.toThrow();
    await expect(runAsSystem('test', () => listProblems(all))).rejects.toThrow('No org');
  });

  it('still reads an entry whose code the app no longer registers', async () => {
    store.rows.push(
      problemRow({ id: 'a3', orgId: 'org-a', area: 'gone', code: 'GONE', createdAt: at(9) })
    );
    expect((await listIn('org-a')).problems[0]).toMatchObject({
      area: { key: 'gone', label: 'gone' },
      message: 'Something went wrong.',
    });
  });
});

it('staff find every entry under a reference, with its org, time and request id', async () => {
  const { problems, total } = await findProblemsByReference({ reference: 'K7QM-3XTP', ...all });
  expect(total).toBe(2);
  expect(problems.map(({ org, createdAt, requestId }) => [org.id, createdAt, requestId])).toEqual([
    ['org-b', at(3), 'req-b1'],
    ['org-a', at(1), 'req-a1'],
  ]);
});
