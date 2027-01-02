// @vitest-environment node
/**
 * Tests: the document worker's text limit and a library that will not load
 * (§129 t-1261), with `document-worker.mjs` run in this process as in
 * `document-worker.test.ts`, but started with a 100-character limit and with
 * `mammoth` made to fail to import, as a build that left it out would.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { makeDocx, makePdf } from '@/tests/helpers/attachment-files';

vi.mock('mammoth', () => {
  throw new Error("Cannot find package 'mammoth'");
});

type Handler = (job: unknown) => Promise<void>;
type Listener = (...args: unknown[]) => void;

let handler: Handler | null = null;
const replies: Record<string, unknown>[] = [];

beforeAll(async () => {
  const realOn = process.on.bind(process);
  const onSpy = vi.spyOn(process, 'on').mockImplementation(((event: string, fn: Listener) => {
    if (event === 'message') handler = fn as unknown as Handler;
    else if (event !== 'disconnect') realOn(event, fn);
    return process;
  }) as typeof process.on);
  const argv = process.argv;
  process.argv = [argv[0], 'document-worker.mjs', '100'];
  await import('@/lib/privacy/media/document-worker.mjs');
  process.argv = argv;
  onSpy.mockRestore();
}, 30_000);

async function run(job: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!handler) throw new Error('the worker registered no message handler');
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
  const before = replies.length;
  try {
    await handler(job);
  } finally {
    spy.mockRestore();
  }
  const reply = replies[before];
  if (!reply) throw new Error('the worker sent no reply');
  return reply;
}

describe('document-worker.mjs: the text limit', () => {
  it("counts a PDF's text once, not once for the pages and again for the joined text", async () => {
    // About 60 characters: under the 100 limit, over it if counted twice.
    const reply = await run({
      id: 1,
      kind: 'pdf',
      bytes: makePdf([['Sixty characters of text on this one page, near enough.']]),
    });

    expect(reply).toMatchObject({ id: 1, ok: true });
  }, 30_000);

  it('refuses a PDF whose text passes the limit as too large', async () => {
    const reply = await run({
      id: 2,
      kind: 'pdf',
      bytes: makePdf([
        [
          'A first line of text that is quite long indeed, really.',
          'And a second line, long enough to pass one hundred.',
        ],
      ]),
    });

    expect(reply).toMatchObject({ id: 2, ok: false, tooLarge: true, loadFailed: false });
  }, 30_000);
});

describe('document-worker.mjs: a library that will not load', () => {
  it('says the library failed to load, not that the file could not be opened', async () => {
    const reply = await run({ id: 3, kind: 'docx', bytes: makeDocx(['Staff record']) });

    expect(reply).toMatchObject({ id: 3, ok: false, loadFailed: true, errorName: 'LoadError' });
  });
});
