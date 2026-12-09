/**
 * Unit Tests: decimal amounts (§144 t-1223)
 *
 * Pure string arithmetic between the price book's whole-number amounts and
 * what staff read and type. Pins: no float anywhere (an 18-digit amount keeps
 * every digit), and what a typed value must look like to be accepted.
 */
import { describe, it, expect } from 'vitest';
import {
  basisPointsToPercent,
  fromScaledInteger,
  fromScaledIntegerFixed,
  groupThousands,
  percentToBasisPoints,
  toScaledInteger,
} from '@/lib/billing/decimal-amount';

describe('toScaledInteger', () => {
  it.each([
    ['12.5', 6, '12500000'],
    ['12', 6, '12000000'],
    ['0.000001', 6, '1'],
    ['0', 6, '0'],
    ['0.0', 6, '0'],
    ['007.5', 6, '7500000'],
    ['  40  ', 2, '4000'],
    ['40.', 2, null],
    ['.5', 2, null],
  ])('turns %j at %i places into %j', (typed, decimals, expected) => {
    expect(toScaledInteger(typed, decimals)).toBe(expected);
  });

  it('keeps every digit of an amount past 2^53', () => {
    // 2^53 = 9007199254740992; a float would round the trailing digits.
    expect(toScaledInteger('999999999999.999999', 6)).toBe('999999999999999999');
    expect(toScaledInteger('9007199254740993', 0)).toBe('9007199254740993');
  });

  it('refuses more decimal places than the scale', () => {
    expect(toScaledInteger('1.0000001', 6)).toBeNull();
    expect(toScaledInteger('1.001', 2)).toBeNull();
  });

  it('accepts an exact number of places', () => {
    expect(toScaledInteger('1.00', 2)).toBe('100');
  });

  it.each(['-1', '+1', '1e3', '1E3', '1,000', '1,5', '', '   ', 'abc', '1 2', '1.2.3', '0x10'])(
    'refuses %j as not a number of zero or more',
    (typed) => {
      expect(toScaledInteger(typed, 6)).toBeNull();
    }
  );

  it('strips leading zeros but leaves a single zero', () => {
    expect(toScaledInteger('0.5', 6)).toBe('500000');
    expect(toScaledInteger('00', 0)).toBe('0');
  });
});

describe('fromScaledInteger', () => {
  it.each([
    ['12500000', 6, '12.5'],
    ['1000000', 6, '1'],
    ['1', 6, '0.000001'],
    ['0', 6, '0'],
    ['100', 2, '1'],
    ['5', 2, '0.05'],
    ['4000', 2, '40'],
    ['42', 0, '42'],
  ])('reads %j at %i places as %j', (scaled, decimals, expected) => {
    expect(fromScaledInteger(scaled, decimals)).toBe(expected);
  });

  it('keeps every digit of an 18-digit amount', () => {
    expect(fromScaledInteger('999999999999999999', 6)).toBe('999999999999.999999');
    expect(fromScaledInteger('123456789012345678', 6)).toBe('123456789012.345678');
  });

  it('returns a stored oddity as it is, so it is shown and not lost', () => {
    expect(fromScaledInteger('-5', 6)).toBe('-5');
    expect(fromScaledInteger('1.5', 6)).toBe('1.5');
    expect(fromScaledInteger('', 6)).toBe('');
    expect(fromScaledInteger('abc', 6)).toBe('abc');
  });

  it('round trips with toScaledInteger, including past 2^53', () => {
    for (const scaled of ['0', '1', '12500000', '9007199254740993', '999999999999999999']) {
      const typed = fromScaledInteger(scaled, 6);
      expect(toScaledInteger(typed, 6)).toBe(scaled);
    }
  });
});

describe('fromScaledIntegerFixed', () => {
  it.each([
    ['4000', 2, 2, '40.00'],
    ['4050', 2, 2, '40.50'],
    ['4005', 2, 2, '40.05'],
    ['12500000', 6, 2, '12.50'],
    ['1234567', 6, 2, '1.234567'],
    ['0', 6, 2, '0.00'],
  ])('reads %j at %i places with at least %i as %j', (scaled, decimals, min, expected) => {
    expect(fromScaledIntegerFixed(scaled, decimals, min)).toBe(expected);
  });

  it('adds no places when the minimum is zero', () => {
    expect(fromScaledIntegerFixed('4000', 2, 0)).toBe('40');
  });

  it('returns a stored oddity unpadded', () => {
    expect(fromScaledIntegerFixed('-5', 2, 2)).toBe('-5');
  });
});

describe('groupThousands', () => {
  it.each([
    ['10000.5', '10,000.5'],
    ['1000', '1,000'],
    ['999', '999'],
    ['1234567', '1,234,567'],
    ['999999999999.999999', '999,999,999,999.999999'],
    ['0.123456', '0.123456'],
  ])('groups %j as %j and leaves the fraction alone', (decimal, expected) => {
    expect(groupThousands(decimal)).toBe(expected);
  });

  it('returns what is not a decimal unchanged', () => {
    expect(groupThousands('-1000')).toBe('-1000');
    expect(groupThousands('abc')).toBe('abc');
    expect(groupThousands('')).toBe('');
  });
});

describe('basisPointsToPercent', () => {
  it.each([
    [2200, '22'],
    [1250, '12.5'],
    [5, '0.05'],
    [0, '0'],
    [100000, '1000'],
  ])('reads %i basis points as %j percent', (bps, expected) => {
    expect(basisPointsToPercent(bps)).toBe(expected);
  });
});

describe('percentToBasisPoints', () => {
  it.each([
    ['22', 2200],
    ['12.5', 1250],
    ['0.05', 5],
    ['0', 0],
    [' 25 ', 2500],
    ['1000', 100000],
  ])('turns %j into %i basis points', (typed, expected) => {
    expect(percentToBasisPoints(typed)).toBe(expected);
  });

  it.each(['abc', '', '-5', '1e2', '12,5', '1.005'])('answers null for %j', (typed) => {
    expect(percentToBasisPoints(typed)).toBeNull();
  });

  it('answers null past 15 digits, where Number() would round', () => {
    // 14 digits typed + 2 places = 16 scaled digits.
    expect(percentToBasisPoints('12345678901234')).toBeNull();
    // 13 digits typed + 2 places = 15 scaled digits: still accepted.
    expect(percentToBasisPoints('1234567890123')).toBe(123456789012300);
  });

  it('round trips with basisPointsToPercent', () => {
    for (const bps of [0, 1, 99, 2200, 1250, 100000]) {
      expect(percentToBasisPoints(basisPointsToPercent(bps))).toBe(bps);
    }
  });
});
