// @vitest-environment node
/**
 * Tests: the document worker's own code (§129 t-1261),
 * `lib/privacy/media/document-worker.mjs` and its watchdog, run in this
 * process so what they do is seen line by line. Everything else proves them
 * in real child processes (`documents.test.ts`); here the entry's `message`
 * handler is captured as it registers, and its replies are caught on their
 * way out, while every other `process.on` and `process.send` (vitest's own,
 * whose workers talk over the same channel) passes through untouched.
 */
import { PDFParse } from 'pdf-parse';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { MAX_JOB_MS, startWatchdog } from '@/lib/privacy/media/document-worker-watchdog.mjs';
import { MAX_WORKER_TEXT_CHARS } from '@/lib/privacy/media/documents';
import { DOCX_MEDIA_TYPE, makeDocx, makePdf } from '@/tests/helpers/attachment-files';

type Handler = (job: unknown) => Promise<void>;
type Listener = (...args: unknown[]) => void;

let handler: Handler | null = null;
let disconnect: (() => void) | null = null;
const replies: Record<string, unknown>[] = [];

/**
 * Catch the worker's replies (they carry `rssMb`) and pass anything else to
 * the real `process.send`. Set per call: the config restores spies between tests.
 */
function catchReplies(): () => void {
  const realSend = process.send?.bind(process);
  const spy = vi.spyOn(process as Required<NodeJS.Process>, 'send').mockImplementation(((
    message: unknown,
    ...rest: never[]
  ) => {
    if (typeof message === 'object' && message !== null && 'rssMb' in message) {
      replies.push({ ...message });
      return true;
    }
    return realSend ? realSend(message, ...rest) : false;
  }) as NonNullable<typeof process.send>);
  return () => spy.mockRestore();
}

beforeAll(async () => {
  const realOn = process.on.bind(process);
  const onSpy = vi.spyOn(process, 'on').mockImplementation(((event: string, fn: Listener) => {
    if (event === 'message') handler = fn as unknown as Handler;
    else if (event === 'disconnect') disconnect = fn;
    else realOn(event, fn);
    return process;
  }) as typeof process.on);
  // The text limit, as `documents.ts` passes it on the worker's command line.
  const argv = process.argv;
  process.argv = [argv[0], 'document-worker.mjs', String(MAX_WORKER_TEXT_CHARS)];
  await import('@/lib/privacy/media/document-worker.mjs');
  process.argv = argv;
  onSpy.mockRestore();
}, 30_000);

async function run(job: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!handler) throw new Error('the worker registered no message handler');
  const before = replies.length;
  const release = catchReplies();
  try {
    await handler(job);
  } finally {
    release();
  }
  const reply = replies[before];
  if (!reply) throw new Error('the worker sent no reply');
  return reply;
}

const LINES = [
  'Quarterly report for the Northwood account.',
  'Contact Priya Shah about the renewal before Friday.',
];

describe('document-worker.mjs', () => {
  it('registers for jobs, and exits when the web process goes', () => {
    expect(handler).toBeTypeOf('function');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    disconnect?.();

    expect(exit).toHaveBeenCalledWith(0);
  });

  it("reads a PDF's info, page count and each page's text, and says how big it is", async () => {
    const reply = await run({ id: 1, kind: 'pdf', bytes: makePdf([LINES, ['Page two text']]) });

    expect(reply).toMatchObject({ id: 1, ok: true });
    const result = reply.result as {
      kind: string;
      total: number;
      pages: { num: number; text: string }[];
    };
    expect(result.kind).toBe('pdf');
    expect(result.total).toBe(2);
    expect(result.pages.map((p) => p.num)).toEqual([1, 2]);
    expect(result.pages[0].text).toContain('Priya Shah');
    expect(reply.rssMb).toBeGreaterThan(0);
  }, 30_000);

  it("reads a DOCX's words as plain text", async () => {
    const reply = await run({
      id: 2,
      kind: 'docx',
      bytes: makeDocx(['Staff record for Tomasz Nowak']),
    });

    expect(reply).toMatchObject({ id: 2, ok: true, result: { kind: 'docx' } });
    expect((reply.result as { text: string }).text).toContain('Tomasz Nowak');
    expect(DOCX_MEDIA_TYPE).toContain('wordprocessingml');
  });

  it('answers a file the library cannot open with the error class, not a crash', async () => {
    const reply = await run({ id: 3, kind: 'pdf', bytes: new TextEncoder().encode('not a pdf') });

    expect(reply).toMatchObject({
      id: 3,
      ok: false,
      tooLarge: false,
      errorName: 'InvalidPDFException',
    });
  });

  it('hands on a PDF whose library gave no pages and no joined text, for the shaping to empty', async () => {
    vi.spyOn(PDFParse.prototype, 'getText').mockResolvedValue({} as never);

    const reply = await run({ id: 5, kind: 'pdf', bytes: makePdf([LINES]) });

    expect(reply).toMatchObject({ id: 5, ok: true, result: { kind: 'pdf', pages: [] } });
    expect((reply.result as { text?: string }).text).toBeUndefined();
  });

  it('counts a page with no text as nothing, and keeps it', async () => {
    vi.spyOn(PDFParse.prototype, 'getText').mockResolvedValue({
      text: 'Page one.',
      pages: [{ num: 1, text: 'Page one.' }, { num: 2 }],
    } as never);

    const reply = await run({ id: 6, kind: 'pdf', bytes: makePdf([LINES]) });

    expect(reply).toMatchObject({
      id: 6,
      ok: true,
      result: { pages: [{ num: 1, text: 'Page one.' }, { num: 2 }] },
    });
  });

  it('names what was thrown when it is not an error', async () => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
    vi.spyOn(PDFParse.prototype, 'getInfo').mockImplementation(() => Promise.reject('broken'));

    const reply = await run({ id: 7, kind: 'pdf', bytes: makePdf([LINES]) });

    expect(reply).toMatchObject({ id: 7, ok: false, tooLarge: false, errorName: 'string' });
  });

  it('refuses text past the limit as too large', async () => {
    // One paragraph longer than the limit: the text carries it whole.
    const long = 'x'.repeat(MAX_WORKER_TEXT_CHARS + 1);
    const reply = await run({ id: 4, kind: 'docx', bytes: makeDocx([long]) });

    expect(reply).toMatchObject({ id: 4, ok: false, tooLarge: true });
  }, 60_000);
});

describe('document-worker-watchdog.mjs', () => {
  it('backstops a job well past the web process’s own 12 s', () => {
    expect(MAX_JOB_MS).toBe(60_000);
  });

  it('starts a thread that is told when a file starts and ends, and keeps nothing alive', async () => {
    const watchdog = startWatchdog();

    expect(() => {
      watchdog.started();
      watchdog.ended();
    }).not.toThrow();
    // A watchdog that fails is ignored, never thrown in the worker.
    expect(() => watchdog.thread.emit('error', new Error('watchdog failed'))).not.toThrow();
    await watchdog.thread.terminate();
  });
});
