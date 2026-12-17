/**
 * Tests: lib/privacy/media/image-text.ts — whether an image's words were read
 * well enough to trust, the text the detectors read, and the boxes a finding
 * maps to (§129 t-1258). Pure functions over words made here.
 */
import { describe, expect, it } from 'vitest';

import {
  assessReadability,
  boxesForSpans,
  joinWords,
  LOW_WORD_CONFIDENCE,
  MAX_LOW_CONFIDENCE_SHARE,
  MIN_MEAN_CONFIDENCE,
  textWords,
} from '@/lib/privacy/media/image-text';
import type { MediaWord } from '@/lib/privacy/adapters/types';

function word(text: string, confidence: number, x = 0, y = 0, width = 10, height = 10): MediaWord {
  return { text, confidence, box: { x, y, width, height } };
}

describe('assessReadability', () => {
  it('is readable when the words read sharply, as a printed page does', () => {
    expect(
      assessReadability([word('Payslip', 0.91), word('Employee:', 0.95), word('2026', 0.96)])
    ).toEqual({ readable: true });
  });

  it('is unreadable, no_text_layer, with no words or only blank ones', () => {
    expect(assessReadability([])).toEqual({ readable: false, reason: 'no_text_layer' });
    expect(assessReadability([word('  ', 0.99)])).toEqual({
      readable: false,
      reason: 'no_text_layer',
    });
  });

  it('is unreadable, low_confidence, when the mean confidence is below the bar', () => {
    // Every word above the low-word line, so only the mean can refuse it.
    const words = [word('abcd', 0.84), word('efgh', 0.84)];
    expect(assessReadability(words)).toEqual({ readable: false, reason: 'low_confidence' });
  });

  it('weights the mean by length: one long sharp word outweighs a short blurred one', () => {
    // 20 chars at 0.95 + 1 char at 0.10: mean 0.91; low share 1/21 < 0.05.
    const words = [word('a'.repeat(20), 0.95), word('b', 0.1)];
    expect(assessReadability(words)).toEqual({ readable: true });
  });

  it('is unreadable when too many characters are in poorly read words, whatever the mean', () => {
    // 90 chars at 0.99, 10 chars at 0.59: mean 0.95, low share 0.10.
    const words = [word('a'.repeat(90), 0.99), word('b'.repeat(10), 0.59)];
    expect(assessReadability(words)).toEqual({ readable: false, reason: 'low_confidence' });
  });

  it('holds the measured thresholds', () => {
    expect(MIN_MEAN_CONFIDENCE).toBe(0.85);
    expect(LOW_WORD_CONFIDENCE).toBe(0.6);
    expect(MAX_LOW_CONFIDENCE_SHARE).toBe(0.05);
  });
});

describe('textWords and joinWords', () => {
  it('drops blank words and joins the rest with single spaces, recording each offset', () => {
    const words = textWords([word('Email:', 0.9), word(' ', 0.9), word('a@b.co', 0.9)]);
    const joined = joinWords(words);

    expect(joined.text).toBe('Email: a@b.co');
    expect(joined.offsets).toEqual([
      [0, 6],
      [7, 13],
    ]);
    joined.offsets.forEach(([s, e], i) => expect(joined.text.slice(s, e)).toBe(words[i].text));
  });

  it('counts offsets in UTF-16 units, as the detectors do', () => {
    const joined = joinWords([word('café😀', 0.9), word('x', 0.9)]);
    expect(joined.offsets[1]).toEqual(['café😀'.length + 1, 'café😀'.length + 2]);
  });
});

describe('boxesForSpans', () => {
  const words = [
    word('Employee:', 0.9, 0, 0, 90, 20),
    word('Margaret', 0.9, 100, 0, 80, 20),
    word('Okonkwo', 0.9, 190, 2, 70, 18),
    word('Phone:', 0.9, 0, 40, 60, 20),
    word('07700', 0.9, 70, 40, 50, 20),
  ];
  const joined = joinWords(words);
  const at = (value: string) => {
    const start = joined.text.indexOf(value);
    return { start, end: start + value.length };
  };

  it('merges the words of one finding on one line into one box', () => {
    expect(boxesForSpans(words, joined, [at('Margaret Okonkwo')])).toEqual([
      { x: 100, y: 0, width: 160, height: 20 },
    ]);
  });

  it('covers a whole word a finding touches by one character only', () => {
    expect(boxesForSpans(words, joined, [at('aret Okon')])).toEqual([
      { x: 100, y: 0, width: 160, height: 20 },
    ]);
  });

  it('gives a finding across two lines a box on each', () => {
    expect(boxesForSpans(words, joined, [at('Okonkwo Phone')])).toEqual([
      { x: 190, y: 2, width: 70, height: 18 },
      { x: 0, y: 40, width: 60, height: 20 },
    ]);
  });

  it('gives each finding its own boxes, and touches no other word', () => {
    expect(boxesForSpans(words, joined, [at('Margaret'), at('07700')])).toEqual([
      { x: 100, y: 0, width: 80, height: 20 },
      { x: 70, y: 40, width: 50, height: 20 },
    ]);
  });

  it('is null when a finding touches no word: it cannot be placed on the image', () => {
    const gap = joined.text.indexOf(' ');
    expect(boxesForSpans(words, joined, [{ start: gap, end: gap + 1 }])).toBeNull();
    expect(boxesForSpans(words, joined, [{ start: 9_999, end: 10_000 }])).toBeNull();
  });

  it('is empty with no findings', () => {
    expect(boxesForSpans(words, joined, [])).toEqual([]);
  });
});
