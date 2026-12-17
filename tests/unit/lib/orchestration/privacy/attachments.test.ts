/**
 * Tests: lib/orchestration/privacy/attachments.ts — attachment preparation (§129).
 *
 * The media-processor registry, Sunrise's own processor (`core.media`), its
 * parsers (`pdf-parse`, `mammoth`) and the real detectors run. Only the app
 * seam (a stand-in each case fills), the logger and the database client the
 * scope-settings read would otherwise use are stubbed.
 *
 * @see lib/orchestration/privacy/attachments.ts
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));

vi.mock('@/lib/app/privacy-adapters', () => ({
  initAppPrivacyAdapters: () => seam.init(),
}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: { findUnique: vi.fn(async () => null) },
    org: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: vi.fn(async () => ({})),
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  decideUnreadable,
  documentText,
  MAX_DOCUMENT_TEXT_CHARS,
  PREPARATION_DEADLINE_MS,
  prepareAttachments,
  unreadableMessage,
  ATTACHMENT_UNREADABLE,
  type PreparationPolicy,
} from '@/lib/orchestration/privacy/attachments';
import { preparationOf, uncheckedFileOf } from '@/lib/orchestration/privacy/media-mark';
import {
  createPrivacyScope,
  privacySummary,
  runInPrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import {
  __resetPrivacyAdaptersForTests,
  DEFAULT_MEDIA_TIMEOUT_MS,
  MAX_MEDIA_TIMEOUT_MS,
  registerMediaProcessor,
} from '@/lib/privacy/adapters/registry';
import type {
  MediaProcessor,
  PrivacyMode,
  PrivacyPolicy,
  MediaReadResult,
} from '@/lib/privacy/adapters/types';
import {
  attachment,
  DOCX_MEDIA_TYPE,
  makeDocx,
  makePdf,
  TINY_PNG,
} from '@/tests/helpers/attachment-files';

const EMAIL = 'priya.sharma@example.com';
const PDF = 'application/pdf';

function policyFor(mode: PrivacyMode, forwardedUntouched?: boolean): PreparationPolicy {
  const policy: PrivacyPolicy = {
    mode,
    ignoredEntityTypes: [],
    protectLocalProviders: false,
    onDetectorFailure: 'fallback',
    confidentialPersonal: 'allow',
    confidentialCommercial: 'allow',
  };
  return { policy, forwardedUntouched: forwardedUntouched ?? mode === 'off' };
}

const txt = attachment('notes.txt', 'text/plain', Buffer.from('Plain notes about the order.'));
const csv = attachment('rows.csv', 'text/csv', Buffer.from('id,item\n1,widget\n'));
const md = attachment('readme.md', 'text/markdown', Buffer.from('# Heading\n\nBody text.'));
const docx = attachment(
  'letter.docx',
  DOCX_MEDIA_TYPE,
  makeDocx(['Dear customer thanks for your order'])
);
const textPdf = attachment(
  'invoice.pdf',
  PDF,
  makePdf([[`Please contact ${EMAIL} about the invoice raised last week for the order.`]])
);
const scanPdf = attachment('scan.pdf', PDF, makePdf([null]));
const image = attachment('photo.png', 'image/png', TINY_PNG);

/** A processor of its own, asked before core's for the types it declares. */
function appProcessor(
  id: string,
  mediaTypes: string[],
  read: MediaProcessor['read']
): MediaProcessor {
  return { id, egress: 'in_process', mediaTypes, read };
}

function textOf(part: { type: string } | undefined): string {
  if (!part || part.type !== 'text') throw new Error(`expected a text part, got ${part?.type}`);
  return (part as { type: 'text'; text: string }).text;
}

afterAll(async () => {
  const { closeOcrWorkers } = await import('@/lib/privacy/media/ocr');
  await closeOcrWorkers();
});

beforeEach(() => {
  vi.clearAllMocks();
  __resetPrivacyAdaptersForTests();
  seam.init.mockImplementation(() => undefined);
});

describe('mode off', () => {
  it('turns txt, csv, md and docx into text parts headed with the file name, holding the file text', async () => {
    const prepared = await prepareAttachments([txt, csv, md, docx], { policy: policyFor('off') });

    expect(prepared.unreadable).toEqual([]);
    expect(prepared.parts.map((p) => p.type)).toEqual(['text', 'text', 'text', 'text']);
    expect(textOf(prepared.parts[0])).toBe('[Document: notes.txt]\nPlain notes about the order.');
    expect(textOf(prepared.parts[1])).toBe('[Document: rows.csv]\nid,item\n1,widget\n');
    expect(textOf(prepared.parts[2])).toBe('[Document: readme.md]\n# Heading\n\nBody text.');
    expect(textOf(prepared.parts[3])).toMatch(
      /^\[Document: letter\.docx\]\n.*Dear customer thanks for your order/s
    );
    expect(prepared.sendsImage).toBe(false);
    expect(prepared.sendsDocumentFile).toBe(false);
  });

  it('sends a PDF and an image as the file marked as_uploaded, and never asks a processor to read the PDF', async () => {
    const read = vi.fn<MediaProcessor['read']>(async () => ({ kind: 'document', text: 'x' }));
    seam.init.mockImplementation(() =>
      registerMediaProcessor(appProcessor('acme.spy', [PDF, 'image/png'], read))
    );

    const prepared = await prepareAttachments([textPdf, image], { policy: policyFor('off') });

    expect(read).not.toHaveBeenCalled();
    expect(prepared.parts.map((p) => p.type)).toEqual(['document', 'image']);
    expect(prepared.parts.map((p) => preparationOf(p))).toEqual(['as_uploaded', 'as_uploaded']);
    // Sent as it was uploaded: the same bytes, the same name.
    expect(prepared.parts[0]).toMatchObject({
      type: 'document',
      name: 'invoice.pdf',
      source: { type: 'base64', mediaType: PDF, data: textPdf.data },
    });
    expect(prepared.parts[1]).toMatchObject({
      type: 'image',
      source: { mediaType: 'image/png', data: image.data },
    });
    expect(prepared.sendsImage).toBe(true);
    expect(prepared.sendsDocumentFile).toBe(true);
  });

  it('treats a null policy as off: documents as text, files as uploaded', async () => {
    const prepared = await prepareAttachments([txt, scanPdf, image], { policy: null });

    expect(prepared.unreadable).toEqual([]);
    expect(prepared.parts.map((p) => p.type)).toEqual(['text', 'document', 'image']);
    expect(preparationOf(prepared.parts[1])).toBe('as_uploaded');
    expect(preparationOf(prepared.parts[2])).toBe('as_uploaded');
  });

  it('records nothing on the turn privacy record', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    await runInPrivacyScope(scope, () =>
      prepareAttachments([textPdf, image], { policy: policyFor('off') })
    );
    expect(privacySummary(scope)).toBeUndefined();
  });
});

describe('mode detect', () => {
  it('sends the same parts as off', async () => {
    const files = [txt, docx, textPdf, image];
    const off = await prepareAttachments(files, { policy: policyFor('off') });
    const detect = await prepareAttachments(files, { policy: policyFor('detect') });

    expect(detect.parts.map((p) => p.type)).toEqual(['text', 'text', 'document', 'image']);
    expect(detect.parts.map((p) => p.type)).toEqual(off.parts.map((p) => p.type));
    expect(textOf(detect.parts[0])).toBe(textOf(off.parts[0]));
    expect(textOf(detect.parts[1])).toBe(textOf(off.parts[1]));
    expect(detect.parts.map((p) => preparationOf(p))).toEqual([
      undefined,
      undefined,
      'as_uploaded',
      'as_uploaded',
    ]);
  });

  it("reads a PDF's text and records what it holds on the turn's privacy record", async () => {
    const scope = createPrivacyScope({ scopeId: 't' });

    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([textPdf], { policy: policyFor('detect') })
    );

    // Still goes as the file.
    expect(prepared.parts).toHaveLength(1);
    expect(prepared.parts[0].type).toBe('document');
    expect(preparationOf(prepared.parts[0])).toBe('as_uploaded');
    const summary = privacySummary(scope);
    expect(summary?.mode).toBe('detect');
    expect(summary?.counts).toMatchObject({ EMAIL: 1 });
    expect(summary?.unreadableAttachments).toBeUndefined();
  });

  it('sends an image marked as_uploaded and counts it as unreadable', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });

    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([image], { policy: policyFor('detect') })
    );

    expect(prepared.unreadable).toEqual([]);
    expect(prepared.parts).toHaveLength(1);
    expect(prepared.parts[0].type).toBe('image');
    expect(preparationOf(prepared.parts[0])).toBe('as_uploaded');
    expect(privacySummary(scope)).toMatchObject({ mode: 'detect', unreadableAttachments: 1 });
  });

  it('counts a scanned PDF as unreadable and sends it as uploaded', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([scanPdf, image], { policy: policyFor('detect') })
    );
    expect(prepared.parts.map((p) => preparationOf(p))).toEqual(['as_uploaded', 'as_uploaded']);
    expect(privacySummary(scope)?.unreadableAttachments).toBe(2);
  });

  it('records nothing for text that goes as a text part: the stage counts that itself', async () => {
    const withEmail = attachment('mail.txt', 'text/plain', Buffer.from(`Write to ${EMAIL}`));
    const scope = createPrivacyScope({ scopeId: 't' });

    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([withEmail], { policy: policyFor('detect') })
    );

    expect(prepared.parts[0].type).toBe('text');
    expect(privacySummary(scope)).toBeUndefined();
  });
});

describe.each<PrivacyMode>(['pseudonymise', 'redact', 'block'])('mode %s', (mode) => {
  it('sends a PDF with a text layer as a text part, not as the file', async () => {
    const prepared = await prepareAttachments([textPdf], { policy: policyFor(mode) });

    expect(prepared.unreadable).toEqual([]);
    expect(prepared.parts).toHaveLength(1);
    expect(textOf(prepared.parts[0])).toContain('[Document: invoice.pdf]');
    expect(textOf(prepared.parts[0])).toContain(EMAIL);
    expect(prepared.sendsDocumentFile).toBe(false);
  });

  it('ends on a PDF with no text layer and an image with no text, naming each with its reason, and sends no parts', async () => {
    const prepared = await prepareAttachments([txt, scanPdf, image], { policy: policyFor(mode) });

    // The 1×1 image is read with core's OCR (t-1258) and holds no words.
    expect(prepared.unreadable).toEqual([
      { name: 'scan.pdf', mediaType: PDF, reason: 'no_text_layer' },
      { name: 'photo.png', mediaType: 'image/png', reason: 'no_text_layer' },
    ]);
    // Even the readable text file is not sent: the turn ends.
    expect(prepared.parts).toEqual([]);
    expect(prepared.sendsImage).toBe(false);
    expect(prepared.sendsDocumentFile).toBe(false);
  });

  it('does not record the unreadable files on the privacy record: the turn ends', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    await runInPrivacyScope(scope, () => prepareAttachments([image], { policy: policyFor(mode) }));
    expect(privacySummary(scope)).toBeUndefined();
  });

  it('with sendUnchecked off (false) still ends the turn', async () => {
    const prepared = await prepareAttachments([scanPdf], {
      policy: policyFor(mode),
      sendUnchecked: false,
    });
    expect(prepared.unreadable.map((u) => u.name)).toEqual(['scan.pdf']);
    expect(prepared.parts).toEqual([]);
  });
});

// t-1259: the agent's "Send attachments that cannot be checked" switch.
describe.each<PrivacyMode>(['pseudonymise', 'redact'])('mode %s, switch on', (mode) => {
  it('sends the unreadable image and scan as uploaded, marked unchecked', async () => {
    const prepared = await prepareAttachments([image, scanPdf], {
      policy: policyFor(mode),
      sendUnchecked: true,
    });

    expect(prepared.unreadable).toEqual([]);
    expect(prepared.parts.map((p) => p.type)).toEqual(['image', 'document']);
    expect(prepared.parts.map((p) => preparationOf(p))).toEqual(['unchecked', 'unchecked']);
    const [, scan] = prepared.parts;
    expect(scan.type === 'document' && scan.source.type === 'base64' && scan.source.data).toBe(
      scanPdf.data
    );
    expect(prepared.sendsImage).toBe(true);
    expect(prepared.sendsDocumentFile).toBe(true);
  });

  it('changes nothing for a file that was read: it still goes as a text part for the stage to mask', async () => {
    const on = await prepareAttachments([textPdf, txt], {
      policy: policyFor(mode),
      sendUnchecked: true,
    });
    const off = await prepareAttachments([textPdf, txt], { policy: policyFor(mode) });

    expect(on.parts.map((p) => p.type)).toEqual(['text', 'text']);
    expect(on.parts).toEqual(off.parts);
    expect(textOf(on.parts[0])).toContain(EMAIL);
  });

  it('notes each file sent unchecked on its part, for the stage to name once a call goes, and records nothing itself', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([scanPdf, txt, image], { policy: policyFor(mode), sendUnchecked: true })
    );

    const files = prepared.parts.map((p) => uncheckedFileOf(p));
    expect(files.map((f) => f && { name: f.name, mediaType: f.mediaType })).toEqual([
      { name: 'scan.pdf', mediaType: PDF },
      undefined,
      { name: 'photo.png', mediaType: 'image/png' },
    ]);
    expect(new Set(files.filter(Boolean).map((f) => f?.id)).size).toBe(2);
    // Nothing is recorded before a call carrying the files is let through.
    expect(privacySummary(scope)).toBeUndefined();
  });

  it('refuses a DOCX nothing could read: a provider would get its zip bytes as text, not the file', async () => {
    const broken = attachment('report.docx', DOCX_MEDIA_TYPE, Buffer.from('not a zip at all'));
    const scope = createPrivacyScope({ scopeId: 't' });
    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([scanPdf, broken], { policy: policyFor(mode), sendUnchecked: true })
    );

    expect(prepared.unreadable.map((u) => u.name)).toEqual(['report.docx']);
    expect(prepared.parts).toEqual([]);
    expect(privacySummary(scope)).toBeUndefined();
  });

  it('records nothing when every file was read', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    await runInPrivacyScope(scope, () =>
      prepareAttachments([txt], { policy: policyFor(mode), sendUnchecked: true })
    );
    expect(privacySummary(scope)).toBeUndefined();
  });
});

describe('mode block, switch on', () => {
  it('still ends the turn on a file nothing could read, and records nothing', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([txt, scanPdf], { policy: policyFor('block'), sendUnchecked: true })
    );

    expect(prepared.unreadable).toEqual([
      { name: 'scan.pdf', mediaType: PDF, reason: 'no_text_layer' },
    ]);
    expect(prepared.parts).toEqual([]);
    expect(privacySummary(scope)).toBeUndefined();
  });
});

describe.each<PrivacyMode>(['off', 'detect'])('mode %s, switch on', (mode) => {
  it('sends a file nothing could read as uploaded, not unchecked, and names nothing', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([scanPdf], { policy: policyFor(mode), sendUnchecked: true })
    );

    expect(prepared.parts.map((p) => preparationOf(p))).toEqual(['as_uploaded']);
    expect(privacySummary(scope)?.uncheckedAttachments).toBeUndefined();
  });
});

describe('a provider the stage skips (forwardedUntouched)', () => {
  it('sends an image as uploaded under pseudonymise, with nothing unreadable', async () => {
    const prepared = await prepareAttachments([image, textPdf], {
      policy: policyFor('pseudonymise', true),
    });

    expect(prepared.unreadable).toEqual([]);
    expect(prepared.parts.map((p) => p.type)).toEqual(['image', 'document']);
    expect(prepared.parts.map((p) => preparationOf(p))).toEqual(['as_uploaded', 'as_uploaded']);
  });

  it('does not count what detect would, since the call is not scanned', async () => {
    const scope = createPrivacyScope({ scopeId: 't' });
    await runInPrivacyScope(scope, () =>
      prepareAttachments([image, textPdf], { policy: policyFor('detect', true) })
    );
    expect(privacySummary(scope)).toBeUndefined();
  });
});

describe('upload order', () => {
  it('keeps the order files were uploaded in, across text and file parts', async () => {
    const prepared = await prepareAttachments([image, txt, textPdf, docx, csv], {
      policy: policyFor('off'),
    });

    expect(prepared.parts.map((p) => p.type)).toEqual([
      'image',
      'text',
      'document',
      'text',
      'text',
    ]);
    expect(textOf(prepared.parts[1])).toContain('[Document: notes.txt]');
    expect(textOf(prepared.parts[3])).toContain('[Document: letter.docx]');
    expect(textOf(prepared.parts[4])).toContain('[Document: rows.csv]');
  });

  it('keeps it when a slower file is first', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.slow-text', ['text/plain'], async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { kind: 'document', text: 'slow one' };
        })
      )
    );
    const prepared = await prepareAttachments([txt, csv], { policy: policyFor('pseudonymise') });

    expect(textOf(prepared.parts[0])).toBe('[Document: notes.txt]\nslow one');
    expect(textOf(prepared.parts[1])).toContain('[Document: rows.csv]');
  });

  it('lists unreadable files in upload order too', async () => {
    const second = attachment('b.png', 'image/png', TINY_PNG);
    const prepared = await prepareAttachments([image, txt, scanPdf, second], {
      policy: policyFor('block'),
    });
    expect(prepared.unreadable.map((u) => u.name)).toEqual(['photo.png', 'scan.pdf', 'b.png']);
  });
});

describe('processors', () => {
  it("asks an app's processor first and uses what it read", async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.pdf', [PDF], async () => ({
          kind: 'document',
          text: 'Read by the app, not by core.',
        }))
      )
    );

    const prepared = await prepareAttachments([scanPdf], { policy: policyFor('redact') });

    expect(prepared.unreadable).toEqual([]);
    expect(textOf(prepared.parts[0])).toBe('[Document: scan.pdf]\nRead by the app, not by core.');
  });

  it('falls back to core when an app processor runs past its timeout', async () => {
    const started = vi.fn();
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.hangs', ['text/plain'], () => {
          started();
          return new Promise<MediaReadResult>(() => undefined);
        }),
        { timeoutMs: 30 }
      )
    );

    const prepared = await prepareAttachments([txt], { policy: policyFor('pseudonymise') });

    expect(started).toHaveBeenCalledTimes(1);
    expect(prepared.unreadable).toEqual([]);
    expect(textOf(prepared.parts[0])).toBe('[Document: notes.txt]\nPlain notes about the order.');
  });

  it('reports reason failed when every processor for the type ran out of time and core has none', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.hangs', ['application/x-sheet'], () => new Promise(() => undefined)),
        { timeoutMs: 30 }
      )
    );
    const sheet = attachment('book.xsheet', 'application/x-sheet', Buffer.from('cells'));

    const prepared = await prepareAttachments([sheet], { policy: policyFor('pseudonymise') });

    expect(prepared.unreadable).toEqual([
      { name: 'book.xsheet', mediaType: 'application/x-sheet', reason: 'failed' },
    ]);
    expect(prepared.parts).toEqual([]);
  });

  it('reports reason failed for a media type no processor reads', async () => {
    const zip = attachment('a.zip', 'application/zip', Buffer.from('PK'));
    const prepared = await prepareAttachments([zip], { policy: policyFor('block') });
    expect(prepared.unreadable).toEqual([
      { name: 'a.zip', mediaType: 'application/zip', reason: 'failed' },
    ]);
  });

  it("keeps a processor's own reason when it answered, such as an app processor that says too_large", async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.big', [PDF], async () => ({
          kind: 'unreadable',
          reason: 'too_large',
        }))
      )
    );
    const prepared = await prepareAttachments([scanPdf], { policy: policyFor('redact') });
    // The app said it could not; core then could not either (no text layer):
    // the first answer wins.
    expect(prepared.unreadable).toEqual([
      { name: 'scan.pdf', mediaType: PDF, reason: 'too_large' },
    ]);
  });

  it('is unreadable when the whole turn is abandoned before reading', async () => {
    const controller = new AbortController();
    controller.abort();
    const prepared = await prepareAttachments([txt], {
      policy: policyFor('pseudonymise'),
      signal: controller.signal,
    });
    expect(prepared.unreadable).toEqual([
      { name: 'notes.txt', mediaType: 'text/plain', reason: 'failed' },
    ]);
  });
});

describe('decideUnreadable', () => {
  const cases: Array<
    [PrivacyMode, boolean, boolean | undefined, ReturnType<typeof decideUnreadable>]
  > = [
    ['off', false, undefined, 'send_as_uploaded'],
    ['detect', false, undefined, 'send_as_uploaded'],
    ['pseudonymise', false, undefined, 'refuse'],
    ['redact', false, undefined, 'refuse'],
    ['block', false, undefined, 'refuse'],
    ['pseudonymise', false, false, 'refuse'],
    ['pseudonymise', false, true, 'send_unchecked'],
    ['redact', false, true, 'send_unchecked'],
    // t-1259: the switch never applies under block.
    ['block', false, true, 'refuse'],
    ['block', false, false, 'refuse'],
    ['pseudonymise', true, undefined, 'send_as_uploaded'],
    ['block', true, true, 'send_as_uploaded'],
    ['off', true, true, 'send_as_uploaded'],
    ['detect', false, true, 'send_as_uploaded'],
  ];
  it.each([
    ['image/png', 'send_unchecked'],
    ['application/pdf', 'send_unchecked'],
    [DOCX_MEDIA_TYPE, 'refuse'],
    ['text/plain', 'refuse'],
  ] as const)('with the switch on, a %s goes %s', (mediaType, expected) => {
    expect(
      decideUnreadable({
        mode: 'pseudonymise',
        forwardedUntouched: false,
        sendUnchecked: true,
        mediaType,
      })
    ).toBe(expected);
  });

  it('sends a DOCX as uploaded under detect whatever its type, as before', () => {
    expect(
      decideUnreadable({
        mode: 'detect',
        forwardedUntouched: false,
        sendUnchecked: true,
        mediaType: DOCX_MEDIA_TYPE,
      })
    ).toBe('send_as_uploaded');
  });

  it.each(cases)(
    'mode %s, forwardedUntouched %s, sendUnchecked %s -> %s',
    (mode, forwardedUntouched, sendUnchecked, expected) => {
      expect(
        decideUnreadable({
          mode,
          forwardedUntouched,
          ...(sendUnchecked !== undefined ? { sendUnchecked } : {}),
        })
      ).toBe(expected);
    }
  );
});

describe('documentText', () => {
  it('heads the text with the file name and adds no note to a short, whole document', () => {
    expect(documentText('a.txt', { kind: 'document', text: 'hello' })).toBe(
      '[Document: a.txt]\nhello'
    );
  });

  it('keeps a document of exactly the limit whole', () => {
    const body = 'x'.repeat(MAX_DOCUMENT_TEXT_CHARS);
    const out = documentText('a.txt', { kind: 'document', text: body });
    expect(out).toBe(`[Document: a.txt]\n${body}`);
  });

  it('cuts a longer document at 100000 characters and says how much was sent', () => {
    expect(MAX_DOCUMENT_TEXT_CHARS).toBe(100_000);
    const out = documentText('big.txt', { kind: 'document', text: 'y'.repeat(100_001) });
    const [head, body, note] = out.split('\n');
    expect(head).toBe('[Document: big.txt]');
    expect(body).toHaveLength(100_000);
    expect(note).toBe('[Only the first 100,000 of 100,001 characters of this document were sent.]');
  });

  it('names one page without text in the singular', () => {
    expect(documentText('a.pdf', { kind: 'document', text: 'body', pagesWithoutText: [2] })).toBe(
      '[Document: a.pdf]\nbody\n[Page 2 had no text that could be read, so what it shows was not sent.]'
    );
  });

  it('names several pages without text in the plural', () => {
    expect(
      documentText('a.pdf', { kind: 'document', text: 'body', pagesWithoutText: [2, 3] })
    ).toBe(
      '[Document: a.pdf]\nbody\n[Pages 2, 3 had no text that could be read, so what they show was not sent.]'
    );
  });

  it('puts the cut note before the pages note when both apply', () => {
    const out = documentText('a.pdf', {
      kind: 'document',
      text: 'z'.repeat(100_010),
      pagesWithoutText: [4],
    });
    const lines = out.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatch(/^\[Only the first 100,000 of 100,010/);
    expect(lines[3]).toMatch(/^\[Page 4 had no text/);
  });

  it('ignores an empty pagesWithoutText', () => {
    expect(documentText('a.pdf', { kind: 'document', text: 'b', pagesWithoutText: [] })).toBe(
      '[Document: a.pdf]\nb'
    );
  });

  it('is what a real PDF with one blank page becomes through preparation', async () => {
    const mixed = attachment(
      'mixed.pdf',
      PDF,
      makePdf([
        [`The first page holds more than fifty characters of ordinary readable text here.`],
        null,
      ])
    );
    const prepared = await prepareAttachments([mixed], { policy: policyFor('redact') });
    const text = textOf(prepared.parts[0]);
    expect(text).toContain('[Document: mixed.pdf]');
    expect(text).toContain(
      '[Page 2 had no text that could be read, so what it shows was not sent.]'
    );
  });
});

describe('unreadableMessage', () => {
  const file = (name: string) => ({ name, mediaType: 'image/png', reason: 'unsupported' as const });

  it('names one file', () => {
    expect(unreadableMessage([file('a.png')])).toBe(
      '"a.png" could not be checked for personal details, so your message was not sent.'
    );
  });

  it('joins two with "and"', () => {
    expect(unreadableMessage([file('a.png'), file('b.pdf')])).toBe(
      '"a.png" and "b.pdf" could not be checked for personal details, so your message was not sent.'
    );
  });

  it('joins three with commas and a final "and"', () => {
    expect(unreadableMessage([file('a.png'), file('b.pdf'), file('c.jpg')])).toBe(
      '"a.png", "b.pdf" and "c.jpg" could not be checked for personal details, so your message was not sent.'
    );
  });
});

describe('constants', () => {
  it('uses the code the chat handler streams', () => {
    expect(ATTACHMENT_UNREADABLE).toBe('ATTACHMENT_UNREADABLE');
  });
});

describe('review fixes (round 1)', () => {
  it('asks no outside processor for a call the stage forwards untouched, and asks it otherwise', async () => {
    const read = vi.fn<MediaProcessor['read']>(async () => ({
      kind: 'document',
      text: 'read outside',
    }));
    seam.init.mockImplementation(() =>
      registerMediaProcessor({
        id: 'acme.outside',
        egress: 'external',
        jurisdiction: 'UK',
        mediaTypes: ['text/plain'],
        read,
      })
    );

    const off = await prepareAttachments([txt], { policy: policyFor('off') });
    const local = await prepareAttachments([txt], {
      policy: policyFor('pseudonymise', true),
    });
    expect(read).not.toHaveBeenCalled();
    expect(textOf(off.parts[0])).toContain('Plain notes about the order.');
    expect(textOf(local.parts[0])).toContain('Plain notes about the order.');

    const sent = await prepareAttachments([txt], { policy: policyFor('pseudonymise', false) });
    expect(read).toHaveBeenCalledTimes(1);
    expect(textOf(sent.parts[0])).toContain('read outside');
  });

  it("tells a processor the org the stage names: the scope's, else the install org at single", async () => {
    const seen: (string | undefined)[] = [];
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.org-reader', ['text/plain'], async (_input, ctx) => {
          seen.push(ctx.orgId);
          return { kind: 'document', text: 'ok' };
        })
      )
    );

    await prepareAttachments([txt], { policy: policyFor('off') });
    await runInPrivacyScope(createPrivacyScope({ scopeId: 's', orgId: 'org-a' }), () =>
      prepareAttachments([txt], { policy: policyFor('off') })
    );
    expect(seen).toEqual(['install', 'org-a']);
  });

  it('cuts a long document at the last space before the limit, never inside an identifier', () => {
    const lead = 'x'.repeat(MAX_DOCUMENT_TEXT_CHARS - 10);
    const text = `${lead} jane.smith@example.com and more after it`;
    const out = documentText('big.csv', { kind: 'document', text });
    const body = out.split('\n')[1];
    expect(body).toBe(lead);
    expect(out).not.toContain('jane');
  });

  it('cuts at the limit when there is no space near it', () => {
    const out = documentText('big.txt', {
      kind: 'document',
      text: `a ${'y'.repeat(MAX_DOCUMENT_TEXT_CHARS + 10)}`,
    });
    expect(out.split('\n')[1]).toHaveLength(MAX_DOCUMENT_TEXT_CHARS);
  });

  it("gives the turn time for an app processor's longest timeout and core's after it", () => {
    expect(PREPARATION_DEADLINE_MS).toBe(MAX_MEDIA_TIMEOUT_MS + DEFAULT_MEDIA_TIMEOUT_MS);
  });
});

describe('review fixes (round 2)', () => {
  it('reads an image under a mode that protects (t-1258), and one with no words is unreadable', async () => {
    const read = vi.fn<MediaProcessor['read']>(async () => ({
      kind: 'image',
      width: 1,
      height: 1,
      words: [],
    }));
    seam.init.mockImplementation(() =>
      registerMediaProcessor(appProcessor('acme.ocr', ['image/png'], read))
    );

    const prepared = await prepareAttachments([image], { policy: policyFor('pseudonymise') });

    expect(read).toHaveBeenCalledTimes(1);
    expect(prepared.unreadable).toEqual([
      { name: 'photo.png', mediaType: 'image/png', reason: 'no_text_layer' },
    ]);
  });

  it('still reads an image under detect, to count what its words hold', async () => {
    const read = vi.fn<MediaProcessor['read']>(async () => ({
      kind: 'image',
      width: 10,
      height: 10,
      words: [{ text: EMAIL, box: { x: 0, y: 0, width: 5, height: 5 }, confidence: 0.9 }],
    }));
    seam.init.mockImplementation(() =>
      registerMediaProcessor(appProcessor('acme.ocr', ['image/png'], read))
    );
    const scope = createPrivacyScope({ scopeId: 'img' });

    const prepared = await runInPrivacyScope(scope, () =>
      prepareAttachments([image], { policy: policyFor('detect', false) })
    );

    expect(read).toHaveBeenCalledTimes(1);
    expect(prepared.parts[0]?.type).toBe('image');
    expect(privacySummary(scope)?.counts.EMAIL).toBe(1);
  });

  it('asks for the documents capability only for a PDF sent as the file, not another document', async () => {
    const brokenDocx = attachment('broken.docx', DOCX_MEDIA_TYPE, Buffer.from('not a zip'));

    const docxOnly = await prepareAttachments([brokenDocx], { policy: policyFor('off') });
    expect(docxOnly.parts[0]?.type).toBe('document');
    expect(docxOnly.sendsDocumentFile).toBe(false);

    const withPdf = await prepareAttachments([brokenDocx, textPdf], { policy: policyFor('off') });
    expect(withPdf.sendsDocumentFile).toBe(true);
  });
});
