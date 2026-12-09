/**
 * Amounts as a screen shows them (§144 t-1219): exact, from the decimal
 * strings the routes send, never through a float.
 *
 * A balance is held in micros (a millionth of the app's unit, or of the
 * currency's major unit); money in minor units of its currency. These turn
 * either into a decimal string (`"1240.5"`) and format it in the viewer's
 * locale with `Intl.NumberFormat`, which formats a decimal string exactly.
 * The locale is always passed in, from `useLocale()` or `getLocale()`, so a
 * screen never formats in the server's locale.
 *
 * Imports nothing that reaches the server: client components use it.
 */

import { minorUnitExponent } from '@/lib/billing/currency';

const MICROS_PER_MAJOR = 1_000_000n;

/** A whole number written as a decimal string, as the routes send amounts. */
const WHOLE = /^-?\d+$/;

/** `value` as a `bigint`, from a `bigint` or a whole-number decimal string. */
export function toBigInt(value: bigint | string): bigint {
  if (typeof value === 'bigint') return value;
  if (!WHOLE.test(value)) throw new Error(`Not a whole number: ${JSON.stringify(value)}`);
  return BigInt(value);
}

/** `whole / 10^scale` as an exact decimal string, trailing zeros dropped: `1240500000, 6` → `"1240.5"`. */
export function scaledDecimal(value: bigint | string, scale: number): string {
  const whole = toBigInt(value);
  const negative = whole < 0n;
  const digits = (negative ? -whole : whole).toString().padStart(scale + 1, '0');
  const integer = scale === 0 ? digits : digits.slice(0, -scale);
  const fraction = scale === 0 ? '' : digits.slice(-scale).replace(/0+$/, '');
  return `${negative ? '-' : ''}${integer}${fraction ? `.${fraction}` : ''}`;
}

/** Micros as a decimal string of the unit or major currency unit. */
export function microsDecimal(micros: bigint | string): string {
  return scaledDecimal(micros, 6);
}

/** Minor units of `currency` as a decimal string of its major unit. */
export function minorDecimal(minor: bigint | string, currency: string): string {
  return scaledDecimal(minor, minorUnitExponent(currency));
}

/** Divide, rounding half away from zero. */
function divideHalfAway(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const rounded = (n * 2n + d) / (d * 2n);
  return negative ? -rounded : rounded;
}

/**
 * What a balance of the app's unit is worth in `currency`, in its minor
 * units, at the price list's display value (`unitValue`: micros of money per
 * unit). Rounded half away from zero once. The display value changes nothing
 * that is charged; it is what the org is told its balance is worth.
 */
export function unitWorthMinor(
  balanceMicros: bigint,
  unitValueMicros: bigint,
  currency: string
): bigint {
  const scale = 10n ** BigInt(minorUnitExponent(currency));
  return divideHalfAway(
    balanceMicros * unitValueMicros * scale,
    MICROS_PER_MAJOR * MICROS_PER_MAJOR
  );
}

/** Money in minor units of `currency`, formatted in `locale`: `"£99.20"`. */
export function formatMoney(locale: string, minor: bigint | string, currency: string): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.toUpperCase(),
  }).format(minorDecimal(minor, currency) as Intl.StringNumericLiteral);
}

/** Micros of money formatted in `locale`, to the currency's own minor digits. */
export function formatMoneyMicros(
  locale: string,
  micros: bigint | string,
  currency: string
): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.toUpperCase(),
  }).format(microsDecimal(micros) as Intl.StringNumericLiteral);
}

/** A count of the app's unit from micros, formatted in `locale` with at most `maxFraction` decimals. */
export function formatUnitCount(locale: string, micros: bigint | string, maxFraction = 2): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: maxFraction }).format(
    microsDecimal(micros) as Intl.StringNumericLiteral
  );
}

/** Whether a count of micros reads as exactly one of the unit, for its singular name. */
export function isExactlyOne(micros: bigint | string): boolean {
  return toBigInt(micros) === MICROS_PER_MAJOR;
}

/**
 * A decimal a person typed (`"200"`, `"12.50"`) as a whole number of
 * `10^-scale` (micros at 6, pence at 2), exactly. `null` for anything else:
 * a sign, a separator, more decimals than `scale`, or nothing at all.
 */
export function parseScaled(input: string, scale: number): bigint | null {
  const trimmed = input.trim();
  const match = /^(\d{1,18})(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const fraction = match[2] ?? '';
  if (fraction.length > scale) return null;
  return BigInt(match[1] + fraction.padEnd(scale, '0'));
}

/** A typed amount of minor units of `currency`, or `null` (see {@link parseScaled}). */
export function parseMinor(input: string, currency: string): bigint | null {
  return parseScaled(input, minorUnitExponent(currency));
}
