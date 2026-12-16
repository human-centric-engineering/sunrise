/**
 * Tests: the mark preparation puts on an `image` or `document` part
 * (`lib/orchestration/privacy/media-mark.ts`, §129).
 */
import { describe, expect, it } from 'vitest';

import type { ContentPart } from '@/lib/orchestration/llm/types';
import {
  markPrepared,
  MEDIA_PREPARATIONS,
  mayGoUnderProtection,
  noteUncheckedFile,
  uncheckedFileOf,
  preparationOf,
} from '@/lib/orchestration/privacy/media-mark';

type ImagePart = Extract<ContentPart, { type: 'image' }>;
type DocumentPart = Extract<ContentPart, { type: 'document' }>;

function imagePart(): ImagePart {
  return { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } };
}

function documentPart(): DocumentPart {
  return {
    type: 'document',
    name: 'a.pdf',
    source: { type: 'base64', mediaType: 'application/pdf', data: 'AAAA' },
  };
}

describe('markPrepared and preparationOf', () => {
  it('returns the same object, now marked', () => {
    const part = imagePart();

    const marked = markPrepared(part, 'checked');

    expect(marked).toBe(part);
    expect(preparationOf(part)).toBe('checked');
  });

  it('leaves an unmarked part reading undefined', () => {
    expect(preparationOf(imagePart())).toBeUndefined();
    expect(preparationOf({ type: 'text', text: 'hi' })).toBeUndefined();
  });

  it.each(MEDIA_PREPARATIONS)('reads back %s', (how) => {
    expect(preparationOf(markPrepared(documentPart(), how))).toBe(how);
  });

  it('survives an object spread of the part', () => {
    const marked = markPrepared(imagePart(), 'unchecked');

    const copy = { ...marked };

    expect(copy).not.toBe(marked);
    expect(preparationOf(copy)).toBe('unchecked');
  });

  it('is dropped by a JSON round trip', () => {
    const marked = markPrepared(imagePart(), 'checked');
    // Positive control: the mark is there before the round trip.
    expect(preparationOf(marked)).toBe('checked');

    const revived = JSON.parse(JSON.stringify(marked)) as ContentPart;

    expect(revived).toEqual({
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' },
    });
    expect(preparationOf(revived)).toBeUndefined();
  });

  it('puts nothing in the part JSON carries', () => {
    const marked = markPrepared(documentPart(), 'checked');

    expect(JSON.stringify(marked)).not.toContain('checked');
    expect(Object.keys(marked)).toEqual(['type', 'name', 'source']);
  });

  it("is not forged by a string property named like the mark's key", () => {
    const forged = { ...imagePart(), 'sunrise.privacy.media-prepared': 'checked' };

    expect(preparationOf(forged)).toBeUndefined();
    expect(mayGoUnderProtection(forged, 'pseudonymise')).toBe(false);
  });

  it('is not forged by a symbol-keyed value holding something that is not a preparation', () => {
    const part: ContentPart = imagePart();
    Object.defineProperty(part, Symbol.for('sunrise.privacy.media-prepared'), {
      value: 'bogus',
      enumerable: true,
    });

    expect(preparationOf(part)).toBeUndefined();
    expect(mayGoUnderProtection(part, 'pseudonymise')).toBe(false);
  });

  it('is read by a second copy of the module through Symbol.for', () => {
    const part = markPrepared(imagePart(), 'as_uploaded');

    expect(Reflect.get(part, Symbol.for('sunrise.privacy.media-prepared'))).toBe('as_uploaded');
  });
});

describe('mayGoUnderProtection', () => {
  it('lets a text part through', () => {
    expect(mayGoUnderProtection({ type: 'text', text: 'hello' }, 'pseudonymise')).toBe(true);
  });

  it.each([
    ['image', imagePart],
    ['document', documentPart],
  ])('refuses an unmarked %s part', (_type, make) => {
    expect(mayGoUnderProtection(make(), 'pseudonymise')).toBe(false);
  });

  it.each([
    ['image', imagePart],
    ['document', documentPart],
  ])('refuses a %s part marked as_uploaded', (_type, make) => {
    expect(mayGoUnderProtection(markPrepared(make(), 'as_uploaded'), 'pseudonymise')).toBe(false);
  });

  it.each([
    ['image', imagePart],
    ['document', documentPart],
  ])('lets a %s part marked checked through', (_type, make) => {
    expect(mayGoUnderProtection(markPrepared(make(), 'checked'), 'pseudonymise')).toBe(true);
  });

  it.each([
    ['image', 'pseudonymise', imagePart],
    ['document', 'pseudonymise', documentPart],
    ['image', 'redact', imagePart],
    ['document', 'redact', documentPart],
  ] as const)('lets a %s part marked unchecked through under %s', (_type, mode, make) => {
    expect(mayGoUnderProtection(markPrepared(make(), 'unchecked'), mode)).toBe(true);
  });

  // t-1259: `block` promises nothing holding personal data is sent, and a
  // file nobody could read cannot be shown to hold none.
  it.each([
    ['image', imagePart],
    ['document', documentPart],
  ])('refuses a %s part marked unchecked under block', (_type, make) => {
    expect(mayGoUnderProtection(markPrepared(make(), 'unchecked'), 'block')).toBe(false);
  });

  it.each([
    ['image', imagePart],
    ['document', documentPart],
  ])('lets a %s part marked checked through under block', (_type, make) => {
    expect(mayGoUnderProtection(markPrepared(make(), 'checked'), 'block')).toBe(true);
  });

  it('refuses a marked part once the mark is lost to a JSON round trip', () => {
    const revived = JSON.parse(JSON.stringify(markPrepared(imagePart(), 'checked'))) as ContentPart;

    expect(mayGoUnderProtection(revived, 'pseudonymise')).toBe(false);
  });
});

describe('noteUncheckedFile / uncheckedFileOf (t-1259)', () => {
  const file = { id: 'f1', name: 'scan.pdf', mediaType: 'application/pdf' };

  it('reads the file back from an unchecked part, through a spread, and never into JSON', () => {
    const part = noteUncheckedFile(markPrepared(documentPart(), 'unchecked'), file);

    expect(uncheckedFileOf({ ...part })).toEqual(file);
    expect(JSON.stringify(part)).not.toContain('scan.pdf"');
  });

  it('is undefined for a text part, an unmarked part, or a part not marked unchecked', () => {
    expect(uncheckedFileOf({ type: 'text', text: 'x' })).toBeUndefined();
    expect(uncheckedFileOf(documentPart())).toBeUndefined();
    expect(
      uncheckedFileOf(noteUncheckedFile(markPrepared(documentPart(), 'checked'), file))
    ).toBeUndefined();
  });

  it.each([null, 'scan.pdf', { id: 1, name: 'scan.pdf', mediaType: 'application/pdf' }])(
    'is undefined when the noted value is malformed (%j)',
    (value) => {
      const part = markPrepared(documentPart(), 'unchecked');
      Object.defineProperty(part, Symbol.for('sunrise.privacy.media-unchecked-file'), {
        value,
        enumerable: true,
      });
      expect(uncheckedFileOf(part)).toBeUndefined();
    }
  );
});
