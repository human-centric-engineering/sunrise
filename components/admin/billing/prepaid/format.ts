/**
 * An amount of balance as words (§144 t-1219): "1,240 credits" in the app's
 * unit, or "£99.20" under a balance held in money. Exact, from micros.
 */

import {
  formatMoney,
  formatMoneyMicros,
  formatUnitCount,
  isExactlyOne,
} from '@/lib/billing/balance/amounts';
import type { BalanceMeasure } from '@/components/admin/billing/prepaid/types';

/** Micros of the balance, in its unit's name or its currency. */
export function balanceAmount(
  locale: string,
  micros: string,
  measure: BalanceMeasure,
  maxFraction = 2
): string {
  if (measure.unit) {
    const name = isExactlyOne(micros) ? measure.unit.singular : measure.unit.plural;
    return `${formatUnitCount(locale, micros, maxFraction)} ${name}`;
  }
  if (measure.currency) return formatMoneyMicros(locale, micros, measure.currency);
  return formatUnitCount(locale, micros, maxFraction);
}

/** A signed change, with a plus sign on an addition: "+500 credits", "−3.2 credits". */
export function signedBalanceAmount(
  locale: string,
  micros: string,
  measure: BalanceMeasure
): string {
  const negative = micros.startsWith('-');
  const magnitude = negative ? micros.slice(1) : micros;
  const text = balanceAmount(locale, magnitude, measure);
  if (negative) return `−${text}`;
  return magnitude.replace(/^0+/, '') === '' ? text : `+${text}`;
}

/** Money in minor units, or an empty string with no currency. */
export function moneyAmount(locale: string, minor: string, currency: string | null): string {
  return currency ? formatMoney(locale, minor, currency) : minor;
}
