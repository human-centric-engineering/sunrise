/**
 * Unit Tests: lib/billing/balance/amounts.ts (§144 t-1219)
 *
 * Pure, exact decimal arithmetic on bigints for what the billing screens
 * show. Nothing is mocked; `Intl` is the runtime's own. Pins: no float on any
 * path (values past 2^53 survive), rounding is half away from zero, and what
 * `parseScaled` refuses.
 */
import { describe, it, expect } from 'vitest';

import {
  formatMoney,
  formatMoneyMicros,
  formatUnitCount,
  isExactlyOne,
  microsDecimal,
  minorDecimal,
  parseMinor,
  parseScaled,
  scaledDecimal,
  toBigInt,
  unitWorthMinor,
} from '@/lib/billing/balance/amounts';

describe('toBigInt', () => {
  it('passes a bigint through and parses a whole-number string, signed', () => {
    expect(toBigInt(5n)).toBe(5n);
    expect(toBigInt('9007199254740993')).toBe(9_007_199_254_740_993n);
    expect(toBigInt('-42')).toBe(-42n);
  });

  it.each(['1.5', '', ' 1', '1e3', '+1', 'abc', '0x10'])('refuses %j', (value) => {
    expect(() => toBigInt(value)).toThrow(/Not a whole number/);
  });
});

describe('scaledDecimal', () => {
  it.each([
    ['1240500000', 6, '1240.5'],
    ['1000000', 6, '1'],
    ['1', 6, '0.000001'],
    ['0', 6, '0'],
    ['120', 2, '1.2'],
    ['5', 2, '0.05'],
    ['-1240500000', 6, '-1240.5'],
    ['-1', 6, '-0.000001'],
    ['500', 0, '500'],
    ['-500', 0, '-500'],
    ['9007199254740993', 6, '9007199254.740993'],
  ])('writes %s at scale %i as %s', (value, scale, expected) => {
    expect(scaledDecimal(value, scale)).toBe(expected);
  });

  it('takes a bigint as well as a string', () => {
    expect(scaledDecimal(1_500_000n, 6)).toBe('1.5');
  });
});

describe('microsDecimal and minorDecimal', () => {
  it('writes micros at six places', () => {
    expect(microsDecimal(2_500_000n)).toBe('2.5');
  });

  it('writes minor units by the currency’s own exponent', () => {
    expect(minorDecimal(9920n, 'gbp')).toBe('99.2');
    expect(minorDecimal('9920', 'jpy')).toBe('9920');
    expect(minorDecimal(1234n, 'kwd')).toBe('1.234');
  });

  it('refuses something that is not a currency', () => {
    expect(() => minorDecimal(1n, 'GBP')).toThrow(/not a lower-case ISO 4217/);
  });
});

describe('unitWorthMinor', () => {
  it('works out what 1,240 units are worth at 0.08 of the currency a unit, exactly', () => {
    // 1,240 units = 1,240,000,000 micros; 0.08 of a pound = 80,000 micros of GBP.
    // 1,240 × £0.08 = £99.20 = 9,920 pence.
    expect(unitWorthMinor(1_240_000_000n, 80_000n, 'gbp')).toBe(9_920n);
  });

  it('rounds half away from zero, up for a positive balance', () => {
    // 0.5 unit at £0.01 a unit is 0.5 pence.
    expect(unitWorthMinor(500_000n, 10_000n, 'gbp')).toBe(1n);
    // Just under half a penny rounds down.
    expect(unitWorthMinor(499_999n, 10_000n, 'gbp')).toBe(0n);
  });

  it('rounds half away from zero, down for a negative balance', () => {
    expect(unitWorthMinor(-500_000n, 10_000n, 'gbp')).toBe(-1n);
    expect(unitWorthMinor(-499_999n, 10_000n, 'gbp')).toBe(0n);
  });

  it('is zero for no balance', () => {
    expect(unitWorthMinor(0n, 80_000n, 'gbp')).toBe(0n);
  });

  it('uses the currency’s minor-unit exponent: none for yen, three for dinars', () => {
    expect(unitWorthMinor(1_000_000n, 150_000n, 'jpy')).toBe(0n);
    expect(unitWorthMinor(10_000_000n, 150_000n, 'jpy')).toBe(2n);
    expect(unitWorthMinor(1_000_000n, 150_000n, 'kwd')).toBe(150n);
  });

  it('keeps exact digits for a balance far past 2^53', () => {
    // 9,007,199,254,740,993 micros × 1,000,000 (one unit a currency unit) = same in minor ×100 / 1e6.
    expect(unitWorthMinor(9_007_199_254_740_993_000_000n, 1_000_000n, 'gbp')).toBe(
      900_719_925_474_099_300n
    );
  });
});

describe('formatMoney', () => {
  it('formats minor units in the viewer’s locale and currency', () => {
    expect(formatMoney('en-GB', 9920n, 'gbp')).toBe('£99.20');
    expect(formatMoney('en-US', '1234567', 'usd')).toBe('$12,345.67');
  });

  it('formats a zero-decimal currency with no fraction', () => {
    expect(formatMoney('en', 500n, 'jpy')).toBe('¥500');
  });

  it('formats a negative amount', () => {
    expect(formatMoney('en-US', -250n, 'usd')).toBe('-$2.50');
  });

  it('is exact past 2^53', () => {
    expect(formatMoney('en-US', '900719925474099301', 'usd')).toBe('$9,007,199,254,740,993.01');
  });
});

describe('formatMoneyMicros', () => {
  it('formats micros of money to the currency’s own digits', () => {
    expect(formatMoneyMicros('en-GB', 12_500_000n, 'gbp')).toBe('£12.50');
    expect(formatMoneyMicros('en-US', '1000000', 'usd')).toBe('$1.00');
  });
});

describe('formatUnitCount', () => {
  it('formats micros as a count of the unit, with at most two decimals by default', () => {
    expect(formatUnitCount('en', 1_240_500_000n)).toBe('1,240.5');
    expect(formatUnitCount('en', 1_234_567n)).toBe('1.23');
  });

  it('takes the number of decimals to keep', () => {
    expect(formatUnitCount('en', 1_234_567n, 4)).toBe('1.2346');
    expect(formatUnitCount('en', 1_234_567n, 0)).toBe('1');
  });

  it('groups in the viewer’s locale', () => {
    expect(formatUnitCount('de', 1_240_500_000n)).toBe('1.240,5');
  });
});

describe('isExactlyOne', () => {
  it('is true for exactly one million micros, from a bigint or a string', () => {
    expect(isExactlyOne(1_000_000n)).toBe(true);
    expect(isExactlyOne('1000000')).toBe(true);
  });

  it.each([0n, 999_999n, 1_000_001n, -1_000_000n, 2_000_000n])('is false for %s', (value) => {
    expect(isExactlyOne(value)).toBe(false);
  });
});

describe('parseScaled', () => {
  it.each([
    ['200', 6, 200_000_000n],
    ['12.50', 2, 1250n],
    ['12.5', 2, 1250n],
    ['0.000001', 6, 1n],
    ['  7  ', 2, 700n],
    ['0', 2, 0n],
    ['5', 0, 5n],
  ])('reads %j at scale %i as %s', (input, scale, expected) => {
    expect(parseScaled(input, scale)).toBe(expected);
  });

  it('keeps exact digits for the longest whole part it takes', () => {
    expect(parseScaled('999999999999999999', 2)).toBe(99_999_999_999_999_999_900n);
  });

  it.each([
    ['', 'nothing at all'],
    ['   ', 'only spaces'],
    ['-5', 'a minus sign'],
    ['+5', 'a plus sign'],
    ['1,000', 'a thousands separator'],
    ['12,50', 'a decimal comma'],
    ['12.', 'a trailing point'],
    ['.5', 'no whole part'],
    ['1e3', 'an exponent'],
    ['abc', 'letters'],
    ['1000000000000000000', 'more than 18 whole digits'],
    ['1 000', 'an inner space'],
  ])('refuses %j (%s)', (input) => {
    expect(parseScaled(input, 2)).toBeNull();
  });

  it('refuses more decimals than the scale holds', () => {
    expect(parseScaled('1.234', 2)).toBeNull();
    expect(parseScaled('1.2', 0)).toBeNull();
    expect(parseScaled('1.0000001', 6)).toBeNull();
  });
});

describe('parseMinor', () => {
  it('reads pounds as pence and dinars as fils by the currency’s exponent', () => {
    expect(parseMinor('12.50', 'gbp')).toBe(1250n);
    expect(parseMinor('1.234', 'kwd')).toBe(1234n);
    expect(parseMinor('500', 'jpy')).toBe(500n);
  });

  it('refuses a fraction a currency has no minor unit for', () => {
    expect(parseMinor('500.5', 'jpy')).toBeNull();
    expect(parseMinor('12.505', 'gbp')).toBeNull();
  });
});
