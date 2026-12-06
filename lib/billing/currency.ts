/**
 * Currency codes for billing (§144 t-1215).
 *
 * Billing had no notion of currency until prepaid balances
 * (`.context/billing/prepaid-balances.md#currency`). A currency is its ISO
 * 4217 code in lower case (`gbp`, `usd`, `jpy`): the form the price book is
 * keyed by, and the form Stripe uses. Money is a whole number of the
 * currency's minor units, and how many minor units a major unit has is
 * {@link minorUnitExponent}.
 *
 * The list of codes and their exponents is the runtime's own (`Intl`), so it
 * follows the ISO list the JavaScript engine ships rather than one copied
 * here.
 */

/** Three lower-case letters: the shape before the code is checked against the list. */
export const CURRENCY_CODE_PATTERN = /^[a-z]{3}$/;

let known: ReadonlySet<string> | null = null;

function knownCurrencies(): ReadonlySet<string> {
  known ??= new Set(Intl.supportedValuesOf('currency').map((code) => code.toLowerCase()));
  return known;
}

/** Whether `code` is a lower-case ISO 4217 code the runtime knows. */
export function isCurrencyCode(code: unknown): code is string {
  return (
    typeof code === 'string' && CURRENCY_CODE_PATTERN.test(code) && knownCurrencies().has(code)
  );
}

/**
 * How many decimal places a currency's minor unit has: 2 for `gbp` (pence),
 * 0 for `jpy`, 3 for `kwd`. Throws for a code that is not a currency.
 */
export function minorUnitExponent(code: string): number {
  if (!isCurrencyCode(code)) {
    throw new Error(`${JSON.stringify(code)} is not a lower-case ISO 4217 currency code`);
  }
  const digits = new Intl.NumberFormat('en', {
    style: 'currency',
    currency: code.toUpperCase(),
  }).resolvedOptions().maximumFractionDigits;
  // A currency format always resolves its fraction digits; 2 is ISO's commonest.
  return digits ?? 2;
}
