// @vitest-environment node
/**
 * Tests: the document worker pool (§129 t-1261), `lib/privacy/media/documents.ts`.
 *
 * Real child processes throughout: stand-in workers from
 * `tests/fixtures/privacy/document-workers/` that never return, throw, run out
 * of memory, crash, cannot start, or take a known time; and the real worker
 * over files generated in code. A process that is meant to be gone is checked
 * gone with `process.kill(pid, 0)`, not inferred from the result.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DOCUMENT_WORKER_RECYCLE_MB,
  DocumentReadFailedError,
  MAX_DOCUMENT_WORKERS,
  closeDocumentWorkers,
  documentWorkerCount,
  documentWorkerPids,
  readDocumentInWorker,
  setDocumentWorkerEntryForTests,
} from '@/lib/privacy/media/documents';
import { makeDocx, makePdf } from '@/tests/helpers/attachment-files';

const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures', 'privacy', 'document-workers');
const standIn = (name: string) => path.join(FIXTURES, name);

const SLOW = 30_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wait until `pid` has gone, up to `ms`; true if it went. */
async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !alive(pid);
}

function never(): AbortSignal {
  return new AbortController().signal;
}

async function failureOf(p: Promise<unknown>): Promise<DocumentReadFailedError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DocumentReadFailedError) return err;
    throw err;
  }
  throw new Error('the read did not fail');
}

const LINES = [
  'Quarterly report for the Northwood account.',
  'Contact Priya Shah about the renewal before Friday.',
];

afterEach(async () => {
  await setDocumentWorkerEntryForTests(null);
});

describe('documents: the real worker', () => {
  it(
    'reads a PDF in another process, and keeps that process for the next file',
    async () => {
      const raw = await readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: never(),
        timeoutMs: 20_000,
      });

      expect(raw.kind).toBe('pdf');
      expect(raw.kind === 'pdf' && raw.pages?.[0]?.text).toContain('Priya Shah');
      const [pid] = documentWorkerPids();
      expect(pid).toBeDefined();
      expect(pid).not.toBe(process.pid);
      expect(alive(pid)).toBe(true);

      const docx = await readDocumentInWorker('docx', makeDocx(['Tomasz Nowak, staff record']), {
        signal: never(),
        timeoutMs: 20_000,
      });
      expect(docx.kind === 'docx' && docx.markdown).toContain('Tomasz Nowak');
      // The same process read both.
      expect(documentWorkerPids()).toEqual([pid]);
    },
    SLOW
  );

  it(
    'leaves the worker running when the library cannot open the file',
    async () => {
      const failure = await failureOf(
        readDocumentInWorker('pdf', new TextEncoder().encode('not a pdf'), {
          signal: never(),
          timeoutMs: 20_000,
        })
      );

      expect(failure.reason).toBe('threw');
      expect(documentWorkerCount()).toBe(1);
    },
    SLOW
  );
});

describe('documents: the hard stop', () => {
  it(
    'kills a worker whose parse never returns, and the next file is still read',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('hang.mjs'));
      const started = Date.now();
      const read = readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: never(),
        timeoutMs: 400,
      });
      // The pid of the worker the read is on, taken while it hangs.
      await new Promise((r) => setTimeout(r, 100));
      const [pid] = documentWorkerPids();

      const failure = await failureOf(read);

      expect(failure.reason).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await goneWithin(pid, 5_000)).toBe(true);
      expect(documentWorkerCount()).toBe(0);

      await setDocumentWorkerEntryForTests(null);
      const next = await readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: never(),
        timeoutMs: 20_000,
      });
      expect(next.kind === 'pdf' && next.text).toContain('Northwood');
    },
    SLOW
  );

  it(
    'kills the worker when the caller gives up mid-parse',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('hang.mjs'));
      const controller = new AbortController();
      const read = readDocumentInWorker('docx', makeDocx(['x']), {
        signal: controller.signal,
        timeoutMs: 20_000,
      });
      await new Promise((r) => setTimeout(r, 100));
      const [pid] = documentWorkerPids();
      controller.abort();

      expect((await failureOf(read)).reason).toBe('aborted');
      expect(await goneWithin(pid, 5_000)).toBe(true);
    },
    SLOW
  );

  it(
    'leaves this process answering while a worker spins',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('hang.mjs'));
      let ticks = 0;
      const timer = setInterval(() => ticks++, 20);
      try {
        await failureOf(
          readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 600 })
        );
      } finally {
        clearInterval(timer);
      }
      // ~30 ticks in 600 ms on an idle thread; a parse on this thread would allow none.
      expect(ticks).toBeGreaterThan(5);
    },
    SLOW
  );
});

describe('documents: a worker that fails', () => {
  it('is unreadable as too large when the parse passes the heap limit, and the next read starts a new worker', async () => {
    await setDocumentWorkerEntryForTests(standIn('out-of-memory.mjs'));
    const failure = await failureOf(
      readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 25_000 })
    );

    expect(failure.reason).toBe('out_of_memory');
    expect(documentWorkerCount()).toBe(0);

    await setDocumentWorkerEntryForTests(null);
    const next = await readDocumentInWorker('pdf', makePdf([LINES]), {
      signal: never(),
      timeoutMs: 20_000,
    });
    expect(next.kind).toBe('pdf');
  }, 60_000);

  it(
    'fails a read whose worker crashes, and drops that worker',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('crashes.mjs'));
      const failure = await failureOf(
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
      );

      expect(failure.reason).toBe('failed');
      expect(failure.errorName).toBe('exit SIGABRT');
      expect(documentWorkerCount()).toBe(0);
    },
    SLOW
  );

  it(
    'keeps a worker whose library threw: the file is the problem, not the worker',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('throws.mjs'));
      const failure = await failureOf(
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
      );

      expect(failure.reason).toBe('threw');
      expect(failure.errorName).toBe('InvalidPDFException');
      const [pid] = documentWorkerPids();
      expect(alive(pid)).toBe(true);
    },
    SLOW
  );

  it('fails the read when no worker can be spawned at all (no node to run it with)', async () => {
    const execPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: '/nonexistent/node', configurable: true });
    try {
      const failure = await failureOf(
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
      );

      expect(failure.reason).toBe('failed');
      expect(documentWorkerCount()).toBe(0);
    } finally {
      Object.defineProperty(process, 'execPath', { value: execPath, configurable: true });
    }
  });

  it(
    'fails the read, and closes the worker, when a parsing library would not load: the build, not the file',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('load-fails.mjs'));
      const failure = await failureOf(
        readDocumentInWorker('docx', makeDocx(['x']), { signal: never(), timeoutMs: 20_000 })
      );

      expect(failure.reason).toBe('failed');
      expect(failure.errorName).toBe('library did not load');
      expect(documentWorkerCount()).toBe(0);
    },
    SLOW
  );

  it(
    'starts a fresh worker when the kept one died while idle',
    async () => {
      await readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 });
      const [pid] = documentWorkerPids();
      process.kill(pid, 'SIGKILL');
      expect(await goneWithin(pid, 5_000)).toBe(true);

      const next = await readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: never(),
        timeoutMs: 20_000,
      });

      expect(next.kind).toBe('pdf');
      expect(documentWorkerPids()).not.toContain(pid);
    },
    SLOW
  );

  it('fails the read, without a process, when the entry file is missing', async () => {
    await setDocumentWorkerEntryForTests(path.join(FIXTURES, 'no-such-worker.mjs'));
    const failure = await failureOf(
      readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
    );

    expect(failure.reason).toBe('failed');
    expect(failure.errorName).toBe('entry missing');
    expect(documentWorkerCount()).toBe(0);
  });

  it(
    'fails the read when the worker throws while starting (a library a build left out)',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('missing-library.mjs'));
      const failure = await failureOf(
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
      );

      expect(failure.reason).toBe('failed');
      expect(failure.errorName).toBe('exit 1');
      expect(documentWorkerCount()).toBe(0);
    },
    SLOW
  );
});

describe('documents: a worker that answers wrongly', () => {
  it(
    'fails a read whose worker answers something that is not a reply, and kills it',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('malformed.mjs'));
      const read = readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: never(),
        timeoutMs: 20_000,
      });
      // Rejects before it is awaited below: handled now, not reported as unhandled.
      read.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      const [pid] = documentWorkerPids();
      const failure = await failureOf(read);

      expect(failure.reason).toBe('failed');
      expect(failure.errorName).toBe('malformed reply');
      expect(await goneWithin(pid, 5_000)).toBe(true);
    },
    SLOW
  );

  it(
    'fails a read answered with another kind of file',
    async () => {
      await setDocumentWorkerEntryForTests(standIn('wrong-kind.mjs'));
      const failure = await failureOf(
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
      );

      expect(failure.reason).toBe('failed');
      expect(failure.errorName).toBe('wrong kind');
      expect(documentWorkerCount()).toBe(0);
    },
    SLOW
  );

  it('starts no worker for a read whose caller has already given up', async () => {
    const controller = new AbortController();
    controller.abort();
    const failure = await failureOf(
      readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: controller.signal,
        timeoutMs: 20_000,
      })
    );

    expect(failure.reason).toBe('aborted');
    expect(documentWorkerCount()).toBe(0);
  });
});

describe('documents: a worker left big', () => {
  it(
    `is closed after its read, not kept, when it holds more than ${DOCUMENT_WORKER_RECYCLE_MB} MB`,
    async () => {
      await setDocumentWorkerEntryForTests(standIn('bloated.mjs'));
      const read = readDocumentInWorker('pdf', makePdf([LINES]), {
        signal: never(),
        timeoutMs: 20_000,
      });
      // Rejects before it is awaited below: handled now, not reported as unhandled.
      read.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 50));
      const [pid] = documentWorkerPids();

      const raw = await read;

      expect(raw.kind === 'pdf' && raw.text).toBe('read');
      expect(documentWorkerCount()).toBe(0);
      expect(await goneWithin(pid, 5_000)).toBe(true);
    },
    SLOW
  );
});

describe('documents: how many at once', () => {
  it(
    `parses no more than ${MAX_DOCUMENT_WORKERS} files at once, and reads every one`,
    async () => {
      await setDocumentWorkerEntryForTests(standIn('timed.mjs'));
      const reads = Array.from({ length: 6 }, () =>
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 20_000 })
      );
      let most = 0;
      const sampler = setInterval(() => {
        most = Math.max(most, documentWorkerCount());
      }, 10);
      const results = await Promise.all(reads);
      clearInterval(sampler);

      const spans = results.map((r) => {
        const [start, end] = (
          r.kind === 'pdf' && typeof r.info.Title === 'string' ? r.info.Title : ''
        )
          .split('-')
          .map(Number);
        return { start, end };
      });
      // At any parse's start, how many parses were running (itself included).
      const overlapping = spans.map(
        (s) => spans.filter((o) => o.start <= s.start && s.start < o.end).length
      );
      expect(results).toHaveLength(6);
      expect(Math.max(...overlapping)).toBe(MAX_DOCUMENT_WORKERS);
      expect(most).toBeLessThanOrEqual(MAX_DOCUMENT_WORKERS);
    },
    SLOW
  );

  it(
    "counts the wait for a worker against the caller's signal",
    async () => {
      await setDocumentWorkerEntryForTests(standIn('hang.mjs'));
      const busy = Array.from({ length: MAX_DOCUMENT_WORKERS }, () =>
        readDocumentInWorker('pdf', makePdf([LINES]), { signal: never(), timeoutMs: 8_000 })
      );
      for (const p of busy) p.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100));

      const started = Date.now();
      const waiting = await failureOf(
        readDocumentInWorker('pdf', makePdf([LINES]), {
          signal: AbortSignal.timeout(300),
          timeoutMs: 20_000,
        })
      );

      expect(waiting.reason).toBe('aborted');
      // Given up at its own 300 ms, not when a busy worker came free at 8 s.
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(documentWorkerCount()).toBe(MAX_DOCUMENT_WORKERS);
      await closeDocumentWorkers();
    },
    SLOW
  );
});
