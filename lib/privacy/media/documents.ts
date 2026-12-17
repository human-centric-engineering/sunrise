/**
 * Where core's media processor opens a PDF or DOCX: a child process, never
 * the web process's request thread (§129 t-1261).
 *
 * A chat attachment is chosen by whoever is chatting, an end user on the
 * consumer chat and the embed widget. Parsing it is CPU work an abort signal
 * cannot interrupt, so on the request thread a file built to parse slowly
 * would hold every other request for as long as it took, and a parser that
 * crashed or ran out of memory would take the server with it. Here the
 * parsing libraries run in a separate Node process (`document-worker.mjs`,
 * "the document worker"), and:
 *
 * - **Hard stop.** A read that runs past {@link DOCUMENT_PARSE_TIMEOUT_MS},
 *   or whose caller gives up, kills its worker (`SIGKILL`). It is never left
 *   running; the next read starts a new one.
 * - **Memory.** Each worker runs with its own heap limit
 *   ({@link DOCUMENT_WORKER_HEAP_MB}), set on its own command line and
 *   untouched by the web process's `NODE_OPTIONS`; a parse that passes it ends
 *   that worker, not the server. Native memory and `ArrayBuffer`s outside the
 *   heap are not capped (spec § Images and documents, *Where files are read*).
 * - **How many at once.** At most {@link MAX_DOCUMENT_WORKERS} workers, one
 *   file each. A read waits, first come first served, for a free one under the
 *   caller's signal: the processor's timeout and preparation's deadline count
 *   the wait. The parse's own limit starts once it has a worker.
 * - **Kept, not started per file.** Starting one and loading the PDF library
 *   takes a fraction of a second, so a worker is kept and closed after
 *   {@link DOCUMENT_IDLE_MS} without work. A worker that crashes, is killed or
 *   exits is dropped and replaced by the next read.
 * - **Nothing to read but the file.** A worker is started with an empty
 *   environment, so a parser that misbehaves has no secret of the server's in
 *   its environment to find. It still runs as the server's user, with its
 *   filesystem.
 *
 * Nothing a worker read is kept: the text goes back to the caller and the
 * worker holds only the libraries. Text, CSV and markdown are decoded on the
 * request thread (`core-processor.ts`): decoding is not parsing.
 *
 * Beside core's OCR pool (`ocr.ts`), not merged with it: that one's threads
 * are made inside `tesseract.js`. *For whoever maintains this* in the task's
 * PR says what a merge would take.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Where files are read*
 */
import { type ChildProcess, fork } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { logger } from '@/lib/logging';

/** The most document workers at once: two files are parsed side by side across the process. */
export const MAX_DOCUMENT_WORKERS = 2;

/** A worker left without work this long is closed. */
export const DOCUMENT_IDLE_MS = 60_000;

/**
 * How long one file may parse once it has a worker. Inside core's media
 * timeout (15 s by default), which also bounds the wait for a worker, so the
 * worker is killed before the runner stops waiting for the read.
 */
export const DOCUMENT_PARSE_TIMEOUT_MS = 12_000;

/**
 * Each worker's JavaScript heap, in MB (`--max-old-space-size`): where a parse
 * builds its strings and objects. Measured on dense real files near the 5 MB
 * a chat accepts (an 857-page, 4.5 MB PDF and a 4.3 MB DOCX of 7.7 million
 * characters, both written by LibreOffice), a parse peaks at 165 to 195 MB and
 * fails at 128; 384 leaves room for a denser 5 MB file. It bounds the heap
 * only: `@napi-rs/canvas`'s native memory and `ArrayBuffer`s (pdfjs's decoded
 * streams, the file's bytes) live outside it.
 */
export const DOCUMENT_WORKER_HEAP_MB = 384;

/**
 * The most characters a file's text may come to. Past it the file is
 * `too_large`, not handed back: the chat sends at most
 * `MAX_DOCUMENT_TEXT_CHARS` (100,000) of it anyway, and the text is copied to
 * the web process and, for a PDF, shaped there (`shapePdf`), in time
 * proportional to its length (7.7 million characters shape in about 20 ms).
 * The densest real 5 MB DOCX comes to about nine million.
 */
export const MAX_WORKER_TEXT_CHARS = 16_000_000;

/**
 * A worker whose resident memory is past this after a read is closed, not
 * kept. V8 keeps the heap a large file grew to: measured, a worker holds
 * about 130 MB with the libraries loaded and 340 to 520 MB after the dense
 * 5 MB files above, which two kept workers would hold for a minute. The next
 * read starts a fresh one (a few hundred milliseconds).
 */
export const DOCUMENT_WORKER_RECYCLE_MB = 256;

/** The kinds of file a worker opens. */
export type DocumentKind = 'pdf' | 'docx';

/** Why a read in a worker did not give back text. */
export type DocumentReadFailure =
  /** Ran past {@link DOCUMENT_PARSE_TIMEOUT_MS} once it had a worker. */
  | 'timeout'
  /** The caller gave up (its timeout, preparation's deadline, the turn abandoned). */
  | 'aborted'
  /** The library threw: a file it could not open. */
  | 'threw'
  /** The worker passed its heap limit. */
  | 'out_of_memory'
  /** The text came to more than {@link MAX_WORKER_TEXT_CHARS}. */
  | 'too_large'
  /** The worker could not start, crashed, exited, or answered something else. */
  | 'failed';

export class DocumentReadFailedError extends Error {
  constructor(
    readonly reason: DocumentReadFailure,
    readonly errorName?: string
  ) {
    super(`document read ${reason}`);
    this.name = 'DocumentReadFailedError';
  }
}

/** What a worker hands back for a PDF: what `pdf-parse` read, before it is shaped. */
const rawPdfSchema = z.object({
  kind: z.literal('pdf'),
  // Whatever the PDF's info dictionary held: `shapePdf` reads them only as strings.
  info: z.object({ Title: z.unknown().optional(), Author: z.unknown().optional() }),
  total: z.number().optional(),
  // Optional as `pdf-parse`'s result is to `shapePdf` (`PdfExtract`), which
  // numbers a page by its place, empties a missing text, and splits the
  // joined text when there are no pages.
  text: z.string().optional(),
  pages: z.array(z.object({ num: z.number().optional(), text: z.string().optional() })).optional(),
});

/** What a worker hands back for a DOCX: its words as plain text, and `mammoth`'s messages. */
const rawDocxSchema = z.object({
  kind: z.literal('docx'),
  text: z.string(),
  messages: z.array(z.object({ type: z.string(), message: z.string() })),
});

const replySchema = z.union([
  z.object({
    id: z.number(),
    rssMb: z.number(),
    ok: z.literal(true),
    result: z.union([rawPdfSchema, rawDocxSchema]),
  }),
  z.object({
    id: z.number(),
    rssMb: z.number(),
    ok: z.literal(false),
    tooLarge: z.boolean(),
    /** A library would not load: the build, not the file. */
    loadFailed: z.boolean().optional(),
    errorName: z.string(),
  }),
]);

export type RawPdf = z.infer<typeof rawPdfSchema>;
export type RawDocx = z.infer<typeof rawDocxSchema>;

interface Slot {
  child: ChildProcess;
  /** Rejects when the worker errors or exits, or is closed: a read on it then fails at once. */
  died: Promise<never>;
  busy: boolean;
  idle: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const slots: Slot[] = [];
const waiting: (() => void)[] = [];
let lastJobId = 0;
let entryOverride: string | null = null;

/**
 * The worker's entry file, from the working directory: the repo under
 * `next dev`, `tsx` and vitest, the folder `server.js` runs from in the
 * standalone output and the Docker image, the function's root on Vercel.
 * `next.config.js` puts it there in a build.
 */
export function documentWorkerEntry(): string {
  return (
    entryOverride ?? path.join(process.cwd(), 'lib', 'privacy', 'media', 'document-worker.mjs')
  );
}

/**
 * Tests only: start workers from another entry file (a stand-in parser that
 * never returns, throws or runs out of memory), or `null` for the real one.
 * Closes the workers kept now, so the next read starts from the new file.
 */
export async function setDocumentWorkerEntryForTests(entry: string | null): Promise<void> {
  entryOverride = entry;
  await closeDocumentWorkers();
}

function alive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null && child.connected;
}

/** Kill the worker and resolve once it has gone (at once when it already has). */
function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  return gone;
}

function close(slot: Slot, why: string): Promise<void> {
  if (slot.closed) return Promise.resolve();
  slot.closed = true;
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  if (slot.idle) clearTimeout(slot.idle);
  const gone = kill(slot.child);
  logger.info('core.media: document worker stopped', {
    why,
    pid: slot.child.pid,
    workers: slots.length,
  });
  waiting.shift()?.();
  return gone;
}

/** Whether the worker keeps the web process alive: only while it has a file. */
function hold(child: ChildProcess, held: boolean): void {
  if (held) {
    child.ref();
    child.channel?.ref();
  } else {
    child.unref();
    child.channel?.unref();
  }
}

function release(slot: Slot, rssMb: number): void {
  if (rssMb > DOCUMENT_WORKER_RECYCLE_MB) {
    void close(slot, 'recycled');
    return;
  }
  slot.busy = false;
  const next = waiting.shift();
  if (next) {
    next();
    return;
  }
  hold(slot.child, false);
  slot.idle = setTimeout(() => void close(slot, 'idle'), DOCUMENT_IDLE_MS);
  slot.idle.unref();
}

/** How the V8 heap limit reads in a worker's last words on stderr. */
const OUT_OF_MEMORY = /heap limit|out of memory/i;

/**
 * Start a worker. Its listeners are attached in the same turn as `fork`,
 * before anything can be emitted, so a worker that cannot start (no `node`,
 * an entry file or library missing from a build) fails its read instead of
 * throwing in the web process.
 */
function spawn(entry: string): Slot {
  const { promise: died, reject } = Promise.withResolvers<never>();
  died.catch(() => undefined);
  let child: ChildProcess;
  try {
    child = fork(entry, [String(MAX_WORKER_TEXT_CHARS)], {
      // Its own heap limit and nothing of this process's: no `NODE_OPTIONS`
      // (a heap flag there would replace the limit), no loader `tsx` or
      // vitest put on this process's command line, no secret in its env.
      execArgv: [`--max-old-space-size=${DOCUMENT_WORKER_HEAP_MB}`],
      // Nothing of the server's but the libraries' production path.
      env: { NODE_ENV: 'production' },
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
  } catch (err) {
    throw new DocumentReadFailedError('failed', err instanceof Error ? err.name : typeof err);
  }
  let outOfMemory = false;
  // Read, never kept: only whether V8 said the heap ran out. A pipe nobody
  // reads would stall the worker once its buffer filled.
  child.stderr?.on('data', (chunk: Buffer) => {
    if (OUT_OF_MEMORY.test(chunk.toString('utf-8'))) outOfMemory = true;
  });
  child.on('error', (err: unknown) =>
    reject(new DocumentReadFailedError('failed', err instanceof Error ? err.name : typeof err))
  );
  // `close`, not `exit`: only once its stdio has closed has V8's last word
  // on stderr (the heap limit) been read.
  child.on('close', (code, signal) => {
    reject(
      new DocumentReadFailedError(
        outOfMemory ? 'out_of_memory' : 'failed',
        signal ? `exit ${signal}` : `exit ${String(code)}`
      )
    );
  });
  const slot: Slot = { child, died, busy: true, idle: null, closed: false };
  died.catch(
    (err: unknown) =>
      void close(slot, err instanceof DocumentReadFailedError ? err.reason : 'failed')
  );
  logger.info('core.media: document worker started', {
    pid: child.pid,
    workers: slots.length + 1,
  });
  return slot;
}

/** A free worker, started if there is room, else the first to come free. */
async function acquire(signal: AbortSignal): Promise<Slot> {
  for (;;) {
    if (signal.aborted) throw new DocumentReadFailedError('aborted');
    // A worker that has gone but whose `close` has not yet dropped it is
    // closed here, not handed out.
    for (const s of slots.filter((s) => !s.busy && !alive(s.child))) void close(s, 'gone');
    const free = slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      if (free.idle) clearTimeout(free.idle);
      free.idle = null;
      hold(free.child, true);
      return free;
    }
    if (slots.length < MAX_DOCUMENT_WORKERS) {
      const entry = documentWorkerEntry();
      // A build that left the file out fails here, before a process starts.
      try {
        await access(entry);
      } catch {
        throw new DocumentReadFailedError('failed', 'entry missing');
      }
      // Another read may have taken the room while this one looked.
      if (slots.length >= MAX_DOCUMENT_WORKERS) continue;
      if (signal.aborted) throw new DocumentReadFailedError('aborted');
      const slot = spawn(entry);
      slots.push(slot);
      return slot;
    }
    await new Promise<void>((resolve) => {
      const wake = () => {
        signal.removeEventListener('abort', wake);
        const i = waiting.indexOf(wake);
        if (i >= 0) waiting.splice(i, 1);
        resolve();
      };
      waiting.push(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
}

function nameOf(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * Open `bytes` as a PDF or DOCX in a worker and return what the library read,
 * unshaped: waiting for a worker under `signal`, then parsing under
 * `timeoutMs` and `signal`. Throws {@link DocumentReadFailedError}; never
 * returns a partial read. A read that timed out, was abandoned, or whose
 * worker failed kills that worker; a file the library could not open, or
 * whose text was too large, leaves it for the next.
 */
export async function readDocumentInWorker(
  kind: DocumentKind,
  bytes: Uint8Array,
  options: { signal: AbortSignal; timeoutMs: number }
): Promise<RawPdf | RawDocx> {
  const slot = await acquire(options.signal);
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const onAbort = () =>
    reject(new DocumentReadFailedError(deadline.aborted ? 'timeout' : 'aborted'));
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  stopped.catch(() => undefined);

  const id = ++lastJobId;
  const { promise: replied, resolve } = Promise.withResolvers<unknown>();
  const onMessage = (message: unknown) => {
    const withId: unknown =
      typeof message === 'object' && message ? Reflect.get(message, 'id') : null;
    if (withId === id) resolve(message);
  };
  slot.child.on('message', onMessage);
  try {
    const sent = new Promise<void>((done, fail) => {
      // A worker that has already gone fails the send; its exit fails the read.
      slot.child.send({ id, kind, bytes }, (err) => (err ? fail(err) : done()));
    });
    sent.catch(() => undefined);
    const message = await Promise.race([replied, stopped, slot.died, sent.then(() => replied)]);
    const reply = replySchema.safeParse(message);
    if (!reply.success) throw new DocumentReadFailedError('failed', 'malformed reply');
    if (!reply.data.ok && reply.data.loadFailed) {
      // Not the user's file: the worker cannot read any. Closed, so the next
      // read tries a fresh one, and logged as a failure, never as `corrupt`.
      throw new DocumentReadFailedError('failed', 'library did not load');
    }
    if (!reply.data.ok) {
      release(slot, reply.data.rssMb);
      throw new DocumentReadFailedError(
        reply.data.tooLarge ? 'too_large' : 'threw',
        reply.data.errorName
      );
    }
    if (reply.data.result.kind !== kind) {
      throw new DocumentReadFailedError('failed', 'wrong kind');
    }
    release(slot, reply.data.rssMb);
    return reply.data.result;
  } catch (err) {
    const failure =
      err instanceof DocumentReadFailedError
        ? err
        : new DocumentReadFailedError('failed', nameOf(err));
    // The library's own failure leaves a working worker (released, or
    // recycled, above).
    // Anything else may leave it busy or broken: it is killed, never left
    // running, and the next read starts a new one.
    if (failure.reason !== 'threw' && failure.reason !== 'too_large') {
      void close(slot, failure.reason);
    }
    if (failure.reason !== 'aborted') {
      // The reason and the error's class only: never the file or its text.
      logger.warn('core.media: document read did not finish', {
        kind,
        reason: failure.reason,
        errorName: failure.errorName,
      });
    }
    throw failure;
  } finally {
    slot.child.off('message', onMessage);
    signal.removeEventListener('abort', onAbort);
  }
}

/** Close every worker now, resolving once each has exited (tests, and a smoke that wants to exit). */
export async function closeDocumentWorkers(): Promise<void> {
  await Promise.all([...slots].map((slot) => close(slot, 'closed')));
}

/** How many document workers are kept now (tests). */
export function documentWorkerCount(): number {
  return slots.length;
}

/** The process ids of the workers kept now (tests: a killed worker's process is gone). */
export function documentWorkerPids(): number[] {
  return slots.flatMap((s) => (s.child.pid === undefined ? [] : [s.child.pid]));
}
