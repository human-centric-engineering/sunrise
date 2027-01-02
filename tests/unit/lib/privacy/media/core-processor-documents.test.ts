// @vitest-environment node
/**
 * Tests: `core.media` opens a chat PDF or DOCX outside the web process's
 * request thread (§129 t-1261). The knowledge parsers' in-process entry
 * points are made to throw here, so a processor that parsed in process again
 * would fail these reads; the PDF shaping (`shapePdf`) stays real.
 * A stand-in worker that never returns proves the hard stop through the
 * processor: the file is unreadable and its worker process is gone.
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/orchestration/knowledge/parsers', () => ({
  parseDocument: () => {
    throw new Error('parsed in process');
  },
}));
vi.mock('@/lib/orchestration/knowledge/parsers/pdf-parser', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/orchestration/knowledge/parsers/pdf-parser')>()),
  parsePdf: () => {
    throw new Error('parsed in process');
  },
}));
vi.mock('@/lib/orchestration/knowledge/parsers/docx-parser', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/orchestration/knowledge/parsers/docx-parser')>()),
  parseDocx: () => {
    throw new Error('parsed in process');
  },
}));

import type { MediaReadContext } from '@/lib/privacy/adapters/types';
import { coreMediaProcessor } from '@/lib/privacy/media/core-processor';
import { documentWorkerPids, setDocumentWorkerEntryForTests } from '@/lib/privacy/media/documents';
import {
  DOCX_MEDIA_TYPE,
  makeDocx,
  makeDocxWithPicture,
  makePdf,
  TINY_PNG,
} from '@/tests/helpers/attachment-files';

const PDF = 'application/pdf';
const SLOW = 30_000;
const LINES = [
  'Quarterly report for the Northwood account.',
  'Contact Priya Shah about the renewal before Friday.',
];

function ctx(signal: AbortSignal = new AbortController().signal): MediaReadContext {
  return { signal, scopeId: 'conv-1' };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await setDocumentWorkerEntryForTests(null);
});

describe('core.media: documents are parsed in a worker process', () => {
  it(
    'reads a PDF and a DOCX with the in-process parsers unusable, in a process that is not this one',
    async () => {
      const pdf = await coreMediaProcessor().read(
        { mediaType: PDF, bytes: makePdf([LINES]) },
        ctx()
      );
      const docx = await coreMediaProcessor().read(
        { mediaType: DOCX_MEDIA_TYPE, bytes: makeDocx(['Staff record for Tomasz Nowak']) },
        ctx()
      );

      expect(pdf).toEqual({ kind: 'document', text: LINES.join('\n') });
      expect(docx).toEqual({ kind: 'document', text: 'Staff record for Tomasz Nowak' });
      const pids = documentWorkerPids();
      expect(pids.length).toBeGreaterThan(0);
      expect(pids).not.toContain(process.pid);
    },
    SLOW
  );

  it(
    'makes a file whose parse never returns unreadable, kills its worker, and reads the next file',
    async () => {
      await setDocumentWorkerEntryForTests(
        path.join(process.cwd(), 'tests', 'fixtures', 'privacy', 'document-workers', 'hang.mjs')
      );
      const read = coreMediaProcessor().read(
        { mediaType: PDF, bytes: makePdf([LINES]) },
        ctx(AbortSignal.timeout(500))
      );
      await new Promise((r) => setTimeout(r, 150));
      const [pid] = documentWorkerPids();

      const result = await read;

      expect(result).toEqual({ kind: 'unreadable', reason: 'other', detail: 'document aborted' });
      const until = Date.now() + 5_000;
      while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      expect(alive(pid)).toBe(false);

      await setDocumentWorkerEntryForTests(null);
      const next = await coreMediaProcessor().read(
        { mediaType: DOCX_MEDIA_TYPE, bytes: makeDocx(['The next file']) },
        ctx()
      );
      expect(next).toEqual({ kind: 'document', text: 'The next file' });
    },
    SLOW
  );

  it('makes a file whose parse passes the heap limit unreadable as too large', async () => {
    await setDocumentWorkerEntryForTests(
      path.join(
        process.cwd(),
        'tests',
        'fixtures',
        'privacy',
        'document-workers',
        'out-of-memory.mjs'
      )
    );
    const result = await coreMediaProcessor().read(
      { mediaType: PDF, bytes: makePdf([LINES]) },
      ctx()
    );

    expect(result).toEqual({ kind: 'unreadable', reason: 'too_large', detail: 'memory limit' });
  }, 60_000);
});

describe('core.media: a picture inside a DOCX', () => {
  // A picture's bytes are not text: no detector reads them, so handed on as
  // a data URI they would reach the provider unchecked in every mode (§129,
  // feature security review).
  it(
    "hands back the words and none of the picture's bytes",
    async () => {
      const read = await coreMediaProcessor().read(
        {
          mediaType: DOCX_MEDIA_TYPE,
          bytes: makeDocxWithPicture(['Claim form for Tomasz Nowak'], TINY_PNG),
        },
        ctx()
      );

      expect(read).toEqual({ kind: 'document', text: 'Claim form for Tomasz Nowak' });
    },
    SLOW
  );

  it(
    'reads the words as written, headings included, with no markdown escapes',
    async () => {
      const line = 'Contact jane.doe@example.com or +44 7700 900123 (mobile), sort code 12-34-56';
      const read = await coreMediaProcessor().read(
        { mediaType: DOCX_MEDIA_TYPE, bytes: makeDocx(['# Staff record', line]) },
        ctx()
      );

      // As written, so a detector matches the address and the sort code: as
      // markdown they came back `jane\\.doe@example\\.com` and `12\\-34\\-56`.
      expect(read).toEqual({ kind: 'document', text: `# Staff record\n\n${line}` });
    },
    SLOW
  );

  it(
    'keeps none of a picture, its description included',
    async () => {
      const read = await coreMediaProcessor().read(
        {
          mediaType: DOCX_MEDIA_TYPE,
          bytes: makeDocxWithPicture(['Claim form'], TINY_PNG, 'Photo of a driving licence'),
        },
        ctx()
      );

      expect(read).toEqual({ kind: 'document', text: 'Claim form' });
    },
    SLOW
  );
});
