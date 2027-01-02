/**
 * The worker process that opens a chat attachment's PDF or DOCX (§129 t-1261).
 *
 * Started by `lib/privacy/media/documents.ts` as a child process, with its
 * own heap limit and an empty environment; never imported. It runs the
 * parsing libraries and nothing else: `pdf-parse` (over `pdfjs-dist`, with
 * the `@napi-rs/canvas` globals pdfjs needs) for a PDF, `mammoth` for a DOCX.
 * What it reads is handed back raw: a PDF's pages, which the knowledge
 * parsers' own shaping (`shapePdf`) turns into text on the main thread, and a
 * DOCX's words as plain text.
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

// Relative, not `@/`: Node runs this file as it is, with no bundler to resolve the alias.
import { startWatchdog } from './document-worker-watchdog.mjs';

/** The most characters a file's text may come to before it is refused as too large (`documents.ts`). */
const MAX_TEXT_CHARS = Number(process.argv[2]);

let pdfParse = null;
let mammoth = null;

async function loadPdfParse() {
  if (pdfParse) return pdfParse;
  // A fresh process: none of these globals exist yet.
  const canvas = await import('@napi-rs/canvas');
  globalThis.DOMMatrix = canvas.DOMMatrix;
  globalThis.Path2D = canvas.Path2D;
  globalThis.ImageData = canvas.ImageData;
  // Before pdf-parse loads: pdfjs memoises its worker lookup on first use,
  // and with this set it never resolves a worker file of its own.
  globalThis.pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.mjs');
  pdfParse = await import('pdf-parse');
  return pdfParse;
}

async function loadMammoth() {
  if (mammoth) return mammoth;
  // CommonJS, so its exports are the default.
  mammoth = (await import('mammoth')).default;
  return mammoth;
}

class TooLargeError extends Error {
  constructor() {
    super('the text is too large');
    this.name = 'TooLargeError';
  }
}

/**
 * A library could not be loaded: a build that left it out of the trace. Said
 * apart from a file the library could not open, so the web process does not
 * blame every user's file for a broken build.
 */
class LoadError extends Error {
  constructor(cause) {
    super('a parsing library could not be loaded', { cause });
    this.name = 'LoadError';
  }
}

async function load(loader) {
  try {
    return await loader();
  } catch (err) {
    throw new LoadError(err);
  }
}

function checkSize(chars) {
  if (chars > MAX_TEXT_CHARS) throw new TooLargeError();
}

async function readPdf(bytes) {
  const { PDFParse } = await load(loadPdfParse);
  const parser = new PDFParse({ data: bytes });
  try {
    // One after the other, never side by side: see `parsePdf`.
    const info = await parser.getInfo();
    const text = await parser.getText();
    // Handed over as the library gave them: the web process checks the
    // reply's shape (`documents.ts`) and the shaping reads them as it reads
    // an upload's (`shapePdf`), Title and Author only when they are strings.
    // A page's number or text, or the pages themselves, may be missing:
    // `shapePdf` numbers and empties them as it does for an upload.
    const pages = (text.pages ?? []).map((p) => ({ num: p.num, text: p.text }));
    // The joined text is the pages again: the larger of the two, not their sum.
    const pagesChars = pages.reduce((n, p) => n + (p.text ?? '').length, 0);
    checkSize(Math.max((text.text ?? '').length, pagesChars));
    return {
      kind: 'pdf',
      info: { Title: info.info?.Title, Author: info.info?.Author },
      total: info.total,
      text: text.text,
      pages,
    };
  } finally {
    try {
      await parser.destroy();
    } catch {
      // Already torn down.
    }
  }
}

async function readDocx(bytes) {
  const lib = await load(loadMammoth);
  // The file's words as plain text, not mammoth's markdown. Markdown escapes
  // punctuation (`jane\\.doe@example\\.com`, `12\\-34\\-56`), which no detector
  // matches, so an address or a card number would go on unmasked; it writes
  // each picture in as a base64 data URI, bytes nothing can check; and the
  // knowledge parsers' shaping drops heading lines from it. Plain text has
  // every paragraph, headings included, and no pictures.
  const result = await lib.extractRawText({ buffer: Buffer.from(bytes) });
  checkSize(result.value.length);
  // The web process keeps each message's type and text and drops the rest.
  return { kind: 'docx', text: result.value, messages: result.messages };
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
      loadFailed: err instanceof LoadError,
      errorName: err instanceof Error ? err.name : typeof err,
    });
  } finally {
    watchdog.ended();
  }
});
