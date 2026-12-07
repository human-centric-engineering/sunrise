/**
 * Unit Tests: lib/billing/balance/wire.ts (§144 t-1216)
 */
import { describe, it, expect } from 'vitest';

import { toWire } from '@/lib/billing/balance/wire';

describe('toWire', () => {
  it('turns a bigint into a decimal string, keeping precision past 2^53', () => {
    expect(toWire(9_007_199_254_740_993n)).toBe('9007199254740993');
    expect(toWire(-5n)).toBe('-5');
    expect(toWire(0n)).toBe('0');
  });

  it('converts bigints at every depth of objects and arrays', () => {
    const wired = toWire({
      amount: 1n,
      nested: { list: [2n, { deep: 3n }] },
    });

    expect(wired).toEqual({ amount: '1', nested: { list: ['2', { deep: '3' }] } });
  });

  it('makes a value JSON.stringify accepts, which it refuses for a bigint', () => {
    const value = { balanceMicros: 10n };

    expect(() => JSON.stringify(value)).toThrow(TypeError);
    expect(JSON.stringify(toWire(value))).toBe('{"balanceMicros":"10"}');
  });

  it('leaves a Date as the same Date, not an empty object', () => {
    const at = new Date('2026-12-07T00:00:00.000Z');

    const wired = toWire({ at });

    expect(wired.at).toBe(at);
  });

  it('leaves null, strings, numbers and booleans alone', () => {
    expect(toWire({ a: null, b: 's', c: 2, d: false, e: undefined })).toEqual({
      a: null,
      b: 's',
      c: 2,
      d: false,
      e: undefined,
    });
  });

  it('does not change its input', () => {
    const input = { n: 1n, list: [2n] };

    toWire(input);

    expect(input).toEqual({ n: 1n, list: [2n] });
  });
});
