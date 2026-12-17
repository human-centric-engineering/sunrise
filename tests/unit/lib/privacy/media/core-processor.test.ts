/**
 * Tests: `core.media`, Sunrise's own media processor (§129) — with the REAL
 * knowledge parsers over files generated in code (`tests/helpers/attachment-files.ts`),
 * so a PDF or DOCX really is parsed. Nothing here touches the network.
 */
import { describe, expect, it } from 'vitest';

import {
  CORE_IMAGE_TYPES,
  CORE_MEDIA_PROCESSOR_ID,
  coreMediaProcessor,
} from '@/lib/privacy/media/core-processor';
import type { MediaReadContext, MediaReadResult } from '@/lib/privacy/adapters/types';
import { DOCX_MEDIA_TYPE, makeDocx, makePdf } from '@/tests/helpers/attachment-files';

// PDF parsing can take a few seconds the first time the parser loads.
const SLOW = 30_000;

const PDF = 'application/pdf';

const ctx: MediaReadContext = { signal: new AbortController().signal, scopeId: 'conv-1' };

function read(mediaType: string, bytes: Uint8Array): Promise<MediaReadResult> {
  return coreMediaProcessor().read({ mediaType, bytes }, ctx);
}

/** Long enough that the PDF clears the parser's "has a text layer" threshold. */
const LINES = [
  'Quarterly report for the Northwood account.',
  'Contact Priya Shah about the renewal before Friday.',
  'The agreed budget is forty thousand pounds.',
];

describe('core.media: what it declares', () => {
  it('is an in-process processor with the core id, declaring documents, text and images', () => {
    const p = coreMediaProcessor();

    expect(p.id).toBe(CORE_MEDIA_PROCESSOR_ID);
    expect(p.id).toBe('core.media');
    expect(p.egress).toBe('in_process');
    expect(p.mediaTypes).toEqual(
      expect.arrayContaining([
        PDF,
        DOCX_MEDIA_TYPE,
        'text/plain',
        'text/csv',
        'text/markdown',
        ...CORE_IMAGE_TYPES,
      ])
    );
  });
});

describe('core.media: PDF', () => {
  it(
    'reads the text layer, with the seeded lines in the text and no pagesWithoutText',
    async () => {
      const result = await read(PDF, makePdf([LINES]));

      expect(result.kind).toBe('document');
      if (result.kind !== 'document') throw new Error('expected a document');
      expect(result.text).toContain('Contact Priya Shah about the renewal before Friday.');
      expect(result.text).toContain('forty thousand pounds');
      expect(result).not.toHaveProperty('pagesWithoutText');
    },
    SLOW
  );

  it(
    'is unreadable with no_text_layer when its only page carries no text',
    async () => {
      const result = await read(PDF, makePdf([null]));

      expect(result).toEqual({ kind: 'unreadable', reason: 'no_text_layer' });
    },
    SLOW
  );

  it(
    'reads the pages that have text and names the ones that have none',
    async () => {
      const result = await read(PDF, makePdf([LINES, null]));

      expect(result.kind).toBe('document');
      if (result.kind !== 'document') throw new Error('expected a document');
      expect(result.text).toContain('Priya Shah');
      expect(result.pagesWithoutText).toEqual([2]);
    },
    SLOW
  );

  it(
    'is unreadable with reason corrupt when the bytes are not a PDF',
    async () => {
      const result = await read(PDF, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));

      expect(result.kind).toBe('unreadable');
      if (result.kind !== 'unreadable') throw new Error('expected unreadable');
      expect(result.reason).toBe('corrupt');
    },
    SLOW
  );
});

describe('core.media: DOCX', () => {
  it(
    'returns the paragraphs',
    async () => {
      const result = await read(
        DOCX_MEDIA_TYPE,
        makeDocx(['First paragraph about Priya Shah', 'Second paragraph about the budget'])
      );

      expect(result.kind).toBe('document');
      if (result.kind !== 'document') throw new Error('expected a document');
      expect(result.text).toContain('First paragraph about Priya Shah');
      expect(result.text).toContain('Second paragraph about the budget');
      expect(result.text.indexOf('First')).toBeLessThan(result.text.indexOf('Second'));
      expect(result).not.toHaveProperty('pagesWithoutText');
    },
    SLOW
  );

  it(
    'is unreadable with reason corrupt when the bytes are not a DOCX',
    async () => {
      // Deterministic "random" bytes, not a ZIP.
      const garbage = Uint8Array.from({ length: 256 }, (_, i) => (i * 37 + 11) % 256);

      const result = await read(DOCX_MEDIA_TYPE, garbage);

      expect(result.kind).toBe('unreadable');
      if (result.kind !== 'unreadable') throw new Error('expected unreadable');
      expect(result.reason).toBe('corrupt');
    },
    SLOW
  );

  it(
    'never puts the file content in the detail of a corrupt answer',
    async () => {
      const garbage = new TextEncoder().encode('SECRET-CONTENT-NOT-A-ZIP-FILE');

      const result = await read(DOCX_MEDIA_TYPE, garbage);

      expect(result.kind).toBe('unreadable');
      expect(JSON.stringify(result)).not.toContain('SECRET-CONTENT');
    },
    SLOW
  );
});

describe('core.media: a PDF page with only a few words', () => {
  it(
    'sends its words and does not name it as a page with no text',
    async () => {
      const result = await read(PDF, makePdf([LINES, ['Signed: Priya Shah']]));

      if (result.kind !== 'document') throw new Error('expected a document');
      expect(result.text).toContain('Signed: Priya Shah');
      expect(result).not.toHaveProperty('pagesWithoutText');
    },
    SLOW
  );
});

describe('core.media: plain text types', () => {
  it.each(['text/plain', 'text/csv', 'text/markdown'])(
    'returns exactly the UTF-8 decoding of the bytes for %s',
    async (mediaType) => {
      // Leading/trailing whitespace, a multi-byte character and an astral one
      // must survive untouched: no trimming, no normalising.
      const source = '  # Notes\nPriya Shah, café ☕ 😀\r\n\r\n';

      const result = await read(mediaType, new TextEncoder().encode(source));

      expect(result).toEqual({ kind: 'document', text: source });
    }
  );

  it('reads a text file that is a view into a larger buffer, not the whole buffer', async () => {
    const backing = new TextEncoder().encode('xxxxHello Priyaxxxx');
    const view = backing.subarray(4, 15);

    const result = await read('text/plain', view);

    expect(result).toEqual({ kind: 'document', text: 'Hello Priya' });
  });

  it.each([
    [
      'UTF-16 little-endian',
      Buffer.from('\ufeffName,Email\nJane Doe,jane.doe@example.com', 'utf16le'),
    ],
    [
      'UTF-16 big-endian',
      Buffer.from('\ufeffName,Email\nJane Doe,jane.doe@example.com', 'utf16le').swap16(),
    ],
    [
      'UTF-8 with a byte-order mark',
      Buffer.from('\ufeffName,Email\nJane Doe,jane.doe@example.com'),
    ],
  ])('decodes %s by its byte-order mark, so detectors see the words', async (_name, bytes) => {
    expect(await read('text/csv', bytes)).toEqual({
      kind: 'document',
      text: 'Name,Email\nJane Doe,jane.doe@example.com',
    });
  });

  it.each([
    ['UTF-16 with no byte-order mark', Buffer.from('Jane Doe,jane.doe@example.com', 'utf16le')],
    ['bytes that are not UTF-8', Buffer.from([0x4a, 0x61, 0xff, 0xfe, 0x6e, 0x65])],
    ['a file with a NUL in it', Buffer.from('Jane\u0000Doe')],
  ])('is unreadable for %s, never text that looks checked', async (_name, bytes) => {
    const result = await read('text/plain', bytes);

    expect(result).toMatchObject({ kind: 'unreadable', reason: 'unsupported' });
  });

  it('returns an empty document for an empty text file', async () => {
    expect(await read('text/plain', new Uint8Array(0))).toEqual({ kind: 'document', text: '' });
  });
});

describe('core.media: unknown types', () => {
  // Images are read with OCR: tests/unit/lib/privacy/media/core-processor-images.test.ts.
  it('is unsupported for a media type it does not declare', async () => {
    const result = await read('application/zip', Uint8Array.from([0x50, 0x4b, 3, 4]));

    expect(result).toEqual({ kind: 'unreadable', reason: 'unsupported' });
  });
});

describe('core.media: the input carries no name', () => {
  it('reads from the media type and bytes alone', async () => {
    // `MediaInput` has no name field, so the processor cannot pass the user's
    // file name to the parser; it builds the parser's name from the media type.
    const input = { mediaType: 'text/plain', bytes: new TextEncoder().encode('hi') };

    expect(Object.keys(input).sort()).toEqual(['bytes', 'mediaType']);
    expect(await coreMediaProcessor().read(input, ctx)).toEqual({ kind: 'document', text: 'hi' });
  });
});
