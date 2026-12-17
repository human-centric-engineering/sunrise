/**
 * Where core's media processor opens a PDF or DOCX: worker threads of this
 * process, never the request thread (§129 t-1261).
 *
 * A chat attachment is chosen by whoever is chatting, an end user on the
 * consumer chat and the embed widget. Parsing it is CPU work an abort signal
 * cannot interrupt, so on the request thread a file built to parse slowly
 * would hold every other request for as long as it took, and a parser that
 * crashed or ran out of memory would take the server with it. Here the
 * parsing libraries run in a worker thread (`document-worker.mjs`), and:
 *
 * - **Hard stop.** A read that runs past {@link DOCUMENT_PARSE_TIMEOUT_MS},
 *   or whose caller gives up, terminates its worker. It is never left
 *   running; the next read starts a new one.
 * - **Memory.** Each worker's JavaScript heap is capped
 *   ({@link DOCUMENT_WORKER_RESOURCE_LIMITS}); a parse that passes it ends that
 *   worker, not the process. Native memory and `ArrayBuffer`s outside the heap
 *   are not capped (spec § Images and documents, *Where files are read*).
 * - **How many at once.** At most {@link MAX_DOCUMENT_WORKERS} workers, one
 *   file each. A read waits, first come first served, for a free one under the
 *   caller's signal: the processor's timeout and preparation's deadline count
 *   the wait. The parse's own limit starts once it has a worker.
 * - **Kept, not started per file.** Starting one and loading the PDF library
 *   takes a second or two, so a worker is kept and closed after
 *   {@link DOCUMENT_IDLE_MS} without work. A worker that crashes, is
 *   terminated or exits is dropped and replaced by the next read.
 *
 * Nothing a worker read is kept: the text goes back to the caller and the
 * worker holds only the libraries. Text, CSV and markdown are decoded on the
 * request thread (`core-processor.ts`): decoding is not parsing.
 *
 * Beside core's OCR pool (`ocr.ts`), not merged with it: that one's threads
 * are made inside `tesseract.js`, which this file's hard stop and memory limit
 * need to own. *For whoever maintains this* in the task's PR says what a
 * merge would take.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Where files are read*
 */
import { access } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { z } from 'zod';

import { logger } from '@/lib/logging';

/** The most document workers at once: two files are parsed side by side across the process. */
export const MAX_DOCUMENT_WORKERS = 2;

/** A worker left without work this long is closed. */
export const DOCUMENT_IDLE_MS = 60_000;

/**
 * How long one file may parse once it has a worker. Inside core's media
 * timeout (15 s by default), which also bounds the wait for a worker, so the
 * worker is terminated before the runner stops waiting for the read.
 */
export const DOCUMENT_PARSE_TIMEOUT_MS = 12_000;

/**
 * Each worker's limits. The old generation is the JavaScript heap a parse
 * builds its strings and objects in: a real 5 MB PDF or DOCX, the most a chat
 * accepts, peaks well under it (the measurements are in the task's PR). It
 * bounds the heap only: `@napi-rs/canvas`'s native memory and `ArrayBuffer`s
 * (pdfjs's decoded streams, the file's bytes) live outside it.
 */
export const DOCUMENT_WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4,
} as const;

/**
 * The most characters a file's text may come to. Past it the file is
 * `too_large`: the chat sends at most `MAX_DOCUMENT_TEXT_CHARS` (100,000) of
 * it anyway, and the text is shaped on the request thread
 * (`shapePdf`, `shapeDocx`), which takes time in proportion to its length. A
 * 1,000-page book is about three million.
 */
export const MAX_WORKER_TEXT_CHARS = 10_000_000;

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
  info: z.object({ Title: z.string().optional(), Author: z.string().optional() }),
  total: z.number().optional(),
  text: z.string(),
  pages: z.array(z.object({ num: z.number(), text: z.string() })),
});

/** What a worker hands back for a DOCX: `mammoth`'s markdown and its messages. */
const rawDocxSchema = z.object({
  kind: z.literal('docx'),
  markdown: z.string(),
  messages: z.array(z.object({ type: z.string(), message: z.string() })),
});

const replySchema = z.union([
  z.object({
    id: z.number(),
    ok: z.literal(true),
    result: z.union([rawPdfSchema, rawDocxSchema]),
  }),
  z.object({
    id: z.number(),
    ok: z.literal(false),
    tooLarge: z.boolean(),
    errorName: z.string(),
  }),
]);

export type RawPdf = z.infer<typeof rawPdfSchema>;
export type RawDocx = z.infer<typeof rawDocxSchema>;

interface Slot {
  worker: Worker;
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

function close(slot: Slot, why: string): void {
  if (slot.closed) return;
  slot.closed = true;
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  if (slot.idle) clearTimeout(slot.idle);
  slot.worker.terminate().catch(() => undefined);
  logger.info('core.media: document worker stopped', { why, workers: slots.length });
  waiting.shift()?.();
}

function release(slot: Slot): void {
  slot.busy = false;
  const next = waiting.shift();
  if (next) {
    next();
    return;
  }
  // An idle worker does not keep the process alive.
  slot.worker.unref();
  slot.idle = setTimeout(() => close(slot, 'idle'), DOCUMENT_IDLE_MS);
  slot.idle.unref();
}

/**
 * Start a worker. Its `error` and `exit` listeners are attached in the same
 * turn as the constructor, before anything in the thread can run, so a
 * worker that throws while starting (its entry file or a library missing
 * from a build) fails its read instead of throwing in this thread.
 */
function spawn(entry: string): Slot {
  const { promise: died, reject } = Promise.withResolvers<never>();
  died.catch(() => undefined);
  let worker: Worker;
  try {
    worker = new Worker(entry, {
      workerData: { maxTextChars: MAX_WORKER_TEXT_CHARS },
      resourceLimits: DOCUMENT_WORKER_RESOURCE_LIMITS,
    });
  } catch (err) {
    throw new DocumentReadFailedError('failed', err instanceof Error ? err.name : typeof err);
  }
  worker.on('error', (err: unknown) => {
    const outOfMemory =
      err instanceof Error && Reflect.get(err, 'code') === 'ERR_WORKER_OUT_OF_MEMORY';
    reject(
      new DocumentReadFailedError(
        outOfMemory ? 'out_of_memory' : 'failed',
        err instanceof Error ? err.name : typeof err
      )
    );
  });
  worker.on('exit', () => reject(new DocumentReadFailedError('failed', 'exit')));
  worker.on('messageerror', () => reject(new DocumentReadFailedError('failed', 'messageerror')));
  const slot: Slot = { worker, died, busy: true, idle: null, closed: false };
  died.catch((err: unknown) =>
    close(slot, err instanceof DocumentReadFailedError ? err.reason : 'failed')
  );
  logger.info('core.media: document worker started', { workers: slots.length + 1 });
  return slot;
}

/** A free worker, started if there is room, else the first to come free. */
async function acquire(signal: AbortSignal): Promise<Slot> {
  for (;;) {
    if (signal.aborted) throw new DocumentReadFailedError('aborted');
    const free = slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      if (free.idle) clearTimeout(free.idle);
      free.idle = null;
      free.worker.ref();
      return free;
    }
    if (slots.length < MAX_DOCUMENT_WORKERS) {
      const entry = documentWorkerEntry();
      // A build that left the file out fails here, before a thread starts.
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
 * Open `bytes` as a PDF or DOCX in a worker thread and return what the
 * library read, unshaped: waiting for a worker under `signal`, then parsing
 * under `timeoutMs` and `signal`. Throws {@link DocumentReadFailedError};
 * never returns a partial read. A read that timed out, was abandoned, or
 * whose worker failed terminates that worker; a file the library could not
 * open, or whose text was too large, leaves it for the next.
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
  slot.worker.on('message', onMessage);
  try {
    // The worker's own copy, moved to it rather than cloned again.
    const copy = new Uint8Array(bytes);
    slot.worker.postMessage({ id, kind, bytes: copy.buffer }, [copy.buffer]);
    const message = await Promise.race([replied, stopped, slot.died]);
    const reply = replySchema.safeParse(message);
    if (!reply.success) throw new DocumentReadFailedError('failed', 'malformed reply');
    if (!reply.data.ok) {
      release(slot);
      throw new DocumentReadFailedError(
        reply.data.tooLarge ? 'too_large' : 'threw',
        reply.data.errorName
      );
    }
    if (reply.data.result.kind !== kind) {
      throw new DocumentReadFailedError('failed', 'wrong kind');
    }
    release(slot);
    return reply.data.result;
  } catch (err) {
    const failure =
      err instanceof DocumentReadFailedError
        ? err
        : new DocumentReadFailedError('failed', nameOf(err));
    // The library's own failure leaves a working worker (released above).
    // Anything else may leave it busy or broken: it is terminated, never
    // left running, and the next read starts a new one.
    if (failure.reason !== 'threw' && failure.reason !== 'too_large') {
      close(slot, failure.reason);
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
    slot.worker.off('message', onMessage);
    signal.removeEventListener('abort', onAbort);
  }
}

/** Close every worker now (tests, and a smoke that wants to exit). */
export async function closeDocumentWorkers(): Promise<void> {
  const all = [...slots];
  for (const slot of all) close(slot, 'closed');
  await Promise.all(all.map((s) => s.worker.terminate().catch(() => undefined)));
}

/** How many document workers are kept now (tests). */
export function documentWorkerCount(): number {
  return slots.length;
}

/** The thread ids of the workers kept now (tests: a terminated worker's thread is gone). */
export function documentWorkerThreadIds(): number[] {
  return slots.map((s) => s.worker.threadId);
}
