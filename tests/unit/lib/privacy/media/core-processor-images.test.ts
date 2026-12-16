// @vitest-environment node
/**
 * Tests: `core.media` reading images with OCR (§129 t-1258) — the REAL engine
 * (`tesseract.js`, English, worker threads) and `sharp` over images
 * generated in code (`tests/helpers/attachment-images.ts`). Nothing here
 * touches the network (`ocr-network.test.ts` proves it).
 */
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';

import {
  CORE_IMAGE_TYPES,
  coreMediaProcessor,
  MAX_OCR_SIDE,
  readImage,
} from '@/lib/privacy/media/core-processor';
import { closeOcrWorkers } from '@/lib/privacy/media/ocr';
import { MAX_IMAGE_PIXELS } from '@/lib/privacy/media/paint';
import type { MediaReadResult } from '@/lib/privacy/adapters/types';
import { makeNoTextPng, makePayslipPng, PAYSLIP_SEEDED } from '@/tests/helpers/attachment-images';

const SLOW = 60_000;

function read(mediaType: string, bytes: Buffer): Promise<MediaReadResult> {
  return readImage(
    { mediaType, bytes: new Uint8Array(bytes) },
    { signal: new AbortController().signal, scopeId: 'images' }
  );
}

function asImage(result: MediaReadResult) {
  if (result.kind !== 'image')
    throw new Error(`expected an image read, got ${JSON.stringify(result)}`);
  return result;
}

afterAll(async () => {
  await closeOcrWorkers();
});

describe('core.media: images', () => {
  it('routes every image type it declares to OCR', () => {
    expect(CORE_IMAGE_TYPES).toEqual(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
  });

  it(
    'reads the payslip to words in reading order, with boxes inside the image and confidence 0–1',
    async () => {
      const result = asImage(
        await coreMediaProcessor().read(
          { mediaType: 'image/png', bytes: makePayslipPng() },
          { signal: new AbortController().signal, scopeId: 'images' }
        )
      );

      expect([result.width, result.height]).toEqual([1200, 800]);
      const text = result.words.map((w) => w.text).join(' ');
      expect(text).toContain(PAYSLIP_SEEDED.email);
      expect(text).toContain(PAYSLIP_SEEDED.name);
      expect(text.indexOf('Payslip')).toBeLessThan(text.indexOf('Employee'));
      for (const w of result.words) {
        expect(w.confidence).toBeGreaterThanOrEqual(0);
        expect(w.confidence).toBeLessThanOrEqual(1);
        expect(w.box.x + w.box.width).toBeLessThanOrEqual(1200);
        expect(w.box.y + w.box.height).toBeLessThanOrEqual(800);
      }
      const email = result.words.find((w) => w.text === PAYSLIP_SEEDED.email);
      // Drawn at x 60 on the line whose baseline is y 220, in 26px type.
      expect(email?.box.y).toBeGreaterThan(190);
      expect((email?.box.y ?? 0) + (email?.box.height ?? 0)).toBeLessThan(235);
    },
    SLOW
  );

  it.each([
    ['image/jpeg', 'jpeg'],
    ['image/webp', 'webp'],
    ['image/gif', 'gif'],
  ] as const)(
    'reads %s',
    async (mediaType, format) => {
      const bytes = await sharp(makePayslipPng()).toFormat(format).toBuffer();
      const text = asImage(await read(mediaType, bytes))
        .words.map((w) => w.text)
        .join(' ');
      expect(text).toContain('Payslip');
    },
    SLOW
  );

  it(
    'reads a sideways photo upright, as its EXIF orientation says, and gives boxes in stored pixels',
    async () => {
      // Stored turned a quarter anticlockwise, with orientation 6 saying to turn it back.
      const stored = await sharp(makePayslipPng()).rotate(-90).toBuffer();
      const tagged = await sharp(stored).withMetadata({ orientation: 6 }).png().toBuffer();
      const result = asImage(await read('image/png', tagged));

      expect([result.width, result.height]).toEqual([800, 1200]);
      const email = result.words.find((w) => w.text === PAYSLIP_SEEDED.email);
      expect(email).toBeDefined();
      // Upright the email sits at y ≈ 195–230 from the top, x from 60; stored
      // turned anticlockwise, that is x ≈ 195–230 and y from 1200 − 60 upward.
      expect(email?.box.width).toBeLessThan(60);
      expect(email?.box.height).toBeGreaterThan(300);
      expect(email?.box.x).toBeGreaterThan(180);
      expect((email?.box.x ?? 0) + (email?.box.width ?? 0)).toBeLessThan(245);
      expect((email?.box.y ?? 0) + (email?.box.height ?? 0)).toBeLessThanOrEqual(1145);
    },
    SLOW
  );

  it(
    `shrinks an image longer than ${MAX_OCR_SIDE}px for the engine and gives boxes in stored pixels`,
    async () => {
      // The payslip on the right of a 6000px-wide strip.
      const wide = await sharp({
        create: { width: 6000, height: 800, channels: 3, background: '#ffffff' },
      })
        .composite([{ input: makePayslipPng(), left: 4800, top: 0 }])
        .png()
        .toBuffer();
      const result = asImage(await read('image/png', wide));

      expect([result.width, result.height]).toEqual([6000, 800]);
      const payslip = result.words.find((w) => w.text.startsWith('Payslip'));
      expect(payslip?.box.x).toBeGreaterThan(4800);
      expect(payslip?.box.x).toBeLessThan(4900);
    },
    SLOW
  );

  it(
    'reads an image with no text to few or no words, all of low confidence',
    async () => {
      const result = asImage(await read('image/png', makeNoTextPng()));
      for (const w of result.words) expect(w.confidence).toBeLessThan(0.6);
    },
    SLOW
  );

  it('is unsupported for an animated image', async () => {
    const frame = (background: string) =>
      sharp({ create: { width: 20, height: 20, channels: 3, background } })
        .png()
        .toBuffer();
    const animated = await sharp([await frame('#ffffff'), await frame('#000000')], {
      join: { animated: true },
    })
      .gif()
      .toBuffer();

    expect(await read('image/gif', animated)).toEqual({
      kind: 'unreadable',
      reason: 'unsupported',
      detail: 'more than one frame',
    });
  });

  it('is corrupt for bytes that are not an image', async () => {
    expect(await read('image/png', Buffer.from('not an image'))).toMatchObject({
      kind: 'unreadable',
      reason: 'corrupt',
    });
  });

  it('is too_large past the pixel limit, without decoding it', async () => {
    const side = Math.ceil(Math.sqrt(MAX_IMAGE_PIXELS)) + 1;
    const huge = await sharp({
      create: { width: side, height: side, channels: 3, background: '#ffffff' },
      limitInputPixels: false,
    })
      .png({ compressionLevel: 9 })
      .toBuffer();

    expect(await read('image/png', huge)).toMatchObject({
      kind: 'unreadable',
      reason: 'too_large',
    });
  });

  it('is unreadable, never words, when the read is abandoned before it starts', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await readImage(
      { mediaType: 'image/png', bytes: makePayslipPng() },
      { signal: controller.signal, scopeId: 'images' }
    );
    expect(result).toEqual({ kind: 'unreadable', reason: 'other', detail: 'OCR aborted' });
  });
});
