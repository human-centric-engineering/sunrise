/**
 * Whole-number amounts as decimal strings, scaled for people to read and
 * type (§144 t-1223).
 *
 * The price book holds every amount as a decimal string of a whole number:
 * micros of a unit (`"12500000"` is 12.5 credits), minor units of money
 * (`"4000"` is £40.00), basis points (`2200` is 22%). The staff page shows
 * and takes them in the larger unit. Both directions here are string
 * arithmetic on digits, never a float, so an amount past 2^53 keeps every
 * digit.
 *
 * Pure, with no imports: safe in the browser and on the server.
 */

/** Decimal places from micros to the whole unit: one unit is 1,000,000 micros. */
export const MICROS_DECIMALS = 6;

/** Decimal places from basis points to a percentage: 2,500 basis points is 25%. */
export const BASIS_POINT_DECIMALS = 2;

const SCALED = /^\d+$/;
const TYPED = /^(\d+)(?:\.(\d+))?$/;

/**
 * A typed decimal (`"12.5"`) as a whole number of its smallest part, as a
 * decimal string (`"12500000"` at 6 places). `null` when it is not a number
 * of zero or more with at most `decimals` places. Spaces around it are
 * ignored; a thousands separator, a sign or an exponent is not a number here.
 */
export function toScaledInteger(typed: string, decimals: number): string | null {
  const match = TYPED.exec(typed.trim());
  if (!match) return null;
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) return null;
  return `${match[1]}${fraction.padEnd(decimals, '0')}`.replace(/^0+(?=\d)/, '');
}

/**
 * A whole number of the smallest part (`"12500000"`) as the decimal a person
 * reads (`"12.5"` at 6 places), with no trailing zeros. A string that is not
 * a whole number is returned as it is, so a stored oddity is shown, not lost.
 */
export function fromScaledInteger(scaled: string, decimals: number): string {
  if (!SCALED.test(scaled)) return scaled;
  const padded = scaled.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals).replace(/^0+(?=\d)/, '');
  const fraction = decimals > 0 ? padded.slice(padded.length - decimals).replace(/0+$/, '') : '';
  return fraction ? `${whole}.${fraction}` : whole;
}

/**
 * {@link fromScaledInteger} with at least `minDecimals` places, for money
 * (`"40"` → `"40.00"`).
 */
export function fromScaledIntegerFixed(
  scaled: string,
  decimals: number,
  minDecimals: number
): string {
  const plain = fromScaledInteger(scaled, decimals);
  if (minDecimals <= 0 || !TYPED.test(plain)) return plain;
  const [whole, fraction = ''] = plain.split('.');
  return `${whole}.${fraction.padEnd(minDecimals, '0')}`;
}

/** A decimal's whole part grouped by thousands for reading: `"10000.5"` → `"10,000.5"`. */
export function groupThousands(decimal: string): string {
  if (!TYPED.test(decimal)) return decimal;
  const [whole, fraction] = decimal.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

/** Basis points as a percentage a person reads: `2200` → `"22"`, `1250` → `"12.5"`. */
export function basisPointsToPercent(bps: number): string {
  return fromScaledInteger(String(bps), BASIS_POINT_DECIMALS);
}

/**
 * A typed percentage as basis points: `"22"` → `2200`. `null` when it is not
 * a number of zero or more with at most two places. The result is bounded by
 * the digits typed; the caller checks it against its own maximum.
 */
export function percentToBasisPoints(typed: string): number | null {
  const scaled = toScaledInteger(typed, BASIS_POINT_DECIMALS);
  // Past 15 digits a basis-point rate is nonsense, and Number() would round it.
  if (scaled === null || scaled.length > 15) return null;
  return Number(scaled);
}
