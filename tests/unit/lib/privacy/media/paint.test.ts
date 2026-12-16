// @vitest-environment node
/**
 * Tests: lib/privacy/media/paint.ts — painting boxes over an image with
 * `sharp` (§129 t-1258): one flat colour, padded, in the image's own format,
 * upright for every EXIF orientation, with no metadata.
 */
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import {
  MAX_IMAGE_PIXELS,
  orientRect,
  padding,
  unorientRect,
  PAINT_COLOUR,
  paintImage,
  UnpaintableImageError,
} from '@/lib/privacy/media/paint';

const W = 120;
const H = 80;

function white(width = W, height = H) {
  return sharp({ create: { width, height, channels: 3, background: '#ffffff' } });
}

async function pixels(bytes: Buffer) {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  return { at, info };
}

describe('padding', () => {
  it('is a fifth of the box height, at least 3 px', () => {
    expect(padding({ x: 0, y: 0, width: 10, height: 30 })).toBe(6);
    expect(padding({ x: 0, y: 0, width: 10, height: 4 })).toBe(3);
  });
});

describe('paintImage', () => {
  it('fills each box, padded, with one flat colour, and leaves the rest untouched', async () => {
    const png = await white().png().toBuffer();
    const box = { x: 20, y: 30, width: 40, height: 10 };
    const out = await paintImage({
      bytes: png,
      mediaType: 'image/png',
      boxes: [box],
      readSize: { width: W, height: H },
    });
    const { at } = await pixels(out);
    const pad = padding(box);
    const colours = new Set<string>();
    for (let y = box.y - pad; y < box.y + box.height + pad; y++) {
      for (let x = box.x - pad; x < box.x + box.width + pad; x++) colours.add(at(x, y).join(','));
    }
    expect([...colours]).toEqual([`${PAINT_COLOUR.r},${PAINT_COLOUR.g},${PAINT_COLOUR.b}`]);
    expect(at(box.x - pad - 1, box.y)).toEqual([255, 255, 255]);
    expect(at(box.x + box.width + pad, box.y)).toEqual([255, 255, 255]);
    expect(at(box.x, box.y + box.height + pad)).toEqual([255, 255, 255]);
    expect(at(0, 0)).toEqual([255, 255, 255]);
  });

  it('scales boxes measured on a smaller copy up to the stored image', async () => {
    const png = await white(240, 160).png().toBuffer();
    const out = await paintImage({
      bytes: png,
      mediaType: 'image/png',
      boxes: [{ x: 50, y: 50, width: 10, height: 10 }],
      readSize: { width: 120, height: 80 },
    });
    const { at } = await pixels(out);
    // Box at 100..120 in stored pixels, padded by 4.
    expect(at(98, 98)).toEqual([0, 0, 0]);
    expect(at(122, 122)).toEqual([0, 0, 0]);
    expect(at(94, 110)).toEqual([255, 255, 255]);
  });

  it('keeps a box at the edge inside the image', async () => {
    const png = await white().png().toBuffer();
    const out = await paintImage({
      bytes: png,
      mediaType: 'image/png',
      boxes: [{ x: 0, y: 0, width: W, height: H }],
      readSize: { width: W, height: H },
    });
    const { at, info } = await pixels(out);
    expect([info.width, info.height]).toEqual([W, H]);
    expect(at(W - 1, H - 1)).toEqual([0, 0, 0]);
  });

  it.each([
    ['image/png', 'png'],
    ['image/jpeg', 'jpeg'],
    ['image/webp', 'webp'],
    ['image/gif', 'gif'],
  ] as const)('sends %s back in its own format', async (mediaType, format) => {
    const input = await white().toFormat(format).toBuffer();
    const out = await paintImage({
      bytes: input,
      mediaType,
      boxes: [{ x: 30, y: 30, width: 40, height: 20 }],
      readSize: { width: W, height: H },
    });
    expect((await sharp(out).metadata()).format).toBe(format);
    // Away from the box's edges, even a lossy format holds the colour.
    const { at } = await pixels(out);
    expect(Math.max(...at(50, 40))).toBeLessThan(16);
  });

  it('sends no transparency: what was transparent is white, as OCR read it', async () => {
    // White text drawn on a fully transparent image: unseen on white, plain on black.
    const input = await sharp({
      create: {
        width: W,
        height: H,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      },
    })
      .png()
      .toBuffer();
    const out = await paintImage({
      bytes: input,
      mediaType: 'image/png',
      boxes: [],
      readSize: { width: W, height: H },
    });
    const meta = await sharp(out).metadata();
    expect(meta.hasAlpha).toBe(false);
    const { at } = await pixels(out);
    expect(at(5, 5)).toEqual([255, 255, 255]);
  });

  it('keeps a palette PNG a palette PNG, with its boxes still black', async () => {
    const input = await white().png({ palette: true }).toBuffer();
    const out = await paintImage({
      bytes: input,
      mediaType: 'image/png',
      boxes: [{ x: 30, y: 30, width: 40, height: 20 }],
      readSize: { width: W, height: H },
    });
    expect((await sharp(out).metadata()).isPalette).toBe(true);
    const { at } = await pixels(out);
    expect(at(50, 40)).toEqual([0, 0, 0]);
  });

  it('writes no metadata: a GPS position in the upload is gone, and so is an ICC profile', async () => {
    const input = await white()
      .jpeg()
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
      .withIccProfile('srgb')
      .toBuffer();
    const before = await sharp(input).metadata();
    expect(before.exif).toBeDefined();
    expect(before.icc).toBeDefined();

    const out = await paintImage({
      bytes: input,
      mediaType: 'image/jpeg',
      boxes: [],
      readSize: { width: W, height: H },
    });
    const after = await sharp(out).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.orientation).toBeUndefined();
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'paints stored-pixel boxes where they are once EXIF orientation %i is applied, and sends the image upright',
    async (orientation) => {
      // The same region marked red in stored pixels, turned upright by sharp,
      // shows where the painted box must land.
      const stored = { left: 10, top: 20, width: 30, height: 10 };
      const base = await white().png().toBuffer();
      const tagged = await sharp(base).withMetadata({ orientation }).png().toBuffer();
      const reference = await sharp(
        await sharp(base)
          .composite([
            {
              input: {
                create: { width: 30, height: 10, channels: 3, background: '#ff0000' },
              },
              left: stored.left,
              top: stored.top,
            },
          ])
          .withMetadata({ orientation })
          .png()
          .toBuffer()
      )
        .autoOrient()
        .png()
        .toBuffer();

      // A box that, padded by 3, is exactly the marked region.
      const out = await paintImage({
        bytes: tagged,
        mediaType: 'image/png',
        boxes: [{ x: 13, y: 23, width: 24, height: 4 }],
        readSize: { width: W, height: H },
      });

      const got = await pixels(out);
      const want = await pixels(reference);
      expect([got.info.width, got.info.height]).toEqual([want.info.width, want.info.height]);
      let mismatched = 0;
      for (let y = 0; y < got.info.height; y++) {
        for (let x = 0; x < got.info.width; x++) {
          const [r, g] = want.at(x, y);
          const red = r > 200 && g < 50;
          const black = got.at(x, y)[0] < 50;
          if (red !== black) mismatched++;
        }
      }
      expect(mismatched).toBe(0);
      expect((await sharp(out).metadata()).orientation).toBeUndefined();
    }
  );

  it('throws for an animated image: a box on one frame would not cover the next', async () => {
    // Two different 20×20 frames (identical ones are merged by the encoder).
    const frame = (background: string) =>
      sharp({ create: { width: 20, height: 20, channels: 3, background } })
        .png()
        .toBuffer();
    const animated = await sharp([await frame('#ffffff'), await frame('#000000')], {
      join: { animated: true },
    })
      .gif()
      .toBuffer();
    expect((await sharp(animated).metadata()).pages).toBeGreaterThan(1);

    await expect(
      paintImage({
        bytes: animated,
        mediaType: 'image/gif',
        boxes: [],
        readSize: { width: 20, height: 20 },
      })
    ).rejects.toThrow(UnpaintableImageError);
  });

  it('throws for an image past the pixel limit, and for a type it does not write', async () => {
    const side = Math.ceil(Math.sqrt(MAX_IMAGE_PIXELS)) + 1;
    const huge = await sharp({
      create: { width: side, height: side, channels: 3, background: '#ffffff' },
      limitInputPixels: false,
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    await expect(
      paintImage({
        bytes: huge,
        mediaType: 'image/png',
        boxes: [],
        readSize: { width: side, height: side },
      })
    ).rejects.toThrow();
    await expect(
      paintImage({
        bytes: Buffer.from('x'),
        mediaType: 'image/svg+xml',
        boxes: [],
        readSize: { width: 1, height: 1 },
      })
    ).rejects.toThrow(UnpaintableImageError);
  });
});

describe('orientRect', () => {
  it('turns a rectangle for orientation 6 (stored on its side, turned clockwise to stand up)', () => {
    expect(orientRect({ left: 10, top: 20, width: 30, height: 5 }, 6, 100, 50)).toEqual({
      left: 25,
      top: 10,
      width: 5,
      height: 30,
    });
  });

  it('leaves orientation 1 and an unknown value alone', () => {
    const r = { left: 1, top: 2, width: 3, height: 4 };
    expect(orientRect(r, 1, 10, 10)).toEqual(r);
    expect(orientRect(r, 9, 10, 10)).toEqual(r);
  });
});

describe('unorientRect', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('undoes orientRect for orientation %i', (orientation) => {
    const r = { left: 7, top: 11, width: 23, height: 5 };
    const upright = orientRect(r, orientation, 100, 50);
    expect(unorientRect(upright, orientation, 100, 50)).toEqual(r);
  });
});
