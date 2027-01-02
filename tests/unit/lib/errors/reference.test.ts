/**
 * The reference people read out and support searches for.
 *
 * @see lib/errors/reference.ts
 */

import { describe, expect, it } from 'vitest';

import {
  createErrorReference,
  errorReferenceFromDigest,
  isErrorReference,
} from '@/lib/errors/reference';

const SHAPE = /^[2-9CDFGHJKMNPQRTVWX]{4}-[2-9CDFGHJKMNPQRTVWX]{4}$/;

describe('createErrorReference', () => {
  it('is two groups of four with no character that reads as another', () => {
    for (let i = 0; i < 500; i++) {
      const reference = createErrorReference();
      expect(reference).toMatch(SHAPE);
      expect(reference).not.toMatch(/[01OILZSBAEUY]/);
    }
  });

  it('does not repeat', () => {
    const seen = new Set(Array.from({ length: 5000 }, createErrorReference));
    // Two of 5,000 collide about once in 9,000 runs; allow that one.
    expect(seen.size).toBeGreaterThanOrEqual(4999);
  });

  it('uses the whole alphabet in every place', () => {
    const made = Array.from({ length: 3000 }, createErrorReference);
    for (const place of [0, 1, 2, 3, 5, 6, 7, 8]) {
      expect(new Set(made.map((reference) => reference[place])).size).toBe(24);
    }
  });
});

describe('errorReferenceFromDigest', () => {
  it('gives the same reference for the same digest', () => {
    expect(errorReferenceFromDigest('2338915123')).toBe(errorReferenceFromDigest('2338915123'));
  });

  it('is fixed: a page from one deploy must match a log line from the next', () => {
    expect(errorReferenceFromDigest('2338915123')).toBe('2Q6R-242R');
  });

  it('looks like any other reference, for a digest of any kind', () => {
    for (const digest of ['1', '4294967295', 'APP_ORDER_GONE', 'é✓', 'x'.repeat(2000)]) {
      expect(errorReferenceFromDigest(digest)).toMatch(SHAPE);
    }
  });

  it('tells neighbouring digests apart', () => {
    const made = Array.from({ length: 20_000 }, (_, i) => errorReferenceFromDigest(String(i)));
    expect(new Set(made).size).toBe(made.length);
  });
});

describe('isErrorReference', () => {
  it('takes a reference and nothing else', () => {
    expect(isErrorReference(createErrorReference())).toBe(true);
    for (const other of ['', 'K7QM3XTP', 'k7qm-3xtp', 'K7QM-3XT0', ' K7QM-3XTP', 7, null]) {
      expect(isErrorReference(other)).toBe(false);
    }
  });
});
