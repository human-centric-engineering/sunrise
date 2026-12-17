/**
 * What core does with an image's words (§129 t-1258): decides whether they
 * were read well enough to trust, joins them into the text the detectors
 * read, and maps each finding back to the word boxes that hold it.
 *
 * These are core's rules whichever processor read the image, core's OCR or
 * an app's: an app can bring its own reader, but not a looser idea of what
 * counts as read. An image nothing could read reliably is never passed as
 * checked.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images*
 */
import type { DetectedSpan, MediaBox, MediaWord } from '@/lib/privacy/adapters/types';

/**
 * Readable only when the words' confidence, weighted by their length, is at
 * least this. Measured on generated pages (spec § Images): sharp printed
 * text reads at 0.91–0.95; a page blurred until an email address and a
 * surname are misread reads at 0.85 and below.
 */
export const MIN_MEAN_CONFIDENCE = 0.85;

/** A word below this confidence counts as poorly read. */
export const LOW_WORD_CONFIDENCE = 0.6;

/**
 * Readable only when at most this share of the characters are in poorly
 * read words. Sharp pages: 0.00–0.01; the blurred pages above: 0.12 and up.
 */
export const MAX_LOW_CONFIDENCE_SHARE = 0.05;

export type Readability =
  { readable: true } | { readable: false; reason: 'no_text_layer' | 'low_confidence' };

/** The words that hold any text. */
export function textWords(words: readonly MediaWord[]): MediaWord[] {
  return words.filter((w) => w.text.trim() !== '');
}

/**
 * Whether an image's words were read well enough to trust that nothing on
 * it was missed: some text, read with a high enough confidence overall and
 * few poorly read words. An image with no text is unreadable too: a reader
 * that finds none cannot tell an image without text from one whose text it
 * could not see.
 */
export function assessReadability(words: readonly MediaWord[]): Readability {
  const read = textWords(words);
  const chars = read.reduce((n, w) => n + w.text.trim().length, 0);
  if (chars === 0) return { readable: false, reason: 'no_text_layer' };
  let weighted = 0;
  let low = 0;
  for (const w of read) {
    const n = w.text.trim().length;
    weighted += w.confidence * n;
    if (w.confidence < LOW_WORD_CONFIDENCE) low += n;
  }
  if (weighted / chars < MIN_MEAN_CONFIDENCE || low / chars > MAX_LOW_CONFIDENCE_SHARE) {
    return { readable: false, reason: 'low_confidence' };
  }
  return { readable: true };
}

/** The words joined into one text, and where each word sits in it (UTF-16 offsets). */
export interface JoinedWords {
  text: string;
  /** Per word of the input, `[start, end)` in `text`. */
  offsets: readonly (readonly [number, number])[];
}

/** Join words with single spaces, in the order given (reading order). */
export function joinWords(words: readonly MediaWord[]): JoinedWords {
  const offsets: [number, number][] = [];
  let text = '';
  for (const w of words) {
    if (text !== '') text += ' ';
    const start = text.length;
    text += w.text;
    offsets.push([start, text.length]);
  }
  return { text, offsets };
}

function sameLine(a: MediaBox, b: MediaBox): boolean {
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return bottom - top >= 0.5 * Math.min(a.height, b.height);
}

function union(a: MediaBox, b: MediaBox): MediaBox {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/**
 * The boxes to paint for `spans`: every whole word a span touches, even by
 * one character, with the words of one span that sit on one line merged
 * into one box, so the gaps between them do not show how long each was.
 * `null` when a span touches no word: a finding that cannot be placed on the
 * image, which the caller treats as an image it could not check.
 */
export function boxesForSpans(
  words: readonly MediaWord[],
  joined: JoinedWords,
  spans: readonly Pick<DetectedSpan, 'start' | 'end'>[]
): MediaBox[] | null {
  const boxes: MediaBox[] = [];
  for (const span of spans) {
    let current: MediaBox | null = null;
    let touched = false;
    for (let i = 0; i < words.length; i++) {
      const [start, end] = joined.offsets[i];
      if (start >= span.end || end <= span.start) continue;
      touched = true;
      const box = words[i].box;
      if (current && sameLine(current, box)) {
        current = union(current, box);
      } else {
        if (current) boxes.push(current);
        current = { ...box };
      }
    }
    if (!touched) return null;
    if (current) boxes.push(current);
  }
  return boxes;
}
