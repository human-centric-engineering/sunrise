// @vitest-environment node
/**
 * Tests: lib/privacy/media/ocr.ts — core's OCR workers (§129 t-1258), with
 * `tesseract.js` replaced by a stand-in whose workers a case drives: how many
 * are kept, that they are reused and closed when idle, and that a read that
 * times out, is abandoned, fails or whose thread crashes is a failure (never
 * words) that closes its worker. The real engine runs in
 * `core-processor-images.test.ts` and `ocr-network.test.ts`.
 */
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeWorker {
  worker: EventEmitter;
  recognize: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
}

const engine = vi.hoisted(() => ({
  created: [] as FakeWorker[],
  options: [] as Record<string, unknown>[],
  /** What each new worker's `recognize` does. */
  recognize: null as null | (() => Promise<unknown>),
  /** What `createWorker` does: resolve, reject, never settle, or wait for `release`. */
  start: 'resolve',
  /** Starts left waiting under 'deferred': call one to let that worker start. */
  release: [] as (() => void)[],
  /** Whether new fakes carry the thread (`worker`) the library exposes. */
  withThread: true,
}));

vi.mock('tesseract.js', () => {
  const createWorker = vi.fn(
    async (_lang: string, _oem: number, options: Record<string, unknown>) => {
      engine.options.push(options);
      if (engine.start === 'hang') return new Promise(() => undefined);
      if (engine.start === 'reject') throw new Error('could not load the model');
      if (engine.start === 'deferred') {
        await new Promise<void>((resolve) => engine.release.push(resolve));
      }
      const fake: FakeWorker = {
        worker: new EventEmitter(),
        recognize: vi.fn(() => (engine.recognize ? engine.recognize() : Promise.resolve(page))),
        terminate: vi.fn(async () => undefined),
      };
      engine.created.push(fake);
      if (!engine.withThread) return { recognize: fake.recognize, terminate: fake.terminate };
      return fake;
    }
  );
  const api = { createWorker, OEM: { LSTM_ONLY: 1 } };
  return { ...api, default: api };
});
const files = vi.hoisted(() => ({ missing: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const access = vi.fn(async (p: string) => {
    if (files.missing) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return real.access(p);
  });
  return { ...real, access, default: { ...real, access } };
});
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const page = {
  data: {
    blocks: [
      {
        paragraphs: [
          {
            lines: [
              {
                words: [{ text: 'Hello', confidence: 93, bbox: { x0: 1, y0: 2, x1: 30, y1: 12 } }],
              },
              {
                words: [{ text: 'world', confidence: 88, bbox: { x0: 1, y0: 20, x1: 31, y1: 30 } }],
              },
            ],
          },
        ],
      },
    ],
  },
};

import {
  closeOcrWorkers,
  MAX_OCR_WORKERS,
  OCR_IDLE_MS,
  OcrFailedError,
  ocrPaths,
  ocrWorkerCount,
  recognizeWords,
} from '@/lib/privacy/media/ocr';

const IMAGE = Buffer.from('png');
const live = () => new AbortController().signal;

beforeEach(() => {
  engine.created.length = 0;
  engine.options.length = 0;
  engine.recognize = null;
  engine.start = 'resolve';
  engine.release.length = 0;
  engine.withThread = true;
  files.missing = false;
});

afterEach(async () => {
  vi.useRealTimers();
  await closeOcrWorkers();
});

describe('starting the engine', () => {
  it('gives it local paths for the model, the worker script and the engine, and no cache', async () => {
    await recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 });

    const options = engine.options[0];
    const paths = ocrPaths();
    expect(options).toMatchObject({ ...paths, cacheMethod: 'none', gzip: true });
    for (const p of [paths.langPath, paths.workerPath, paths.corePath]) {
      expect(p.startsWith('/')).toBe(true);
      expect(existsSync(p)).toBe(true);
    }
    expect(existsSync(`${paths.langPath}/eng.traineddata.gz`)).toBe(true);
  });
});

describe('recognizeWords', () => {
  it('returns every word in reading order, with its box and confidence as the engine gave them', async () => {
    const words = await recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 });

    expect(words).toEqual([
      { text: 'Hello', confidence: 93, x0: 1, y0: 2, x1: 30, y1: 12 },
      { text: 'world', confidence: 88, x0: 1, y0: 20, x1: 31, y1: 30 },
    ]);
  });

  it('keeps a worker for the next read rather than starting another', async () => {
    await recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 });
    await recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 });

    expect(engine.created).toHaveLength(1);
    expect(engine.created[0].recognize).toHaveBeenCalledTimes(2);
    expect(ocrWorkerCount()).toBe(1);
  });

  it(`starts at most ${MAX_OCR_WORKERS} workers; a third read waits for one to come free`, async () => {
    const pending: (() => void)[] = [];
    engine.recognize = () => new Promise((resolve) => pending.push(() => resolve(page)));
    const reads = [1, 2, 3].map(() => recognizeWords(IMAGE, { signal: live(), timeoutMs: 5_000 }));
    await vi.waitFor(() => expect(pending).toHaveLength(MAX_OCR_WORKERS));

    expect(engine.created).toHaveLength(MAX_OCR_WORKERS);
    pending.shift()?.();
    await vi.waitFor(() => expect(pending).toHaveLength(MAX_OCR_WORKERS));
    pending.splice(0).forEach((done) => done());
    await expect(Promise.all(reads)).resolves.toHaveLength(3);
    expect(engine.created).toHaveLength(MAX_OCR_WORKERS);
  });

  it('closes a worker left idle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 });
    expect(ocrWorkerCount()).toBe(1);

    vi.advanceTimersByTime(OCR_IDLE_MS + 1);

    expect(ocrWorkerCount()).toBe(0);
    await vi.waitFor(() => expect(engine.created[0].terminate).toHaveBeenCalled());
  });

  it('fails with timeout, never words, when a read runs past its limit, and closes that worker', async () => {
    engine.recognize = () => new Promise(() => undefined);

    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 50 })).rejects.toMatchObject({
      name: 'OcrFailedError',
      reason: 'timeout',
    });
    expect(engine.created[0].terminate).toHaveBeenCalled();
    expect(ocrWorkerCount()).toBe(0);

    // The next read starts a new worker.
    engine.recognize = null;
    await recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 });
    expect(engine.created).toHaveLength(2);
  });

  it('fails with aborted when the turn is abandoned mid-read, and closes that worker', async () => {
    engine.recognize = () => new Promise(() => undefined);
    const controller = new AbortController();
    const read = recognizeWords(IMAGE, { signal: controller.signal, timeoutMs: 5_000 });
    await vi.waitFor(() => expect(engine.created[0]?.recognize).toHaveBeenCalled());

    controller.abort();

    await expect(read).rejects.toMatchObject({ reason: 'aborted' });
    expect(engine.created[0].terminate).toHaveBeenCalled();
  });

  it('fails with failed when the engine rejects the read, and closes that worker', async () => {
    engine.recognize = () => Promise.reject(new Error('Error attempting to read image.'));

    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).rejects.toMatchObject(
      { reason: 'failed' }
    );
    expect(ocrWorkerCount()).toBe(0);
  });

  it('fails at once when the worker thread crashes mid-read, without waiting for the time limit', async () => {
    engine.recognize = () => new Promise(() => undefined);
    const started = Date.now();
    const read = recognizeWords(IMAGE, { signal: live(), timeoutMs: 10_000 });
    await vi.waitFor(() => expect(engine.created[0]?.recognize).toHaveBeenCalled());

    engine.created[0].worker.emit('error', new Error('RuntimeError: unreachable'));

    await expect(read).rejects.toBeInstanceOf(OcrFailedError);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(ocrWorkerCount()).toBe(0);
  });

  it('returns no words for a page with no blocks', async () => {
    engine.recognize = () => Promise.resolve({ data: { blocks: null } });
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).resolves.toEqual([]);
  });

  it('fails with failed when the engine rejects with something that is not an Error', async () => {
    // A rejection that is not an Error is the case under test.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    engine.recognize = () => Promise.reject('broken');
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).rejects.toMatchObject(
      { reason: 'failed' }
    );
  });

  it('reads with a worker whose thread the library does not expose', async () => {
    engine.withThread = false;
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).resolves.toHaveLength(
      2
    );
  });

  it('fails, starting no thread, when the model file is missing', async () => {
    files.missing = true;
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).rejects.toMatchObject(
      { reason: 'failed' }
    );
    expect(engine.options).toHaveLength(0);
    expect(ocrWorkerCount()).toBe(0);
  });

  it('fails when the engine cannot start, and keeps no worker', async () => {
    engine.start = 'reject';
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).rejects.toMatchObject(
      { reason: 'failed' }
    );
    expect(ocrWorkerCount()).toBe(0);
  });

  it('fails with aborted when the turn is abandoned while waiting for a worker', async () => {
    engine.recognize = () => new Promise(() => undefined);
    const busy = [1, 2].map(() => recognizeWords(IMAGE, { signal: live(), timeoutMs: 300 }));
    await vi.waitFor(() => expect(engine.created).toHaveLength(MAX_OCR_WORKERS));
    const controller = new AbortController();
    const queued = recognizeWords(IMAGE, { signal: controller.signal, timeoutMs: 5_000 });

    controller.abort();

    await expect(queued).rejects.toMatchObject({ reason: 'aborted' });
    await Promise.allSettled(busy);
  });

  it('stops a worker that finishes starting after it was given up on, and starts new ones again', async () => {
    engine.start = 'deferred';
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 30 })).rejects.toMatchObject({
      reason: 'timeout',
    });
    engine.release.shift()?.();
    await vi.waitFor(() => expect(engine.created[0]?.terminate).toHaveBeenCalled());

    engine.start = 'resolve';
    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 1_000 })).resolves.toHaveLength(
      2
    );
  });

  it('closeOcrWorkers does not wait for a worker still starting, and fails the read waiting on it', async () => {
    engine.start = 'deferred';
    const read = recognizeWords(IMAGE, { signal: live(), timeoutMs: 5_000 });
    // Closed under it, the read fails at once: hold its outcome from now.
    const outcome = read.then(
      () => 'resolved',
      (err: unknown) => err
    );
    await vi.waitFor(() => expect(engine.release).toHaveLength(1));

    await closeOcrWorkers();
    expect(ocrWorkerCount()).toBe(0);

    engine.release.shift()?.();
    await vi.waitFor(() => expect(engine.created[0]?.terminate).toHaveBeenCalled());
    expect(await outcome).toBeInstanceOf(OcrFailedError);
  });

  it('starts the time limit once a worker is free: a read queued behind others is not failed for waiting', async () => {
    const pending: (() => void)[] = [];
    engine.recognize = () => new Promise((resolve) => pending.push(() => resolve(page)));
    const first = [1, 2].map(() => recognizeWords(IMAGE, { signal: live(), timeoutMs: 5_000 }));
    await vi.waitFor(() => expect(pending).toHaveLength(MAX_OCR_WORKERS));
    // Its own limit is 100 ms; it waits longer than that for a worker.
    const queued = recognizeWords(IMAGE, { signal: live(), timeoutMs: 100 });
    await new Promise((r) => setTimeout(r, 250));
    pending.shift()?.();
    await vi.waitFor(() => expect(pending).toHaveLength(MAX_OCR_WORKERS));
    pending.splice(0).forEach((done) => done());

    await expect(queued).resolves.toHaveLength(2);
    await Promise.all(first);
  });

  // Last: the workers it leaves starting are counted for the rest of the file.
  it('starts no more workers while ones that never finished starting are outstanding', async () => {
    engine.start = 'hang';
    for (let i = 0; i < MAX_OCR_WORKERS; i++) {
      await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 30 })).rejects.toMatchObject({
        reason: 'timeout',
      });
    }
    expect(engine.options).toHaveLength(MAX_OCR_WORKERS);

    await expect(recognizeWords(IMAGE, { signal: live(), timeoutMs: 30 })).rejects.toMatchObject({
      reason: 'failed',
    });
    expect(engine.options).toHaveLength(MAX_OCR_WORKERS);
  });
});
