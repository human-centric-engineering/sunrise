/**
 * Painting over what an image's words hold (§129 t-1258), with `sharp`.
 *
 * Boxes arrive in pixels of the image as stored, the units every
 * `MediaProcessor` reads in (before any EXIF rotation). The image is turned
 * the way its EXIF orientation says, the boxes turned with it, and each box
 * filled with one flat colour, {@link PAINT_COLOUR}, a little larger than
 * the word ({@link padding}) so no edge of a letter shows. The result is
 * encoded in the format it arrived in, upright, flattened on white as it
 * was read (no transparency is sent), with **no metadata**: `sharp`
 * writes none unless asked, so EXIF (a phone's GPS position, the camera, the
 * time), XMP, IPTC and ICC profiles are dropped, and with them the
 * orientation tag, which is why the pixels are turned first.
 *
 * In `lib/privacy/media/` beside the processor rather than in the chat's
 * preparation: it knows images and boxes, nothing of chats, policies or
 * modes, so any caller that holds an image and its findings can use it.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images*
 */
import type { MediaBox } from '@/lib/privacy/adapters/types';

/** The colour every painted box is filled with. */
export const PAINT_COLOUR = { r: 0, g: 0, b: 0 } as const;

/**
 * The most pixels an image may have to be read or painted: past it the file
 * is `too_large`. A 5 MB upload can hold far more of a flat colour, and
 * decoding one costs four bytes a pixel. A 48-megapixel phone saves 12 MP
 * by default.
 */
export const MAX_IMAGE_PIXELS = 40_000_000;

/**
 * How far a painted box reaches past the word on each side: a fifth of the
 * word's height, at least 3 pixels. The engine's box is tight to the ink it
 * recognised, and anti-aliasing and the odd descender reach past it.
 */
export function padding(box: MediaBox): number {
  return Math.max(3, Math.ceil(box.height * 0.2));
}

/** The formats a chat accepts, and how each is written back. */
type Format = 'jpeg' | 'png' | 'webp' | 'gif';

const FORMATS: Record<string, Format> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export class UnpaintableImageError extends Error {
  constructor(readonly reason: 'unsupported' | 'too_large' | 'animated') {
    super(`image cannot be painted: ${reason}`);
    this.name = 'UnpaintableImageError';
  }
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * A rectangle in stored pixels, as it lies once the image is turned upright
 * for EXIF `orientation` (1–8). `w` and `h` are the stored size.
 */
export function orientRect(r: Rect, orientation: number, w: number, h: number): Rect {
  const { left: x, top: y, width: rw, height: rh } = r;
  switch (orientation) {
    case 2: // mirrored left to right
      return { left: w - x - rw, top: y, width: rw, height: rh };
    case 3: // turned 180°
      return { left: w - x - rw, top: h - y - rh, width: rw, height: rh };
    case 4: // mirrored top to bottom
      return { left: x, top: h - y - rh, width: rw, height: rh };
    case 5: // transposed
      return { left: y, top: x, width: rh, height: rw };
    case 6: // turned 90° clockwise to stand upright
      return { left: h - y - rh, top: x, width: rh, height: rw };
    case 7: // transversed
      return { left: h - y - rh, top: w - x - rw, width: rh, height: rw };
    case 8: // turned 90° anticlockwise to stand upright
      return { left: y, top: w - x - rw, width: rh, height: rw };
    default:
      return r;
  }
}

/**
 * The inverse of {@link orientRect}: a rectangle on the image turned upright
 * for `orientation`, back in stored pixels. `w` and `h` are the stored size.
 */
export function unorientRect(r: Rect, orientation: number, w: number, h: number): Rect {
  // 6 and 8 undo each other; every other orientation undoes itself.
  const inverse = orientation === 6 ? 8 : orientation === 8 ? 6 : orientation;
  const turned = orientation >= 5 && orientation <= 8;
  return orientRect(r, inverse, turned ? h : w, turned ? w : h);
}

/**
 * The image with `boxes` painted over, in its own format, upright, with no
 * metadata. `readSize` is the size the boxes were measured in (a processor's
 * `width` and `height`); they are scaled to the stored image when it
 * differs. Throws when the image cannot be decoded, is past
 * {@link MAX_IMAGE_PIXELS}, or has more than one frame.
 */
export async function paintImage(input: {
  bytes: Buffer;
  mediaType: string;
  boxes: readonly MediaBox[];
  readSize: { width: number; height: number };
}): Promise<Buffer> {
  const format = FORMATS[input.mediaType];
  if (!format) throw new UnpaintableImageError('unsupported');
  const { default: sharp } = await import('sharp');
  const options = { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'error' as const };
  const meta = await sharp(input.bytes, options).metadata();
  const w = meta.width;
  const h = meta.height;
  if (!w || !h) throw new UnpaintableImageError('unsupported');
  if (w * h > MAX_IMAGE_PIXELS) throw new UnpaintableImageError('too_large');
  if ((meta.pages ?? 1) > 1) throw new UnpaintableImageError('animated');
  const sx = w / input.readSize.width;
  const sy = h / input.readSize.height;
  const orientation = meta.orientation ?? 1;
  const rects: Rect[] = [];
  for (const box of input.boxes) {
    const scaled = { x: box.x * sx, y: box.y * sy, width: box.width * sx, height: box.height * sy };
    const pad = padding(scaled);
    const left = Math.max(0, Math.floor(scaled.x - pad));
    const top = Math.max(0, Math.floor(scaled.y - pad));
    const right = Math.min(w, Math.ceil(scaled.x + scaled.width + pad));
    const bottom = Math.min(h, Math.ceil(scaled.y + scaled.height + pad));
    if (right <= left || bottom <= top) continue;
    rects.push(
      orientRect({ left, top, width: right - left, height: bottom - top }, orientation, w, h)
    );
  }
  const painted = sharp(input.bytes, options)
    .autoOrient()
    // On white, as it was read (`readImage` flattens before OCR): text drawn
    // only in the transparent part, unseen on white, would otherwise show on
    // a dark background where the reader never looked.
    .flatten({ background: '#ffffff' })
    .composite(
      rects.map((r) => ({
        input: {
          create: {
            width: r.width,
            height: r.height,
            channels: 3 as const,
            background: PAINT_COLOUR,
          },
        },
        left: r.left,
        top: r.top,
      }))
    );
  // No `keepMetadata()` / `withMetadata()`: nothing of the original's
  // metadata is written.
  switch (format) {
    case 'jpeg':
      return painted.jpeg({ quality: 90 }).toBuffer();
    case 'png':
      // A palette PNG (most screenshots) stays one, so painting does not
      // grow it several times over; black is kept exactly.
      return painted.png({ palette: meta.isPalette === true }).toBuffer();
    case 'webp':
      return painted.webp({ quality: 90 }).toBuffer();
    case 'gif':
      return painted.gif().toBuffer();
  }
}
