/**
 * `core.media` — Sunrise's own media processor (§129).
 *
 * Reads a chat attachment on this server and sends it nowhere: a PDF's text
 * layer and a DOCX with the knowledge parsers' libraries in a worker process
 * (`documents.ts`: a hard time limit, a heap limit, two at once, t-1261),
 * a PDF shaped as `parseDocument` shapes it and a DOCX as plain text; plain
 * text, CSV and markdown by decoding them (UTF-8, or UTF-16 by its byte-order
 * mark).
 * It only reads: what is done with the text (detecting, masking, refusing) is
 * core's privacy stage, through `lib/orchestration/privacy/attachments.ts`.
 *
 * **A PDF with no text layer is unreadable** (owner ruling 2, 16 Dec 2026):
 * its pages are not turned into images and read. A PDF with a text layer
 * whose some pages carry none is read, and those pages are named in
 * `pagesWithoutText`, so the reader can be told what was not sent.
 *
 * **Images are read with OCR** ({@link readImage}): `tesseract.js` with its
 * English data, in worker threads of this process, loading nothing from the
 * network (t-1258). Core reads English only. An app that reads other
 * languages, or scanned PDFs, registers its own processor for those types
 * (`registerMediaProcessor()`), and it is asked before this one.
 *
 * The document worker's pool, the parsers' shaping, `sharp` and the OCR
 * engine are imported when a file is first read, not with the registry: the
 * registry is imported by every provider call.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images and documents*
 */
import type {
  MediaInput,
  MediaProcessor,
  MediaReadContext,
  MediaReadResult,
} from '@/lib/privacy/adapters/types';
import type { DocumentReadFailure } from '@/lib/privacy/media/documents';
import { measureZip } from '@/lib/privacy/media/zip-limit';

export const CORE_MEDIA_PROCESSOR_ID = 'core.media';

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Read by decoding them as UTF-8: what the user uploaded is what the model reads. */
const TEXT_TYPES = ['text/plain', 'text/csv', 'text/markdown'] as const;

/** The image types a chat accepts, read with OCR. */
export const CORE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;

/**
 * Below this many characters of text, a PDF counts as having no text layer:
 * the knowledge parser's own threshold for a scanned page and document.
 */
const MIN_PDF_TEXT = 50;

/**
 * The most a DOCX may inflate to before it is parsed. A chat attachment is
 * untrusted and the parser inflates the whole archive in this process, so a
 * small file that inflates past this is `too_large`, not parsed. Real
 * documents of the 5 MB a chat accepts inflate to a few times that.
 */
export const MAX_DOCX_INFLATED_BYTES = 50 * 1024 * 1024;

/** The parser picks its format from the extension, so the name is made from the media type. */
const PARSER_NAME: Record<string, string> = { [PDF]: 'attachment.pdf', [DOCX]: 'attachment.docx' };

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** How a failure in the document worker reads as an unreadable file. */
function unreadableDocument(err: {
  reason: DocumentReadFailure;
  errorName?: string;
}): MediaReadResult {
  switch (err.reason) {
    case 'threw':
      // The library could not open it, as when it was parsed in process.
      return unreadable('corrupt', err.errorName);
    case 'too_large':
      return unreadable('too_large', 'text too large');
    case 'out_of_memory':
      return unreadable('too_large', 'memory limit');
    default:
      return unreadable('other', `document ${err.reason}`);
  }
}

/**
 * Read a PDF or DOCX: the library runs in a worker process
 * (`lib/privacy/media/documents.ts`), never on the request thread, under a
 * hard time limit and a heap limit. A PDF's pages are shaped here by the
 * knowledge parsers' own `shapePdf`, so its text is what `parseDocument`
 * gives; a DOCX's words come back as plain text.
 */
async function readWithParser(input: MediaInput, ctx: MediaReadContext): Promise<MediaReadResult> {
  if (input.mediaType === DOCX) {
    const measured = measureZip(asBuffer(input.bytes), MAX_DOCX_INFLATED_BYTES);
    if (measured.kind === 'too_large') return { kind: 'unreadable', reason: 'too_large' };
    if (measured.kind === 'unreadable') return { kind: 'unreadable', reason: 'corrupt' };
  }
  const [
    { readDocumentInWorker, DocumentReadFailedError, DOCUMENT_PARSE_TIMEOUT_MS },
    { shapePdf },
  ] = await Promise.all([
    import('@/lib/privacy/media/documents'),
    import('@/lib/orchestration/knowledge/parsers/pdf-parser'),
  ]);
  let parsed;
  try {
    const raw = await readDocumentInWorker(input.mediaType === PDF ? 'pdf' : 'docx', input.bytes, {
      signal: ctx.signal,
      timeoutMs: DOCUMENT_PARSE_TIMEOUT_MS,
    });
    // A DOCX's words come back as plain text, as written: not markdown,
    // whose escapes (`jane\\.doe@example\\.com`) no detector matches, and with
    // no picture in it (`document-worker.mjs`).
    if (raw.kind === 'docx') return { kind: 'document', text: raw.text.trim() };
    // Never the upload's own name: it is the user's.
    parsed = shapePdf(raw, PARSER_NAME[PDF]);
  } catch (err) {
    if (err instanceof DocumentReadFailedError) return unreadableDocument(err);
    // Shaping threw: as when the parser threw in process.
    return unreadable('corrupt', err instanceof Error ? err.name : typeof err);
  }
  const text = parsed.fullText.trim();
  const pages = parsed.pageInfo ?? [];
  if (text.length < MIN_PDF_TEXT && pages.every((p) => !p.hasText)) {
    return { kind: 'unreadable', reason: 'no_text_layer' };
  }
  // Only a page with no text at all: a short page (a title, a signature
  // line) has its words in `text`, and the note the chat adds says a listed
  // page's content "was not sent".
  const pagesWithoutText = pages.filter((p) => p.charCount === 0).map((p) => p.num);
  return {
    kind: 'document',
    text,
    ...(pagesWithoutText.length > 0 ? { pagesWithoutText } : {}),
  };
}

/**
 * The longest side an image is read at. A larger image is shrunk to it for
 * the engine only, and the boxes scaled back to the stored image: past it,
 * reading takes longer and finds no more in printed text a chat would send.
 */
export const MAX_OCR_SIDE = 4096;

/**
 * How long one image may take to read once it has a worker. Inside the media
 * processor's own timeout (15 s by default), which also bounds the wait for a
 * worker, so a worker is closed before the runner gives up on the read.
 */
export const OCR_TIMEOUT_MS = 12_000;

function unreadable(
  reason: Extract<MediaReadResult, { kind: 'unreadable' }>['reason'],
  detail?: string
): MediaReadResult {
  return { kind: 'unreadable', reason, ...(detail !== undefined ? { detail } : {}) };
}

/**
 * Read an image's words with OCR (`tesseract.js`, English, in this process:
 * `lib/privacy/media/ocr.ts`). The image is read upright, turned as its EXIF
 * orientation says, and the boxes are given back in pixels of the image as
 * stored, from its top-left, before any EXIF rotation; confidence 0–1. Whether the
 * words were read well enough to trust is decided by core, for every
 * processor alike (`assessReadability`), not here.
 *
 * Unreadable: a file `sharp` cannot decode (`corrupt`), more than
 * `MAX_IMAGE_PIXELS` (`too_large`), more than one frame (an animated GIF or
 * WebP: `unsupported`, since a word painted on one frame may show on the
 * next), and a read that failed or ran out of time (`other`).
 */
export async function readImage(
  input: MediaInput,
  ctx: MediaReadContext
): Promise<MediaReadResult> {
  const [
    { default: sharp },
    { MAX_IMAGE_PIXELS, unorientRect },
    { recognizeWords, OcrFailedError },
  ] = await Promise.all([
    import('sharp'),
    import('@/lib/privacy/media/paint'),
    import('@/lib/privacy/media/ocr'),
  ]);
  const options = { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'error' as const };
  const bytes = asBuffer(input.bytes);
  let png: { data: Buffer; info: { width: number; height: number } };
  let width: number;
  let height: number;
  let orientation = 1;
  try {
    const meta = await sharp(bytes, options).metadata();
    if (!meta.width || !meta.height) return unreadable('corrupt');
    width = meta.width;
    height = meta.height;
    if (width * height > MAX_IMAGE_PIXELS) return unreadable('too_large');
    if ((meta.pages ?? 1) > 1) return unreadable('unsupported', 'more than one frame');
    // Upright, as a viewer shows it (a phone photo is often stored on its
    // side with an EXIF orientation), so the engine reads it the right way
    // up; the boxes are turned back to stored pixels below. On white, so
    // transparent text is not read as black on black.
    orientation = meta.orientation ?? 1;
    let pipeline = sharp(bytes, options).autoOrient().flatten({ background: '#ffffff' });
    if (Math.max(width, height) > MAX_OCR_SIDE) {
      pipeline = pipeline.resize({ width: MAX_OCR_SIDE, height: MAX_OCR_SIDE, fit: 'inside' });
    }
    png = await pipeline.png().toBuffer({ resolveWithObject: true });
  } catch (err) {
    const tooLarge = err instanceof Error && /pixel limit/i.test(err.message);
    return unreadable(
      tooLarge ? 'too_large' : 'corrupt',
      err instanceof Error ? err.name : undefined
    );
  }
  let read;
  try {
    read = await recognizeWords(png.data, { signal: ctx.signal, timeoutMs: OCR_TIMEOUT_MS });
  } catch (err) {
    return unreadable('other', err instanceof OcrFailedError ? `OCR ${err.reason}` : 'OCR failed');
  }
  // The upright image's size, before any shrinking for the engine.
  const turned = orientation >= 5 && orientation <= 8;
  const uprightW = turned ? height : width;
  const uprightH = turned ? width : height;
  const sx = uprightW / png.info.width;
  const sy = uprightH / png.info.height;
  const words = read.map((w) => {
    // Scaled back to the upright image, outward, and kept inside it; then
    // turned back to stored pixels.
    const x0 = Math.max(0, Math.min(uprightW, Math.floor(w.x0 * sx)));
    const y0 = Math.max(0, Math.min(uprightH, Math.floor(w.y0 * sy)));
    const x1 = Math.max(x0, Math.min(uprightW, Math.ceil(w.x1 * sx)));
    const y1 = Math.max(y0, Math.min(uprightH, Math.ceil(w.y1 * sy)));
    const r = unorientRect(
      { left: x0, top: y0, width: x1 - x0, height: y1 - y0 },
      orientation,
      width,
      height
    );
    return {
      text: w.text,
      box: { x: r.left, y: r.top, width: r.width, height: r.height },
      confidence: Math.max(0, Math.min(1, w.confidence / 100)),
    };
  });
  return { kind: 'image', width, height, words };
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Decode a text, CSV or markdown file. UTF-8, or UTF-16 by its byte-order
 * mark (what Excel's "Unicode Text" and Notepad's "Unicode" write). Bytes that
 * are neither are `unreadable`, never decoded as UTF-8 anyway: UTF-16 read
 * as UTF-8 puts a NUL after every character, no detector matches anything in
 * it, and the file would go on unmasked as text that looks checked.
 */
function readText(bytes: Buffer): MediaReadResult {
  let text: string;
  try {
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      text = new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2));
    } else {
      const body = bytes.subarray(0, 3).equals(UTF8_BOM) ? bytes.subarray(3) : bytes;
      text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    }
  } catch {
    return unreadable('unsupported', 'not UTF-8 or UTF-16 text');
  }
  // UTF-16 with no byte-order mark decodes as UTF-8 full of NULs; so does a binary file.
  if (text.includes('\u0000')) return unreadable('unsupported', 'not text');
  return { kind: 'document', text };
}

export function coreMediaProcessor(): MediaProcessor {
  return {
    id: CORE_MEDIA_PROCESSOR_ID,
    egress: 'in_process',
    mediaTypes: [PDF, DOCX, ...TEXT_TYPES, ...CORE_IMAGE_TYPES],
    read(input: MediaInput, ctx: MediaReadContext): Promise<MediaReadResult> {
      if (input.mediaType.startsWith('image/')) return readImage(input, ctx);
      if (TEXT_TYPES.some((t) => t === input.mediaType)) {
        return Promise.resolve(readText(asBuffer(input.bytes)));
      }
      if (input.mediaType === PDF || input.mediaType === DOCX) return readWithParser(input, ctx);
      return Promise.resolve({ kind: 'unreadable', reason: 'unsupported' });
    },
  };
}
