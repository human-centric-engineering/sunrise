/**
 * Unit Tests: billing currency codes (§144 t-1215)
 *
 * @see lib/billing/currency.ts
 */
import { describe, expect, it } from 'vitest';
import { isCurrencyCode, minorUnitExponent } from '@/lib/billing/currency';

describe('isCurrencyCode', () => {
  it('takes a lower-case ISO 4217 code', () => {
    expect(isCurrencyCode('gbp')).toBe(true);
    expect(isCurrencyCode('usd')).toBe(true);
    expect(isCurrencyCode('jpy')).toBe(true);
  });

  it.each([['GBP'], ['gb'], ['gbpp'], ['xyz'], ['unit'], [''], [null], [826]])(
    'refuses %j',
    (code) => {
      expect(isCurrencyCode(code)).toBe(false);
    }
  );
});

describe('minorUnitExponent', () => {
  it('answers each currency’s minor unit', () => {
    expect(minorUnitExponent('gbp')).toBe(2);
    expect(minorUnitExponent('usd')).toBe(2);
    expect(minorUnitExponent('jpy')).toBe(0);
    expect(minorUnitExponent('kwd')).toBe(3);
  });

  it('throws for a code that is not a currency', () => {
    expect(() => minorUnitExponent('GBP')).toThrow(/ISO 4217/);
    expect(() => minorUnitExponent('xyz')).toThrow(/ISO 4217/);
  });
});
