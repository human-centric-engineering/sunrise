/**
 * The worker process that opens a chat attachment's PDF or DOCX (§129 t-1261).
 *
 * Started by `lib/privacy/media/documents.ts` as a child process, with its
 * own heap limit and an empty environment; never imported. It runs the
 * parsing libraries and nothing else: `pdf-parse` (over `pdfjs-dist`, with
 * the `@napi-rs/canvas` globals pdfjs needs) for a PDF, `mammoth` for a DOCX.
 * What it reads is handed back raw, and the knowledge parsers' own shaping
 * (`shapePdf`, `shapeDocx`) turns it into text on the main thread, so a file
 * reads exactly as it did when it was parsed there.
 *
 * Plain JavaScript on purpose: a child process needs a real file on disk in every
 * build (the standalone output, the Docker image, a Vercel function), and
 * Next bundles `lib/**` TypeScript into chunks that have none. The imports
 * are literal specifiers resolved from this file's own place, so Node finds
 * them in `node_modules` beside the build and the file tracer can follow them;
 * `next.config.js` carries this file and everything it loads into the output,
 * and `tests/unit/next-config-document-worker-trace.test.ts` checks it does.
 *
 * It shares no globals with the web process, so the canvas polyfill and
 * pdfjs's own worker registration (`lib/orchestration/knowledge/parsers/pdf-parser.ts`
 * explains both) are set up again here.
 *
 * Nothing here logs: the web process logs a failure by its reason, and a
 * file's content never leaves this process except as the reply. When the web
 * process goes, so does this one (`disconnect`).
 */
import { Buffer } from 'node:buffer';

import { startWatchdog } from './document-worker-watchdog.mjs';

/** The most characters a file's text may come to before it is refused as too large (`documents.ts`). */
const MAX_TEXT_CHARS = Number(process.argv[2]);

let pdfParse = null;
let mammoth = null;

async function loadPdfParse() {
  if (pdfParse) return pdfParse;
  if (typeof globalThis.DOMMatrix === 'undefined') {
    const canvas = await import('@napi-rs/canvas');
    globalThis.DOMMatrix = canvas.DOMMatrix;
    globalThis.Path2D = canvas.Path2D;
    globalThis.ImageData = canvas.ImageData;
  }
  // Before pdf-parse loads: pdfjs memoises its worker lookup on first use,
  // and with this set it never resolves a worker file of its own.
  if (typeof globalThis.pdfjsWorker === 'undefined') {
    globalThis.pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.mjs');
  }
  pdfParse = await import('pdf-parse');
  return pdfParse;
}

async function loadMammoth() {
  if (mammoth) return mammoth;
  const mod = await import('mammoth');
  mammoth = mod.default ?? mod;
  return mammoth;
}

class TooLargeError extends Error {
  constructor() {
    super('the text is too large');
    this.name = 'TooLargeError';
  }
}

function checkSize(chars) {
  if (Number.isFinite(MAX_TEXT_CHARS) && chars > MAX_TEXT_CHARS) throw new TooLargeError();
}

function asString(value) {
  return typeof value === 'string' ? value : undefined;
}

async function readPdf(bytes) {
  const { PDFParse } = await loadPdfParse();
  const parser = new PDFParse({ data: bytes });
  try {
    // One after the other, never side by side: see `parsePdf`.
    const info = await parser.getInfo();
    const text = await parser.getText();
    const pages = (text.pages ?? []).map((p, i) => ({
      num: typeof p.num === 'number' ? p.num : i + 1,
      text: typeof p.text === 'string' ? p.text : '',
    }));
    const rawText = typeof text.text === 'string' ? text.text : '';
    checkSize(rawText.length + pages.reduce((n, p) => n + p.text.length, 0));
    const meta = info.info && typeof info.info === 'object' ? info.info : {};
    return {
      kind: 'pdf',
      info: { Title: asString(meta.Title), Author: asString(meta.Author) },
      total: typeof info.total === 'number' ? info.total : undefined,
      text: rawText,
      pages,
    };
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

async function readDocx(bytes) {
  const lib = await loadMammoth();
  const result = await lib.convertToMarkdown({ buffer: Buffer.from(bytes) });
  const markdown = typeof result.value === 'string' ? result.value : '';
  checkSize(markdown.length);
  return {
    kind: 'docx',
    markdown,
    messages: (result.messages ?? []).map((m) => ({
      type: String(m.type),
      message: String(m.message),
    })),
  };
}

/** This process's resident memory, so the web process can retire a worker a large file left big. */
function rssMb() {
  return Math.round(process.memoryUsage.rss() / (1024 * 1024));
}

// Ends this process if the web process goes mid-parse, or a parse outlives
// the backstop: a parse that spins holds this thread, so it cannot hear either.
const watchdog = startWatchdog();

// The web process went (it crashed, or was stopped): nothing is left to read for.
process.on('disconnect', () => process.exit(0));

process.on('message', async (job) => {
  watchdog.started();
  try {
    const bytes = new Uint8Array(job.bytes);
    const result = job.kind === 'pdf' ? await readPdf(bytes) : await readDocx(bytes);
    process.send({ id: job.id, ok: true, result, rssMb: rssMb() });
  } catch (err) {
    process.send({
      id: job.id,
      ok: false,
      rssMb: rssMb(),
      tooLarge: err instanceof TooLargeError,
      errorName: err instanceof Error ? err.name : typeof err,
    });
  } finally {
    watchdog.ended();
  }
});
