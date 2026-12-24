/**
 * Capture: never throws, never waited for, bounded, and quiet in an outage.
 * Driven through `recordFailure()`, which is how every caller reaches it.
 *
 * @see lib/problem-log/capture.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { logger, after, storeProblem } = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  after: vi.fn(),
  storeProblem: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger }));
vi.mock('next/server', () => ({ after }));
vi.mock('@/lib/problem-log/store', () => ({ storeProblem }));

import { recordFailure } from '@/lib/errors/failure';
import { isErrorReference } from '@/lib/errors/reference';
import { runInRequestScope, setRequestOrg, setRequestUser } from '@/lib/logging/request-scope';
import {
  __resetProblemCaptureForTests,
  captureFailure,
  installProblemCapture,
  type PendingProblem,
  type StoredEntry,
} from '@/lib/problem-log/capture';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';

const REFERENCE = 'K7QM-3XTP';
type MayWrite = () => boolean;

/** What Prisma throws when there is no database to reach. */
function unreachable(): Error {
  return Object.assign(new Error('Can’t reach database server'), { code: 'P1001' });
}

/** A write that got as far as the table, and then did this. */
function atTheTable(then: () => Promise<StoredEntry | null>) {
  return (_problem: unknown, _earlier: unknown, mayWrite: MayWrite) => {
    mayWrite();
    return then();
  };
}

const request = new Request('http://x.test', { headers: { 'x-request-id': 'req-1' } });

function storedProblems(): PendingProblem[] {
  return storeProblem.mock.calls.map((call) => call[0] as PendingProblem);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  storeProblem.mockResolvedValue({ id: 'p1', orgId: 'org-a' });
  installProblemCapture();
});
afterEach(() => {
  __resetProblemCaptureForTests();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('what is captured', () => {
  it('is the org, the person and the time of the failure, not of the write', async () => {
    const at = new Date('2026-12-24T10:00:00Z');
    vi.setSystemTime(at);
    let reference = '';
    await runInRequestScope(request, async () => {
      setRequestUser('user-1');
      setRequestOrg('org-a');
      const fail = async () => {
        const error = Object.assign(new Error('secret words'), { code: 'EXPORT_FAILED' });
        reference = recordFailure('Failed', error, { responseCode: 'X', meta: { note: 'meta' } });
      };
      await runAsOrg('org-a', fail, { source: 'session' });
    });
    vi.setSystemTime(at.getTime() + 5_000);
    await settle();

    expect(storeProblem).toHaveBeenCalledOnce();
    expect(storedProblems()[0]).toMatchObject({
      reference,
      orgId: 'org-a',
      userId: 'user-1',
      requestId: 'req-1',
      errorCode: 'EXPORT_FAILED',
      responseCode: 'X',
      at,
    });
    // Neither the error, its words, nor what was logged beside it.
    expect(JSON.stringify(storedProblems()[0])).not.toMatch(/secret words|meta|Failed"/);
  });

  it('has no org when none is in context', async () => {
    recordFailure('Failed');
    await settle();
    expect(storedProblems()[0].orgId).toBeNull();
  });

  it('is one entry for one failure recorded twice', async () => {
    const error = new Error('boom');
    const first = recordFailure('caught', error, { request });
    expect(recordFailure('thrown on', error, { request })).toBe(first);
    await settle();
    expect(storeProblem).toHaveBeenCalledOnce();
  });

  it('hands the first entry on when the person is shown another reference', async () => {
    const entry: StoredEntry = { id: 'p1', orgId: 'org-a' };
    const error = new Error('boom');
    recordFailure('recorded by the page', error, { request });
    recordFailure('then thrown', error, { request, reference: 'K7QM-3XTP' });
    await settle();
    expect(storeProblem.mock.calls.map((call) => call[1] as unknown)).toEqual([null, entry]);
    expect(storedProblems()[1].reference).toBe('K7QM-3XTP');
  });

  it('is kept at last when it was first recorded where there was no org to keep it for', async () => {
    storeProblem.mockResolvedValueOnce(null);
    const error = new Error('boom');
    const problem = { code: 'EXPORT_FAILED', related: { kind: 'export', id: 'e1' } };
    const reference = recordFailure('caught', error, { request, problem });
    await runAsOrg('org-a', async () => {
      const again = { request, problem: { code: 'REQUEST_FAILED' } };
      expect(recordFailure('thrown on', error, again)).toBe(reference);
      // Whichever is first to be kept is the last.
      expect(recordFailure('and on', error, again)).toBe(reference);
    });
    await settle();
    expect(logger.error).toHaveBeenCalledOnce();
    expect(storeProblem).toHaveBeenCalledTimes(2);
    // Under the first reference, with what was said nearest the failure.
    expect(storedProblems()[1]).toMatchObject({ reference, orgId: 'org-a', problem });
    expect(storeProblem.mock.calls[1]?.[1]).toBeNull();
  });

  it('says which org the error was thrown in, once it is out of it', async () => {
    const thrown = async (error: unknown, orgId: string) => {
      const escaped = runAsOrg(orgId, () => Promise.reject(error as Error));
      // The very same value comes out.
      await expect(escaped.catch((e: unknown) => e === error)).resolves.toBe(true);
    };
    const last = async (error: unknown, from: Request = request) => {
      recordFailure('Failed', error, { request: from });
      await settle();
      return storedProblems().at(-1)?.thrownIn;
    };
    const plain = new Error('a');
    await thrown(plain, 'org-a');
    expect(await last(plain)).toBe('org-a');
    expect(await last(new Error('wrapped', { cause: plain }))).toBe('org-a');
    // Kept by a module and thrown to the next person, who was in no org.
    expect(
      await last(plain, new Request('http://x.test', { headers: { 'x-request-id': '2' } }))
    ).toBe(null);

    // However often that later request records it, and in whatever it wraps it.
    const later = new Request('http://x.test', { headers: { 'x-request-id': '3' } });
    expect(await last(plain, later)).toBeNull();
    expect(await last(plain, later)).toBeNull();
    expect(await last(new Error('wrapped again', { cause: plain }), later)).toBeNull();

    // The same when the first request recorded only what it was wrapped in.
    const inner = new Error('e');
    await thrown(inner, 'org-a');
    expect(await last(new Error('first', { cause: inner }))).toBe('org-a');
    expect(await last(new Error('second', { cause: inner }), later)).toBeNull();

    const shared = new Error('b');
    await thrown(shared, 'org-a');
    await thrown(shared, 'org-b');
    expect(await last(shared)).toBeNull();

    const nested = new Error('c');
    await runAsOrg('org-a', () => thrown(nested, 'org-b').then(() => Promise.reject(nested))).catch(
      () => undefined
    );
    expect(await last(nested)).toBe('org-a');

    const viaSystem = new Error('d');
    await runAsSystem('test', () => thrown(viaSystem, 'org-b'));
    expect(await last(viaSystem)).toBe('org-b');

    await thrown('a string', 'org-a');
    expect(await last('a string')).toBeUndefined();
    const awkward = Object.defineProperty({}, 'cause', {
      get: () => {
        throw new Error('no');
      },
    });
    expect(await last(awkward)).toBeUndefined();
    expect(await last(new Error('never in an org'))).toBeUndefined();
  });

  it('is nothing for a reference that is not one', async () => {
    recordFailure('Failed', undefined, { reference: 'words a caller sent' });
    await settle();
    expect(storeProblem).not.toHaveBeenCalled();
  });
});

describe('the caller', () => {
  it('has its reference before the write starts, and never waits for it', async () => {
    storeProblem.mockReturnValue(new Promise(() => {}));
    expect(isErrorReference(recordFailure('Failed'))).toBe(true);
    expect(storeProblem).not.toHaveBeenCalled();
    await settle();
    expect(storeProblem).toHaveBeenCalledOnce();
  });

  it('gets a reference, and the log its line, when the write fails', async () => {
    storeProblem.mockRejectedValue(new Error('database is down'));
    const error = new Error('boom');
    const reference = recordFailure('Failed', error);
    await settle();
    expect(isErrorReference(reference)).toBe(true);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Failed', error, { reference });
    // A warning, never a failure of its own, which would be captured in turn.
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(storeProblem).toHaveBeenCalledOnce();
  });

  it('gets a reference when the capture itself throws', () => {
    (globalThis as { sunriseCaptureFailure?: unknown }).sunriseCaptureFailure = () => {
      throw new Error('broken');
    };
    expect(isErrorReference(recordFailure('Failed'))).toBe(true);
  });

  it('keeps a serverless function alive for the write, and does without where it cannot', async () => {
    recordFailure('Failed');
    expect(after).toHaveBeenCalledExactlyOnceWith(expect.any(Promise));

    after.mockImplementation(() => {
      throw new Error('`after` was called outside a request scope');
    });
    recordFailure('Failed in a job');
    await settle();
    expect(storeProblem).toHaveBeenCalledTimes(2);
  });
});

describe('an outage', () => {
  it('writes two at a time, and drops what a hundred waiting cannot hold', async () => {
    const finish: (() => void)[] = [];
    storeProblem.mockImplementation(
      () => new Promise((resolve) => finish.push(() => resolve(null)))
    );
    for (let i = 0; i < 300; i += 1) recordFailure('Failed');
    await settle();
    expect(storeProblem).toHaveBeenCalledTimes(2);

    while (finish.length > 0) {
      finish.shift()?.();
      await settle();
    }
    expect(storeProblem).toHaveBeenCalledTimes(102);
    expect(logger.error).toHaveBeenCalledTimes(300);
  });

  it('stores nothing for half a minute after a failure, then tries again', async () => {
    storeProblem.mockImplementationOnce(atTheTable(() => Promise.reject(unreachable())));
    recordFailure('first');
    await settle();
    recordFailure('second');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(storeProblem).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1_000);
    recordFailure('third');
    await settle();
    expect(storeProblem).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'what the driver says in words of its own',
      new Error('called from: x\n\nConnection terminated unexpectedly'),
    ],
    [
      'a refusal from both addresses of a host, which has no message',
      Object.assign(new AggregateError([new Error('::1'), new Error('127.0.0.1')]), {
        code: 'ECONNREFUSED',
      }),
    ],
    [
      'a server shutting down, as Prisma reports it',
      Object.assign(new Error('Database error. Code: `57P01`. Message: `terminating`'), {
        code: 'P2039',
      }),
    ],
    [
      'a server shutting down, as the driver does',
      Object.assign(new Error('terminating'), { code: '57P01' }),
    ],
  ])('is also %s', async (_name, error) => {
    storeProblem.mockImplementationOnce(atTheTable(() => Promise.reject(error)));
    recordFailure('first');
    await settle();
    recordFailure('second');
    await settle();
    expect(storeProblem).toHaveBeenCalledOnce();
  });

  it('gives up on a database that hangs, and never holds more than two connections to it', async () => {
    storeProblem.mockImplementation(atTheTable(() => new Promise(() => {})));
    const handles = [1, 2, 3].map(() => captureFailure({ reference: 'K7QM-3XTP' }));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(Promise.all(handles.map(async (h) => h?.stored))).resolves.toEqual([
      null,
      null,
      null,
    ]);
    // The one that waited was dropped, and then the pause.
    expect(logger.warn.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringContaining('not keeping up'),
      expect.stringContaining('did not answer'),
    ]);

    // The pause is over and both are still stuck: a new one waits, then goes.
    await vi.advanceTimersByTimeAsync(30_000);
    const later = captureFailure({ reference: 'K7QM-3XTP' });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(later?.stored).resolves.toBeNull();
    expect(storeProblem).toHaveBeenCalledTimes(2);
  });
});

describe('one entry that goes wrong', () => {
  it.each([
    ['an error of its own', () => Promise.reject(new Error('Value too long for column'))],
    [
      'code that mentions a connection, in an error that does not',
      () => Promise.reject(new Error('→ 12 // connection terminated\nUnknown argument')),
    ],
    ['something that is no error', vi.fn().mockRejectedValue('words')],
    ['nothing at all', vi.fn().mockRejectedValue(null)],
  ])('costs that entry only: %s', async (_name, outcome) => {
    storeProblem.mockImplementationOnce(atTheTable(outcome));
    recordFailure('first');
    recordFailure('second');
    await settle();
    recordFailure('third');
    await settle();
    expect(storeProblem).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('does not stop the others when it never got as far as the table', async () => {
    // A session or host lookup that hangs, which a caller's headers may cause.
    let mayWrite: MayWrite | undefined;
    storeProblem.mockImplementationOnce((_problem, _earlier, ask: MayWrite) => {
      mayWrite = ask;
      return new Promise(() => {});
    });
    const stuck = captureFailure({ reference: REFERENCE });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(stuck?.stored).resolves.toBeNull();
    recordFailure('second');
    await settle();
    expect(storeProblem).toHaveBeenCalledTimes(2);
    // Given up on, it may no longer write: its failure may be stored again by now.
    expect(mayWrite?.()).toBe(false);
  });
});

describe('a queue that is slow', () => {
  it('drops what waited ten seconds and stores the rest, with no pause', async () => {
    // Each write takes four seconds, which is slow and not an outage.
    storeProblem.mockImplementation(
      atTheTable(() => new Promise((resolve) => setTimeout(() => resolve(null), 4_000)))
    );
    for (let i = 0; i < 20; i += 1) recordFailure('Failed');
    await vi.advanceTimersByTimeAsync(60_000);
    // Two at once, begun at 0, 4 and 8 seconds. Those begun at 8 still had their time.
    expect(storeProblem).toHaveBeenCalledTimes(6);
    // Fourteen were dropped, and one line says so.
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('not keeping up'), {
      reference: expect.any(String) as string,
    });

    recordFailure('later');
    await settle();
    expect(storeProblem).toHaveBeenCalledTimes(7);
  });

  it('says that entries are dropped while two calls never return, every half minute', async () => {
    // Never got to the table, so there is no pause and no line about one.
    storeProblem.mockReturnValue(new Promise(() => {}));
    captureFailure({ reference: REFERENCE });
    captureFailure({ reference: REFERENCE });
    await vi.advanceTimersByTimeAsync(10_000);
    logger.warn.mockClear();

    for (let i = 0; i < 4; i += 1) {
      recordFailure('Failed');
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(storeProblem).toHaveBeenCalledTimes(2);
  });

  it('says so when there is no room to wait', async () => {
    storeProblem.mockReturnValue(new Promise(() => {}));
    for (let i = 0; i < 102; i += 1) recordFailure('Failed');
    await settle();
    expect(logger.warn).not.toHaveBeenCalled();
    recordFailure('One too many');
    recordFailure('And another');
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('gives a write its full time however long it waited', async () => {
    storeProblem.mockImplementation(
      atTheTable(
        () => new Promise((resolve) => setTimeout(() => resolve({ id: 'p', orgId: 'o' }), 7_000))
      )
    );
    const handles = [1, 2, 3].map(() => captureFailure({ reference: REFERENCE }));
    await vi.advanceTimersByTimeAsync(14_000);
    await expect(handles[2]?.stored).resolves.toEqual({ id: 'p', orgId: 'o' });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

it('is off until a server turns it on', async () => {
  __resetProblemCaptureForTests();
  recordFailure('Failed');
  await settle();
  expect(storeProblem).not.toHaveBeenCalled();
});
