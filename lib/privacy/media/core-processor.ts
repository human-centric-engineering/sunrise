/**
 * `core.media` — Sunrise's own media processor (§129).
 *
 * Reads a chat attachment in this process and sends it nowhere: a PDF's text
 * layer and a DOCX through the knowledge parsers (`parseDocument`), plain
 * text, CSV and markdown by decoding them as UTF-8, exactly as the provider
 * adapters used to send them. It only reads: what is done with the text
 * (detecting, masking, refusing) is core's privacy stage, through
 * `lib/orchestration/privacy/attachments.ts`.
 *
 * **A PDF with no text layer is unreadable** (owner ruling 2, 16 Dec 2026):
 * its pages are not turned into images and read. A PDF with a text layer
 * whose some pages carry none is read, and those pages are named in
 * `pagesWithoutText`, so the reader can be told what was not sent.
 *
 * **Images are unreadable here** until OCR arrives (task 2 of §129, which
 * fills {@link readImage}). An app that reads images, or scanned PDFs, now
 * registers its own processor for those types (`registerMediaProcessor()`),
 * and it is asked before this one.
 *
 * The parsers are imported when a file is first read, not with the registry:
 * the PDF parser loads `pdf-parse` and a canvas, and the registry is imported
 * by every provider call.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images and documents*
 */
import type {
  MediaInput,
  MediaProcessor,
  MediaReadContext,
  MediaReadResult,
} from '@/lib/privacy/adapters/types';
import { measureZip } from '@/lib/privacy/media/zip-limit';

export const CORE_MEDIA_PROCESSOR_ID = 'core.media';

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Read by decoding them as UTF-8: what the user uploaded is what the model reads. */
const TEXT_TYPES = ['text/plain', 'text/csv', 'text/markdown'] as const;

/** The image types a chat accepts. Unreadable until OCR (task 2). */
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

async function readWithParser(input: MediaInput): Promise<MediaReadResult> {
  if (input.mediaType === DOCX) {
    const measured = measureZip(asBuffer(input.bytes), MAX_DOCX_INFLATED_BYTES);
    if (measured.kind === 'too_large') return { kind: 'unreadable', reason: 'too_large' };
    if (measured.kind === 'unreadable') return { kind: 'unreadable', reason: 'corrupt' };
  }
  const { parseDocument } = await import('@/lib/orchestration/knowledge/parsers');
  let parsed;
  try {
    // Never the upload's own name: it is the user's, and the parser logs it.
    parsed = await parseDocument(asBuffer(input.bytes), PARSER_NAME[input.mediaType]);
  } catch (err) {
    return {
      kind: 'unreadable',
      reason: 'corrupt',
      detail: err instanceof Error ? err.name : typeof err,
    };
  }
  const text = parsed.fullText.trim();
  if (input.mediaType !== PDF) return { kind: 'document', text };
  const pages = parsed.pageInfo ?? [];
  if (text.length < MIN_PDF_TEXT && pages.every((p) => !p.hasText)) {
    return { kind: 'unreadable', reason: 'no_text_layer' };
  }
  const pagesWithoutText = pages.filter((p) => !p.hasText).map((p) => p.num);
  return {
    kind: 'document',
    text,
    ...(pagesWithoutText.length > 0 ? { pagesWithoutText } : {}),
  };
}

/**
 * Read an image's words. Core reads none yet: every image is unreadable
 * until task 2 of §129 fills this with OCR, returning a {@link MediaReadResult}
 * of kind `image` (words, boxes in the image's pixels from its top-left, and
 * each word's confidence).
 */
export function readImage(_input: MediaInput, _ctx: MediaReadContext): Promise<MediaReadResult> {
  return Promise.resolve({ kind: 'unreadable', reason: 'unsupported' });
}

export function coreMediaProcessor(): MediaProcessor {
  return {
    id: CORE_MEDIA_PROCESSOR_ID,
    egress: 'in_process',
    mediaTypes: [PDF, DOCX, ...TEXT_TYPES, ...CORE_IMAGE_TYPES],
    read(input: MediaInput, ctx: MediaReadContext): Promise<MediaReadResult> {
      if (input.mediaType.startsWith('image/')) return readImage(input, ctx);
      if (TEXT_TYPES.some((t) => t === input.mediaType)) {
        return Promise.resolve({
          kind: 'document',
          text: asBuffer(input.bytes).toString('utf-8'),
        });
      }
      if (input.mediaType === PDF || input.mediaType === DOCX) return readWithParser(input);
      return Promise.resolve({ kind: 'unreadable', reason: 'unsupported' });
    },
  };
}
