// @vitest-environment node
/**
 * Tests: `core.media` when OCR does not finish (§129 t-1258). The engine is
 * replaced by one that times out or whose worker crashed: the image is
 * unreadable, never an image read to words.
 */
import { describe, expect, it, vi } from 'vitest';

const ocr = vi.hoisted(() => ({ reason: 'timeout' }));

vi.mock('@/lib/privacy/media/ocr', () => {
  class OcrFailedError extends Error {
    constructor(readonly reason: string) {
      super(`OCR ${reason}`);
    }
  }
  return {
    OcrFailedError,
    recognizeWords: vi.fn(async () => {
      throw new OcrFailedError(ocr.reason);
    }),
  };
});

import { readImage } from '@/lib/privacy/media/core-processor';
import { makePayslipPng } from '@/tests/helpers/attachment-images';

describe.each(['timeout', 'failed'] as const)('core.media: OCR %s', (reason) => {
  it('is unreadable (other), never words', async () => {
    ocr.reason = reason;
    const result = await readImage(
      { mediaType: 'image/png', bytes: makePayslipPng() },
      { signal: new AbortController().signal, scopeId: 'x' }
    );
    expect(result).toEqual({ kind: 'unreadable', reason: 'other', detail: `OCR ${reason}` });
  });
});
