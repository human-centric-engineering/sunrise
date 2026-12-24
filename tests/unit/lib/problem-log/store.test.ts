/**
 * Writing an entry: whose it is, what it holds, and how many an org may have.
 * The real registry, tenancy context and session principal; the table, the
 * session and the host lookup are doubles.
 *
 * @see lib/problem-log/store.ts
 */

import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { app, env, logger, getSession, requestOrgOf, enterSessionOrg, db } = vi.hoisted(() => ({
  app: { init: (): void => {} },
  env: { TENANCY_MODE: 'multi' },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  getSession: vi.fn(),
  requestOrgOf: vi.fn(),
  enterSessionOrg: vi.fn(),
  db: { prisma: {} },
}));
vi.mock('@/lib/app/problem-log', () => ({ initAppProblemLog: () => app.init() }));
vi.mock('@/lib/env', () => ({ env }));
vi.mock('@/lib/logging', () => ({ logger }));
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession } } }));
vi.mock('@/lib/tenancy/request-org', () => ({ requestOrgOf }));
vi.mock('@/lib/tenancy/entry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  enterSessionOrg,
}));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db.prisma;
  },
}));

import type { PendingProblem } from '@/lib/problem-log/capture';
import {
  __resetProblemRegistryForTests,
  configureProblemLog,
  registerProblemArea,
} from '@/lib/problem-log/registry';
import { __resetProblemStoreForTests, storeProblem } from '@/lib/problem-log/store';
import { getTenantContext } from '@/lib/tenancy/context';
import { HostLookupError } from '@/lib/tenancy/host-routing';
import { createProblemStore, problemRow } from '@/tests/helpers/problem-store';

let store: ReturnType<typeof createProblemStore>;
/** The org each write ran in, which is what row isolation goes by. */
let writtenIn: (string | null | undefined)[];

function pending(over: Partial<PendingProblem> = {}): PendingProblem {
  return { reference: 'K7QM-3XTP', at: new Date(), orgId: 'org-a', ...over };
}

function signedIn(orgId: string | null): void {
  getSession.mockResolvedValue({ user: { id: 'user-1', role: 'USER' }, session: {} });
  enterSessionOrg.mockResolvedValue(
    orgId ? { orgId, role: 'MEMBER', source: 'session' } : { refused: 'no-org' }
  );
}

function missingReference(): Error {
  return new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
    code: 'P2003',
    clientVersion: 'test',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  env.TENANCY_MODE = 'multi';
  app.init = () => {
    registerProblemArea({
      key: 'exports',
      label: 'Exports',
      codes: { EXPORT_FAILED: 'An export could not be finished.' },
      relatedKinds: ['export'],
    });
    configureProblemLog({ maxPerHour: 3 });
  };
  __resetProblemRegistryForTests();
  __resetProblemStoreForTests();
  store = createProblemStore();
  writtenIn = [];
  const $transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    writtenIn.push(getTenantContext()?.orgId);
    return fn(db.prisma);
  });
  db.prisma = { orgProblem: store.orgProblem, $transaction };
  getSession.mockResolvedValue(null);
  requestOrgOf.mockResolvedValue(null);
});

describe('what an entry holds', () => {
  it('is the org, the reference, the code, who, when and what it was about', async () => {
    const at = new Date(Date.now() - 1_000);
    await storeProblem(
      pending({
        at,
        userId: 'user-1',
        requestId: 'req_1:a-B',
        problem: { code: 'EXPORT_FAILED', related: { kind: 'export', id: 'e1' } },
      }),
      null
    );
    expect(store.rows).toEqual([
      {
        id: 'p1',
        orgId: 'org-a',
        reference: 'K7QM-3XTP',
        area: 'exports',
        code: 'EXPORT_FAILED',
        userId: 'user-1',
        relatedKind: 'export',
        relatedId: 'e1',
        requestId: 'req_1:a-B',
        createdAt: at,
      },
    ]);
    expect(writtenIn).toEqual(['org-a']);
  });

  it('is never a caller’s own words', async () => {
    await storeProblem(
      pending({
        requestId: 'words a caller sent',
        errorCode: 'words on the error',
        responseCode: 'words in the answer',
        problem: { code: 'words in the call', related: { kind: 'words', id: 'more words' } },
      }),
      null
    );
    expect(JSON.stringify(store.rows)).not.toContain('words');
    expect(store.rows[0]).toMatchObject({ area: 'requests', code: 'REQUEST_FAILED' });
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('takes the app’s code from the error that was thrown', async () => {
    await storeProblem(pending({ errorCode: 'EXPORT_FAILED' }), null);
    expect(store.rows[0]).toMatchObject({ area: 'exports', code: 'EXPORT_FAILED' });
  });
});

describe('whose entry it is', () => {
  const sessionHeaders = { cookie: 'session=1', 'x-many': ['a', 'b'], missing: undefined };

  it('is nobody’s with no org at multi, and the install org’s at single', async () => {
    expect(await storeProblem(pending({ orgId: null }), null)).toBeNull();
    expect(store.rows).toEqual([]);

    env.TENANCY_MODE = 'single';
    await storeProblem(pending({ orgId: null, userId: 'user-1' }), null);
    expect(store.rows).toMatchObject([{ orgId: 'install', userId: 'user-1' }]);
  });

  it('comes from the session where no guard ran, as a guard would enter it', async () => {
    signedIn('org-b');
    requestOrgOf.mockResolvedValue('org-b');
    await storeProblem(pending({ orgId: null, sessionHeaders }), null);
    expect(store.rows).toMatchObject([{ orgId: 'org-b', userId: 'user-1' }]);

    const [{ headers, query }] = getSession.mock.calls[0] as [
      { headers: Headers; query: { disableRefresh: boolean } },
    ];
    expect(headers.get('cookie')).toBe('session=1');
    expect(headers.has('missing')).toBe(false);
    // Reading whose failure it was must not lengthen their session.
    expect(query.disableRefresh).toBe(true);
    expect(enterSessionOrg.mock.calls[0]?.[2]).toBe('org-b');
  });

  it('is nobody’s when the session may not enter the org, or the host names none', async () => {
    signedIn(null);
    expect(await storeProblem(pending({ orgId: null, sessionHeaders }), null)).toBeNull();
    signedIn('org-b');
    requestOrgOf.mockRejectedValue(new Error('unknown host'));
    expect(await storeProblem(pending({ orgId: null, sessionHeaders }), null)).toBeNull();
    expect(store.rows).toEqual([]);
  });

  it('is as if signed out when the session cannot be read, whatever was sent', async () => {
    getSession.mockRejectedValue(new SyntaxError('Unexpected token in the secret cookie'));
    const problem = pending({ orgId: null, sessionHeaders });
    await expect(storeProblem(problem, null)).resolves.toBeNull();
    // The log says an entry may be missing, and does not quote the cookie.
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0]?.[1]).toEqual({
      reference: problem.reference,
      errorName: 'SyntaxError',
    });

    env.TENANCY_MODE = 'single';
    await storeProblem(problem, null);
    expect(store.rows).toMatchObject([{ orgId: 'install', userId: null }]);
    await expect(storeProblem({ ...problem, sessionRequired: true }, null)).resolves.toBeNull();
  });

  it('has one line a half minute for sessions that cannot be read, however many', async () => {
    vi.useFakeTimers();
    try {
      getSession.mockRejectedValue(new Error('damaged'));
      const problem = pending({ orgId: null, sessionHeaders });
      for (let i = 0; i < 20; i += 1) await storeProblem(problem, null);
      expect(logger.warn).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(30_000);
      await storeProblem(problem, null);
      expect(logger.warn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is said to be missing when the host could not be looked up, not when it names no org', async () => {
    signedIn('org-b');
    const problem = pending({ orgId: null, sessionHeaders });
    requestOrgOf.mockRejectedValueOnce(new Error('unknown host'));
    expect(await storeProblem(problem, null)).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
    requestOrgOf.mockRejectedValueOnce(new HostLookupError('b.x.test', 'timeout'));
    expect(await storeProblem(problem, null)).toBeNull();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('comes from the headers that can be read, past one that cannot', async () => {
    signedIn('org-b');
    await storeProblem(
      pending({ orgId: null, sessionHeaders: { ':authority': 'x.test', ...sessionHeaders } }),
      null
    );
    expect(store.rows).toMatchObject([{ orgId: 'org-b', userId: 'user-1' }]);
  });

  it('is settled before the table is touched, which then may be refused', async () => {
    const mayWrite = vi.fn(() => false);
    await expect(storeProblem(pending(), null, mayWrite)).resolves.toBeNull();
    store.rows.push(problemRow({ id: 'p1', orgId: 'org-a', reference: '2222-2222' }));
    await storeProblem(pending(), { id: 'p1', orgId: 'org-a' }, mayWrite);
    expect(mayWrite).toHaveBeenCalledTimes(2);
    expect(writtenIn).toEqual([]);
    expect(store.rows[0].reference).toBe('2222-2222');
  });

  it('is the org the error was thrown in, not the visitor’s own, and not theirs by name', async () => {
    signedIn('org-b');
    const problem = pending({ orgId: null, sessionHeaders, userId: 'staff' });
    await storeProblem({ ...problem, thrownIn: 'org-a' }, null);
    expect(store.rows).toMatchObject([{ orgId: 'org-a', userId: null }]);
    expect(writtenIn).toEqual(['org-a']);

    // Their own org: then it is theirs. And with no session it is still the org's.
    await storeProblem({ ...problem, thrownIn: 'org-b' }, null);
    await storeProblem(pending({ orgId: null, thrownIn: 'org-a' }), null);
    expect(store.rows.slice(1)).toMatchObject([
      { orgId: 'org-b', userId: 'user-1' },
      { orgId: 'org-a', userId: null },
    ]);
  });

  it('is nobody’s when the error came out of an org and it cannot be told which', async () => {
    signedIn('org-b');
    const problem = pending({ orgId: null, sessionHeaders, thrownIn: null });
    expect(await storeProblem(problem, null)).toBeNull();
    env.TENANCY_MODE = 'single';
    expect(await storeProblem(pending({ orgId: null, thrownIn: null }), null)).not.toBeNull();
    expect(store.rows).toMatchObject([{ orgId: 'install' }]);
  });

  it('never asks the session when a guard already entered an org', async () => {
    signedIn('org-b');
    await storeProblem(pending({ orgId: 'org-a', sessionHeaders }), null);
    expect(getSession).not.toHaveBeenCalled();
    expect(store.rows[0].orgId).toBe('org-a');
  });

  it('at single, is a page’s with nobody signed in, but not a browser report’s', async () => {
    env.TENANCY_MODE = 'single';
    const headers = new Headers();
    await storeProblem(pending({ orgId: null, sessionHeaders: headers }), null);
    expect(store.rows).toMatchObject([{ orgId: 'install', userId: null }]);
    expect(
      await storeProblem(
        pending({ orgId: null, sessionHeaders: headers, sessionRequired: true }),
        null
      )
    ).toBeNull();
    expect(store.rows).toHaveLength(1);
  });
});

describe('the hourly limit', () => {
  it('stops an org at its limit, says so once, and leaves the others alone', async () => {
    for (let i = 0; i < 6; i += 1) await storeProblem(pending(), null);
    expect(store.rows).toHaveLength(3);
    expect(logger.warn).toHaveBeenCalledOnce();
    // Full, it is not asked about again: three stored, one refused by a count.
    expect(writtenIn).toHaveLength(4);

    await storeProblem(pending({ orgId: 'org-b' }), null);
    expect(store.rows.filter((row) => row.orgId === 'org-b')).toHaveLength(1);
  });

  it('leaves browser crashes a quarter, so they cannot crowd out the server’s failures', async () => {
    app.init = () => configureProblemLog({ maxPerHour: 8 });
    __resetProblemRegistryForTests();
    const crash = pending({ problem: { code: 'BROWSER_CRASHED' } });
    for (let i = 0; i < 6; i += 1) await storeProblem(crash, null);
    expect(store.rows).toHaveLength(2);
    // Two stored, one refused by a count, and then not asked about again.
    expect(writtenIn).toHaveLength(3);
    expect(logger.warn).toHaveBeenCalledOnce();

    for (let i = 0; i < 8; i += 1) await storeProblem(pending(), null);
    expect(store.rows.filter((row) => row.code === 'REQUEST_FAILED')).toHaveLength(6);
    await storeProblem({ ...crash, orgId: 'org-b' }, null);
    expect(store.rows.at(-1)).toMatchObject({ orgId: 'org-b', code: 'BROWSER_CRASHED' });
  });

  it('always leaves room for one browser crash', async () => {
    app.init = () => configureProblemLog({ maxPerHour: 1 });
    __resetProblemRegistryForTests();
    await storeProblem(pending({ problem: { code: 'BROWSER_CRASHED' } }), null);
    expect(store.rows).toHaveLength(1);
  });

  it('counts what other servers wrote, and only the last hour', async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    store.rows.push(
      ...[0.5, 0.6, 1.1, 2, 3].map((hours, i) =>
        problemRow({ id: `old${i}`, orgId: 'org-a', createdAt: hoursAgo(hours) })
      )
    );
    expect(await storeProblem(pending(), null)).not.toBeNull();
    expect(await storeProblem(pending(), null)).toBeNull();
  });

  it('lets an org in again once there is room', async () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 4; i += 1) await storeProblem(pending({ at: new Date() }), null);
      vi.advanceTimersByTime(3_600_001);
      expect(await storeProblem(pending({ at: new Date() }), null)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an entry the failure already has', () => {
  it('takes the reference the person was shown, and what was not known before', async () => {
    signedIn('org-a');
    store.rows.push(problemRow({ id: 'p1', orgId: 'org-a', reference: '2222-2222' }));
    const earlier = { id: 'p1', orgId: 'org-a' };
    await storeProblem(
      pending({ orgId: null, sessionHeaders: {}, problem: { code: 'PAGE_FAILED' } }),
      earlier
    );
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      reference: 'K7QM-3XTP',
      area: 'pages',
      code: 'PAGE_FAILED',
      userId: 'user-1',
    });
  });

  it('keeps a code that said more, and a person already named', async () => {
    signedIn('org-a');
    store.rows.push(
      problemRow({ id: 'p1', orgId: 'org-a', area: 'exports', code: 'EXPORT_FAILED', userId: 'u0' })
    );
    await storeProblem(pending({ sessionHeaders: {}, problem: { code: 'PAGE_FAILED' } }), {
      id: 'p1',
      orgId: 'org-a',
    });
    expect(store.rows[0]).toMatchObject({ area: 'exports', code: 'EXPORT_FAILED', userId: 'u0' });
  });
});

describe('a person or an org erased by the request that failed', () => {
  it('keeps the entry without the person', async () => {
    const create = vi.spyOn(store.orgProblem, 'create').mockRejectedValueOnce(missingReference());
    await storeProblem(pending({ userId: 'gone' }), null);
    expect(create).toHaveBeenCalledTimes(2);
    expect(store.rows).toMatchObject([{ userId: null }]);
  });

  it('stores nothing for an org that is gone, and is no outage', async () => {
    vi.spyOn(store.orgProblem, 'create').mockRejectedValue(missingReference());
    await expect(storeProblem(pending({ userId: 'gone' }), null)).resolves.toBeNull();
    await expect(storeProblem(pending(), null)).resolves.toBeNull();
  });

  it('lets any other error out, for the capture to pause on', async () => {
    vi.spyOn(store.orgProblem, 'create').mockRejectedValue(new Error('down'));
    await expect(storeProblem(pending(), null)).rejects.toThrow('down');
    vi.spyOn(store.orgProblem, 'create')
      .mockRejectedValueOnce(missingReference())
      .mockRejectedValueOnce(new Error('down'));
    await expect(storeProblem(pending({ userId: 'gone' }), null)).rejects.toThrow('down');
  });
});
