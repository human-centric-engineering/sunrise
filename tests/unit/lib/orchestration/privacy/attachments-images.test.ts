// @vitest-environment node
/**
 * Tests: lib/orchestration/privacy/attachments.ts — images read and painted
 * (§129 t-1258).
 *
 * Core's OCR (`tesseract.js` in worker threads), `sharp` and the real
 * detectors run over images generated in code (`tests/helpers/attachment-images.ts`).
 * Stubbed: the app seam, the logger, the database client and settings read
 * the detection inputs would use, and — only where a case says so — the
 * stage's `detectInAttachmentText`, to make it not finish or find what a
 * case needs.
 *
 * @see lib/orchestration/privacy/attachments.ts
 */
import { randomBytes } from 'node:crypto';

import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));
const detection = vi.hoisted(() => ({
  override: null as null | ((text: string) => unknown),
}));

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
vi.mock('@/lib/orchestration/llm/privacy-stage', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/orchestration/llm/privacy-stage')>();
  return {
    ...real,
    detectInAttachmentText: vi.fn((...args: Parameters<typeof real.detectInAttachmentText>) =>
      detection.override ? detection.override(args[0]) : real.detectInAttachmentText(...args)
    ),
  };
});

import {
  prepareAttachments,
  unreadableMessage,
  type PreparationPolicy,
} from '@/lib/orchestration/privacy/attachments';
import { preparationOf, readTextOf } from '@/lib/orchestration/privacy/media-mark';
import {
  createPrivacyScope,
  privacySummary,
  runInPrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import type { ContentPart } from '@/lib/orchestration/llm/types';
import {
  __resetPrivacyAdaptersForTests,
  registerMediaProcessor,
} from '@/lib/privacy/adapters/registry';
import type {
  MediaProcessor,
  MediaReadResult,
  PrivacyMode,
  PrivacyPolicy,
} from '@/lib/privacy/adapters/types';
import { readImage } from '@/lib/privacy/media/core-processor';
import { closeOcrWorkers } from '@/lib/privacy/media/ocr';
import { PAINT_COLOUR } from '@/lib/privacy/media/paint';
import { attachment } from '@/tests/helpers/attachment-files';
import {
  makeLowConfidencePng,
  makeNoTextPng,
  makePayslipPng,
  PAYSLIP_PLAIN,
  PAYSLIP_SEEDED,
} from '@/tests/helpers/attachment-images';

// A cold OCR start plus a few reads.
const SLOW = 60_000;

function policyFor(mode: PrivacyMode): PreparationPolicy {
  const policy: PrivacyPolicy = {
    mode,
    ignoredEntityTypes: [],
    protectLocalProviders: false,
    onDetectorFailure: 'fallback',
    confidentialPersonal: 'allow',
    confidentialCommercial: 'allow',
  };
  return { policy, forwardedUntouched: mode === 'off' };
}

const payslipPng = makePayslipPng();
const payslip = attachment('payslip.png', 'image/png', payslipPng);
const SEEDED = Object.values(PAYSLIP_SEEDED);

function imageBytes(part: ContentPart | undefined): Buffer {
  if (!part || part.type !== 'image' || part.source.type !== 'base64') {
    throw new Error(`expected a base64 image part, got ${part?.type}`);
  }
  return Buffer.from(part.source.data, 'base64');
}

async function ocrText(bytes: Buffer): Promise<string> {
  const read = await readImage(
    { mediaType: 'image/png', bytes },
    { signal: new AbortController().signal, scopeId: 'second-pass' }
  );
  if (read.kind !== 'image') throw new Error(`second pass did not read: ${JSON.stringify(read)}`);
  return read.words.map((w) => w.text).join(' ');
}

function appProcessor(id: string, read: MediaProcessor['read']): MediaProcessor {
  return { id, egress: 'in_process', mediaTypes: ['image/png'], read };
}

/** Words an app's reader returns for an image of `width` × `height`. */
function wordsResult(
  words: { text: string; confidence?: number; x?: number }[],
  width = 400,
  height = 100
): MediaReadResult {
  let x = 0;
  return {
    kind: 'image',
    width,
    height,
    words: words.map((w) => {
      const box = { x: w.x ?? x, y: 10, width: 8 * w.text.length, height: 20 };
      x = box.x + box.width + 10;
      return { text: w.text, box, confidence: w.confidence ?? 0.95 };
    }),
  };
}

afterAll(async () => {
  await closeOcrWorkers();
});

beforeEach(() => {
  vi.clearAllMocks();
  __resetPrivacyAdaptersForTests();
  seam.init.mockImplementation(() => undefined);
  detection.override = null;
});

describe.each<PrivacyMode>(['pseudonymise', 'redact'])('mode %s: a payslip', (mode) => {
  it(
    'is sent painted and marked checked; a second OCR pass finds no seeded value, and the rest still reads',
    async () => {
      const scope = createPrivacyScope({ scopeId: `payslip-${mode}` });
      const prepared = await runInPrivacyScope(scope, () =>
        prepareAttachments([payslip], { policy: policyFor(mode) })
      );

      expect(prepared.unreadable).toEqual([]);
      expect(prepared.sendsImage).toBe(true);
      const part = prepared.parts[0];
      expect(preparationOf(part)).toBe('checked');
      expect(part.type === 'image' && part.source.type === 'base64' && part.source.mediaType).toBe(
        'image/png'
      );
      const painted = imageBytes(part);
      expect(painted.equals(payslipPng)).toBe(false);

      const again = await ocrText(painted);
      for (const value of SEEDED) expect(again).not.toContain(value);
      for (const surname of ['Okonkwo', 'margaret', '900123']) expect(again).not.toContain(surname);
      for (const plain of PAYSLIP_PLAIN) expect(again).toContain(plain);

      // What was painted is counted on the turn's record: no text part holds it.
      expect(privacySummary(scope)?.counts).toMatchObject({
        PERSON: 1,
        EMAIL: 1,
        UK_NINO: 1,
        PHONE: 1,
      });
    },
    SLOW
  );
});

describe('the painted boxes', () => {
  it(
    'cover every seeded word in one flat colour, while each plain word is left as it was',
    async () => {
      const original = await readImage(
        { mediaType: 'image/png', bytes: payslipPng },
        { signal: new AbortController().signal, scopeId: 'boxes' }
      );
      if (original.kind !== 'image') throw new Error('the payslip did not read');
      const prepared = await prepareAttachments([payslip], { policy: policyFor('pseudonymise') });
      const { data, info } = await sharp(imageBytes(prepared.parts[0]))
        .raw()
        .toBuffer({ resolveWithObject: true });
      const coloursIn = (box: { x: number; y: number; width: number; height: number }) => {
        const colours = new Set<string>();
        for (let y = Math.floor(box.y); y < Math.ceil(box.y + box.height); y++) {
          for (let x = Math.floor(box.x); x < Math.ceil(box.x + box.width); x++) {
            const i = (y * info.width + x) * info.channels;
            colours.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
          }
        }
        return colours;
      };
      // Each seeded value's words, and every run of neighbours joined: where
      // the font sets its spaces narrow (macOS's default sans-serif, used
      // when DejaVu Sans is absent) the engine reads "15 36" as "1536".
      const seededRuns = new Set(
        SEEDED.flatMap((v) => {
          const parts = v.split(' ');
          const runs: string[] = [];
          for (let i = 0; i < parts.length; i++) {
            for (let j = i + 1; j <= parts.length; j++) runs.push(parts.slice(i, j).join(''));
          }
          return runs;
        })
      );
      const seededChars = SEEDED.join('').replaceAll(' ', '').length;
      const black = `${PAINT_COLOUR.r},${PAINT_COLOUR.g},${PAINT_COLOUR.b}`;
      let checkedChars = 0;
      for (const word of original.words) {
        const colours = coloursIn(word.box);
        if (seededRuns.has(word.text)) {
          checkedChars += word.text.length;
          expect([...colours]).toEqual([black]);
        } else if ((PAYSLIP_PLAIN as readonly string[]).includes(word.text)) {
          // Still ink on paper: more than one colour.
          expect(colours.size).toBeGreaterThan(1);
        }
      }
      // By characters, not words, so how the engine splits a value does not
      // matter: all but one short word's worth must have been found and
      // checked black (the email address alone is 28 of the 63).
      expect(checkedChars).toBeGreaterThanOrEqual(seededChars - 8);
    },
    SLOW
  );
});

describe('mode block', () => {
  it(
    'refuses a payslip holding personal details, naming the file as holding them',
    async () => {
      const prepared = await prepareAttachments([payslip], { policy: policyFor('block') });

      expect(prepared.parts).toEqual([]);
      expect(prepared.unreadable).toEqual([
        { name: 'payslip.png', mediaType: 'image/png', reason: 'personal_data' },
      ]);
      expect(unreadableMessage(prepared.unreadable)).toBe(
        '"payslip.png" contains personal details that this deployment does not send to an AI provider, so your message was not sent.'
      );
    },
    SLOW
  );

  it(
    'refuses it whatever the agent switch says: it was read, so the switch never applies',
    async () => {
      const prepared = await prepareAttachments([payslip], {
        policy: policyFor('block'),
        sendUnchecked: true,
      });
      expect(prepared.unreadable.map((u) => u.reason)).toEqual(['personal_data']);
    },
    SLOW
  );

  it('sends an image whose words hold nothing personal, re-encoded and marked checked', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () =>
          wordsResult([{ text: 'Gross' }, { text: 'pay' }, { text: '2,450.00' }])
        )
      )
    );
    const plain = await sharp({
      create: { width: 400, height: 100, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    const prepared = await prepareAttachments([attachment('totals.png', 'image/png', plain)], {
      policy: policyFor('block'),
    });

    expect(prepared.unreadable).toEqual([]);
    expect(preparationOf(prepared.parts[0])).toBe('checked');
  });
});

describe('mode detect', () => {
  it(
    'sends the payslip byte for byte as uploaded and counts what its words hold',
    async () => {
      const scope = createPrivacyScope({ scopeId: 'detect' });
      const prepared = await runInPrivacyScope(scope, () =>
        prepareAttachments([payslip], {
          policy: { ...policyFor('detect'), forwardedUntouched: false },
        })
      );

      const part = prepared.parts[0];
      expect(part.type === 'image' && part.source.type === 'base64' && part.source.data).toBe(
        payslip.data
      );
      expect(preparationOf(part)).toBe('as_uploaded');
      expect(privacySummary(scope)?.counts).toMatchObject({ EMAIL: 1, UK_NINO: 1, PHONE: 1 });
    },
    SLOW
  );

  it(
    'sends a low-confidence image as uploaded and counts it as unread, not by its words',
    async () => {
      const low = attachment('blurry.png', 'image/png', await makeLowConfidencePng());
      const scope = createPrivacyScope({ scopeId: 'detect-low' });
      const prepared = await runInPrivacyScope(scope, () =>
        prepareAttachments([low], { policy: { ...policyFor('detect'), forwardedUntouched: false } })
      );

      expect(prepared.parts[0]?.type === 'image' && prepared.parts[0].source).toMatchObject({
        data: low.data,
      });
      expect(privacySummary(scope)?.unreadableAttachments).toBe(1);
    },
    SLOW
  );
});

describe('images that cannot be read reliably', () => {
  it(
    'a low-confidence image and an image with no text are unreadable under pseudonymise',
    async () => {
      const low = attachment('blurry.png', 'image/png', await makeLowConfidencePng());
      const none = attachment('landscape.png', 'image/png', makeNoTextPng());
      const prepared = await prepareAttachments([low, none], {
        policy: policyFor('pseudonymise'),
      });

      expect(prepared.parts).toEqual([]);
      expect(prepared.unreadable).toEqual([
        { name: 'blurry.png', mediaType: 'image/png', reason: 'low_confidence' },
        { name: 'landscape.png', mediaType: 'image/png', reason: expect.any(String) },
      ]);
      expect(['low_confidence', 'no_text_layer']).toContain(prepared.unreadable[1].reason);
    },
    SLOW
  );

  it(
    'with the agent switch on, goes as uploaded marked unchecked, never checked',
    async () => {
      const low = attachment('blurry.png', 'image/png', await makeLowConfidencePng());
      const prepared = await prepareAttachments([low], {
        policy: policyFor('pseudonymise'),
        sendUnchecked: true,
      });

      expect(prepared.unreadable).toEqual([]);
      expect(preparationOf(prepared.parts[0])).toBe('unchecked');
      expect(imageBytes(prepared.parts[0]).toString('base64')).toBe(low.data);
    },
    SLOW
  );

  it("applies core's bar to an app's reader too: its poorly read words are unreadable", async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () =>
          wordsResult([
            { text: 'Jane', confidence: 0.4 },
            { text: 'Doe', confidence: 0.5 },
          ])
        )
      )
    );
    const prepared = await prepareAttachments([payslip], { policy: policyFor('pseudonymise') });

    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['low_confidence']);
  });

  it('is unreadable when the detectors did not finish (incomplete), never checked', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () => wordsResult([{ text: 'Gross' }, { text: 'pay' }]))
      )
    );
    detection.override = () => ({ spans: [], failedAdapters: ['core.rules'], incomplete: true });
    const prepared = await prepareAttachments([payslip], { policy: policyFor('pseudonymise') });

    expect(prepared.parts).toEqual([]);
    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['failed']);
  });

  it('is unreadable when a finding cannot be placed on any word', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () => wordsResult([{ text: 'Gross' }, { text: 'pay' }]))
      )
    );
    // "Gross pay": the space between the words, at offset 5.
    detection.override = () => ({
      spans: [{ start: 5, end: 6, type: 'PERSON', confidence: 1 }],
      failedAdapters: [],
      incomplete: false,
    });
    const prepared = await prepareAttachments([payslip], { policy: policyFor('pseudonymise') });

    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['other']);
  });

  it('is unreadable when painting fails', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () =>
          wordsResult([{ text: 'Email' }, { text: PAYSLIP_SEEDED.email }])
        )
      )
    );
    const notAnImage = attachment('broken.png', 'image/png', Buffer.from('not an image at all'));
    const prepared = await prepareAttachments([notAnImage], { policy: policyFor('pseudonymise') });

    expect(prepared.parts).toEqual([]);
    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['failed']);
  });
});

describe('round 1 review fixes', () => {
  it(
    'notes the read text on a painted image for the stage to classify, and on a detect image too',
    async () => {
      const painted = await prepareAttachments([payslip], { policy: policyFor('pseudonymise') });
      expect(readTextOf(painted.parts[0])).toContain(PAYSLIP_SEEDED.email);
      const counted = await prepareAttachments([payslip], {
        policy: { ...policyFor('detect'), forwardedUntouched: false },
      });
      expect(readTextOf(counted.parts[0])).toContain('Payslip');
    },
    SLOW
  );

  it('refuses, whatever the switch says, an image shown to hold personal details whose finding cannot be placed', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () => wordsResult([{ text: 'Gross' }, { text: 'pay' }]))
      )
    );
    detection.override = () => ({
      spans: [{ start: 5, end: 6, type: 'PERSON', confidence: 1 }],
      failedAdapters: [],
      incomplete: false,
    });
    const prepared = await prepareAttachments([payslip], {
      policy: policyFor('pseudonymise'),
      sendUnchecked: true,
    });

    expect(prepared.parts).toEqual([]);
    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['other']);
  });

  it('refuses, whatever the switch says, an image holding personal details that could not be painted', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () =>
          wordsResult([{ text: 'Email' }, { text: PAYSLIP_SEEDED.email }])
        )
      )
    );
    const notAnImage = attachment('broken.png', 'image/png', Buffer.from('not an image at all'));
    const prepared = await prepareAttachments([notAnImage], {
      policy: policyFor('pseudonymise'),
      sendUnchecked: true,
    });

    expect(prepared.parts).toEqual([]);
    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['failed']);
  });

  it('refuses an image that comes out of painting larger than a chat accepts for one file', async () => {
    // Noise does not compress: 1,600 × 1,600 pixels re-encode to about 7.7 MB
    // of PNG, past the 7,500,000 base64 characters one attachment may be.
    const side = 1600;
    const noise = randomBytes(side * side * 3);
    const png = await sharp(noise, { raw: { width: side, height: side, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () =>
          wordsResult([{ text: 'Email' }, { text: PAYSLIP_SEEDED.email }], side, side)
        )
      )
    );

    const prepared = await prepareAttachments([attachment('scan.png', 'image/png', png)], {
      policy: policyFor('pseudonymise'),
      sendUnchecked: true,
    });

    expect(prepared.parts).toEqual([]);
    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['failed']);
  });

  it('with nothing found, an image that could not be re-encoded is a file nothing could read: the switch sends it unchecked', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () => wordsResult([{ text: 'Gross' }, { text: 'pay' }]))
      )
    );
    const notAnImage = attachment('broken.png', 'image/png', Buffer.from('not an image at all'));
    const prepared = await prepareAttachments([notAnImage], {
      policy: policyFor('pseudonymise'),
      sendUnchecked: true,
    });

    expect(prepared.unreadable).toEqual([]);
    expect(preparationOf(prepared.parts[0])).toBe('unchecked');
  });
});

describe('round 2 review fixes', () => {
  it(
    'records nothing for a turn that ends: a painted payslip beside a blurred image',
    async () => {
      const low = attachment('blurry.png', 'image/png', await makeLowConfidencePng());
      const scope = createPrivacyScope({ scopeId: 'ends' });
      const prepared = await runInPrivacyScope(scope, () =>
        prepareAttachments([payslip, low], { policy: policyFor('pseudonymise') })
      );

      expect(prepared.unreadable.map((u) => u.name)).toEqual(['blurry.png']);
      expect(privacySummary(scope)).toBeUndefined();
    },
    SLOW
  );
});

describe('round 3 review fixes', () => {
  it('refuses, whatever the switch says, an image whose detectors did not finish but already found something', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () =>
          wordsResult([{ text: 'Email' }, { text: PAYSLIP_SEEDED.email }])
        )
      )
    );
    detection.override = (text) => ({
      spans: [{ start: text.indexOf('margaret'), end: text.length, type: 'EMAIL', confidence: 1 }],
      failedAdapters: ['app.outside'],
      incomplete: true,
    });
    const prepared = await prepareAttachments([payslip], {
      policy: policyFor('pseudonymise'),
      sendUnchecked: true,
    });

    expect(prepared.parts).toEqual([]);
    expect(prepared.unreadable.map((u) => u.reason)).toEqual(['failed']);
  });

  it('with nothing found, detectors that did not finish leave a file nothing could check: the switch sends it unchecked', async () => {
    seam.init.mockImplementation(() =>
      registerMediaProcessor(
        appProcessor('acme.reader', async () => wordsResult([{ text: 'Gross' }, { text: 'pay' }]))
      )
    );
    detection.override = () => ({ spans: [], failedAdapters: ['app.outside'], incomplete: true });
    const prepared = await prepareAttachments([payslip], {
      policy: policyFor('pseudonymise'),
      sendUnchecked: true,
    });

    expect(preparationOf(prepared.parts[0])).toBe('unchecked');
  });
});

describe('a sideways phone photo', () => {
  it(
    'is read upright, painted where its words are, and sent upright with none of the seeded values',
    async () => {
      const stored = await sharp(payslipPng).rotate(-90).jpeg().toBuffer();
      const tagged = await sharp(stored).withMetadata({ orientation: 6 }).jpeg().toBuffer();
      const prepared = await prepareAttachments([attachment('slip.jpg', 'image/jpeg', tagged)], {
        policy: policyFor('pseudonymise'),
      });

      expect(prepared.unreadable).toEqual([]);
      const out = imageBytes(prepared.parts[0]);
      const meta = await sharp(out).metadata();
      expect([meta.width, meta.height]).toEqual([1200, 800]);
      const again = await ocrText(await sharp(out).png().toBuffer());
      for (const value of SEEDED) expect(again).not.toContain(value);
      expect(again).toContain('Payslip');
    },
    SLOW
  );
});

describe('metadata', () => {
  it(
    'a checked JPEG carries no EXIF: a GPS position in the upload is not sent',
    async () => {
      const jpeg = await sharp(payslipPng)
        .jpeg()
        .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
        .toBuffer();
      expect((await sharp(jpeg).metadata()).exif).toBeDefined();

      const prepared = await prepareAttachments([attachment('slip.jpg', 'image/jpeg', jpeg)], {
        policy: policyFor('pseudonymise'),
      });

      const out = imageBytes(prepared.parts[0]);
      const meta = await sharp(out).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.exif).toBeUndefined();
    },
    SLOW
  );
});

describe('unreadableMessage', () => {
  it('names files holding personal details and files that could not be checked, apart', () => {
    expect(
      unreadableMessage([
        { name: 'a.png', mediaType: 'image/png', reason: 'personal_data' },
        { name: 'b.png', mediaType: 'image/png', reason: 'personal_data' },
        { name: 'scan.pdf', mediaType: 'application/pdf', reason: 'no_text_layer' },
      ])
    ).toBe(
      '"a.png" and "b.png" contain personal details that this deployment does not send to an AI provider, and "scan.pdf" could not be checked for personal details, so your message was not sent.'
    );
  });
});
