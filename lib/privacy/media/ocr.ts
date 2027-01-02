/**
 * Core's OCR (§129 t-1258): `tesseract.js`, English only, run in this
 * process's worker threads, loading nothing from anywhere but this disk.
 *
 * **Nothing leaves the server.** `tesseract.js` fetches its language data
 * from a CDN when it is given no `langPath`, so every path is given: the
 * English data from the `@tesseract.js-data/eng` package (its LSTM-only
 * `4.0.0_best_int` model), the worker script from `tesseract.js` and the
 * engine from `tesseract.js-core`, all resolved on disk, with
 * `cacheMethod: 'none'` so nothing is read from or written to a cache. In
 * Node the engine is `require`d from `tesseract.js-core` whatever `corePath`
 * says; it is given anyway. `tests/unit/lib/privacy/media/ocr-network.test.ts`
 * reads an image from a cold start with every outbound connection made to
 * throw, in the worker thread as well as this one.
 *
 * **Workers.** Starting one takes a fraction of a second plus loading the
 * model, so they are kept: at most {@link MAX_OCR_WORKERS}, started when an
 * image is first read, each closed after {@link OCR_IDLE_MS} without work. A
 * read waits for a free one. A read that runs past its time limit or is
 * abandoned closes the worker it was on (a running read cannot be stopped
 * otherwise), and the next read starts a new one. A worker that crashes
 * leaves its read to time out the same way. Nothing a worker read is kept:
 * the words go back to the caller and the worker holds only the model.
 *
 * Loaded when an image is first read, never with the registry.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images*
 */
import { EventEmitter } from 'node:events';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import type Tesseract from 'tesseract.js';

import { logger } from '@/lib/logging';

/** The most workers kept at once: two images are read side by side. */
export const MAX_OCR_WORKERS = 2;

/** A worker left without work this long is closed. */
export const OCR_IDLE_MS = 60_000;

/** One word as the engine read it: pixels of the image it was given, confidence 0–100. */
export interface OcrWord {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Why a read did not finish. */
export class OcrFailedError extends Error {
  constructor(readonly reason: 'timeout' | 'aborted' | 'failed') {
    super(`OCR ${reason}`);
    this.name = 'OcrFailedError';
  }
}

/** The local paths the engine is started with. */
export interface OcrPaths {
  langPath: string;
  workerPath: string;
  corePath: string;
}

/**
 * Resolved from the working directory up, as Node resolves a package, so a
 * hoisted install in a monorepo is found too. Never bundled: the build
 * carries these files as they are (`next.config.js`).
 */
export function ocrPaths(): OcrPaths {
  const resolveFrom = createRequire(path.join(process.cwd(), 'package.json'));
  const dir = (pkg: string) => path.dirname(resolveFrom.resolve(`${pkg}/package.json`));
  return {
    langPath: path.join(dir('@tesseract.js-data/eng'), '4.0.0_best_int'),
    workerPath: path.join(dir('tesseract.js'), 'src', 'worker-script', 'node', 'index.js'),
    corePath: dir('tesseract.js-core'),
  };
}

/** The engine's worker: tesseract.js's own type. */
type EngineWorker = Tesseract.Worker;

interface Slot {
  worker: Promise<EngineWorker>;
  /** Rejects when the worker thread dies, or the worker is closed: a read on it then fails at once. */
  died: Promise<never>;
  kill: (err: OcrFailedError) => void;
  busy: boolean;
  idle: ReturnType<typeof setTimeout> | null;
  /** The worker finished starting. */
  started: boolean;
  closed: boolean;
}

const slots: Slot[] = [];
const waiting: (() => void)[] = [];

/**
 * Workers closed before they finished starting. The library gives no handle
 * on a worker until it has started, so one that never does (a model it could
 * not load) cannot be stopped: it is counted, stopped if it ever starts, and
 * while {@link MAX_OCR_WORKERS} of them are outstanding no more are started,
 * so a broken install cannot pile up threads.
 */
let stuckStarts = 0;

/**
 * What the worker thread requires as it starts, from its own script's place.
 * The library listens for a crash only once the worker has started, so a
 * thread that throws while starting (a file a build left out) would throw in
 * this one; every file it needs is found here first, and a missing one fails
 * the read before a thread starts.
 */
const WORKER_REQUIRES = ['regenerator-runtime/runtime', 'is-url', 'bmp-js', 'wasm-feature-detect'];

/** The engine builds the worker may pick by CPU, each a loader and its WebAssembly. */
const ENGINE_BUILDS = ['tesseract-core', 'tesseract-core-simd', 'tesseract-core-relaxedsimd'];

async function preflight(paths: OcrPaths): Promise<void> {
  const fromWorker = createRequire(paths.workerPath);
  for (const id of WORKER_REQUIRES) fromWorker.resolve(id);
  await Promise.all([
    access(path.join(paths.langPath, 'eng.traineddata.gz')),
    access(paths.workerPath),
    ...ENGINE_BUILDS.flatMap((build) => [
      access(path.join(paths.corePath, `${build}.js`)),
      access(path.join(paths.corePath, `${build}.wasm`)),
    ]),
  ]);
}

async function startWorker(onDeath: () => void): Promise<EngineWorker> {
  const tesseract = await import('tesseract.js');
  const { createWorker, OEM } = tesseract.default ?? tesseract;
  const paths = ocrPaths();
  await preflight(paths);
  const worker = await createWorker('eng', OEM.LSTM_ONLY, {
    ...paths,
    cacheMethod: 'none',
    gzip: true,
    logger: () => undefined,
    // A job's failure rejects its own promise; this keeps the library from
    // throwing it again, uncaught, from the message handler.
    errorHandler: () => undefined,
  });
  // The thread itself, which the library's types leave out: Node's `Worker`,
  // an event emitter. Without an `error` listener a crash in the thread
  // would be thrown in this one, and take the server with it.
  const thread: unknown = Reflect.get(worker, 'worker');
  if (thread instanceof EventEmitter) {
    thread.on('error', onDeath);
    thread.on('exit', onDeath);
  }
  return worker;
}

function close(slot: Slot): void {
  if (slot.closed) return;
  slot.closed = true;
  slot.kill(new OcrFailedError('failed'));
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  if (slot.idle) clearTimeout(slot.idle);
  const stuck = !slot.started;
  if (stuck) stuckStarts++;
  slot.worker.then(
    (w) => {
      if (stuck) stuckStarts--;
      w.terminate().catch(() => undefined);
    },
    () => {
      if (stuck) stuckStarts--;
    }
  );
  waiting.shift()?.();
}

function release(slot: Slot): void {
  slot.busy = false;
  const next = waiting.shift();
  if (next) {
    next();
    return;
  }
  slot.idle = setTimeout(() => close(slot), OCR_IDLE_MS);
  slot.idle.unref();
}

/** A free worker, started if there is room, else the first to come free. */
async function acquire(signal: AbortSignal): Promise<Slot> {
  for (;;) {
    if (signal.aborted) throw new OcrFailedError('aborted');
    const free = slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      if (free.idle) clearTimeout(free.idle);
      free.idle = null;
      return free;
    }
    if (slots.length === 0 && stuckStarts >= MAX_OCR_WORKERS) {
      throw new OcrFailedError('failed');
    }
    if (slots.length < MAX_OCR_WORKERS && stuckStarts < MAX_OCR_WORKERS) {
      const { promise: died, reject } = Promise.withResolvers<never>();
      died.catch(() => undefined);
      const slot: Slot = {
        worker: startWorker(() => reject(new OcrFailedError('failed'))),
        died,
        kill: reject,
        busy: true,
        idle: null,
        started: false,
        closed: false,
      };
      slot.worker.then(
        () => {
          slot.started = true;
        },
        () => undefined
      );
      // A worker that cannot start, or dies, is not kept.
      slot.worker.catch(() => close(slot));
      died.catch(() => close(slot));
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

/**
 * Read `image` (a PNG) to words, in reading order: waiting for a worker under
 * `signal`, then reading under `timeoutMs` and `signal`. Throws {@link OcrFailedError}; never returns a partial read.
 */
export async function recognizeWords(
  image: Buffer,
  options: { signal: AbortSignal; timeoutMs: number }
): Promise<OcrWord[]> {
  // Waiting for a worker is bounded by the caller's signal (the processor's
  // own timeout); the read's time limit starts once it has one, so images
  // queued behind others in a turn are not failed for waiting.
  const slot = await acquire(options.signal);
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(new OcrFailedError(deadline.aborted ? 'timeout' : 'aborted'));
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  stopped.catch(() => undefined);
  const work = slot.worker.then((w) => w.recognize(image, {}, { blocks: true, text: false }));
  work.catch(() => undefined);
  try {
    const { data } = await Promise.race([work, stopped, slot.died]);
    release(slot);
    const words: OcrWord[] = [];
    for (const block of data.blocks ?? []) {
      for (const paragraph of block.paragraphs) {
        for (const line of paragraph.lines) {
          for (const w of line.words) {
            words.push({ text: w.text, confidence: w.confidence, ...w.bbox });
          }
        }
      }
    }
    return words;
  } catch (err) {
    // Timed out, abandoned, crashed or failed: the worker may still be busy
    // or broken, so it is closed and the next read starts a new one.
    close(slot);
    const failure = err instanceof OcrFailedError ? err : new OcrFailedError('failed');
    if (failure.reason !== 'aborted') {
      // The reason and the error's class only: never the image or its words.
      logger.warn('core.media: OCR did not finish', {
        reason: failure.reason,
        errorName: err instanceof Error ? err.name : typeof err,
      });
    }
    throw failure;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Close every worker now (tests, and a smoke that wants to exit). */
export async function closeOcrWorkers(): Promise<void> {
  const all = [...slots];
  await Promise.all(
    all.map(async (slot) => {
      const started = slot.started;
      close(slot);
      // One still starting is stopped when it starts (`close`); waiting for
      // it could wait for ever.
      if (!started) return;
      try {
        await (await slot.worker).terminate();
      } catch {
        // Already gone.
      }
    })
  );
}

/** How many workers are kept now (tests). */
export function ocrWorkerCount(): number {
  return slots.length;
}
