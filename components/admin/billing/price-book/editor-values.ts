/**
 * The draft editor's form values, and the price book content they stand for
 * (§144 t-1223).
 *
 * The form shows every amount in the unit a person reads (12.5 credits, 22%,
 * 40.00 GBP) and keeps it as the text typed. {@link contentToValues} and
 * {@link valuesToContent} convert between that and the stored content with
 * string arithmetic (`lib/billing/decimal-amount.ts`), so no amount passes
 * through a float. {@link editorSchema} checks only that each field is a
 * number the content can hold: a draft saves with what publishing would
 * refuse (a missing rate, a pack with no lookup key), and the server names
 * those.
 *
 * What the form does not show is kept where publishing accepts it:
 * {@link valuesToContent} starts from the content it was given, and clears a
 * hidden section only where `checkPriceBookForPublish()` would refuse it.
 */

import { z } from 'zod';

import {
  fromScaledInteger,
  MICROS_DECIMALS,
  percentToBasisPoints,
  basisPointsToPercent,
  toScaledInteger,
} from '@/lib/billing/decimal-amount';
import {
  MAX_BASIS_POINTS,
  UNIT_BALANCE_KEY,
  type PriceBookContentWire,
} from '@/lib/validations/price-book';
import { ENTITLEMENT_KEY_PATTERN } from '@/lib/validations/tenancy';
import {
  balanceKeysOf,
  priceDecimals,
  type StaffChargingView,
} from '@/components/admin/billing/price-book/price-book-view';

/** One price of a pack, in one currency, as typed. */
export interface PackPriceValues {
  currency: string;
  /** The balance it adds, in the balance's unit. */
  amount: string;
  /** Its price, in the currency's major unit. */
  price: string;
  taxInclusive: boolean;
  taxAt: 'purchase' | 'spend';
}

export interface PackValues {
  key: string;
  label: string;
  priceLookupKey: string;
  /** Days, or empty for never. */
  expiresAfterDays: string;
  prices: PackPriceValues[];
}

export interface TokenRateValues {
  model: string;
  /** What the rate is in: `unit`, or a currency. */
  balanceKey: string;
  input: string;
  output: string;
  /** Empty: the input rate. */
  cacheRead: string;
  cacheWrite: string;
}

export interface EditorValues {
  /** Per balance key or currency: what one US dollar of AI cost is, in it. */
  conversion: Record<string, string>;
  /** Per currency: one unit shown to orgs as, in that currency. */
  unitValue: Record<string, string>;
  tiers: { key: string; label: string; markup: string }[];
  defaultTier: string;
  /** Percent; empty for none. */
  ownKeyFee: string;
  tokenRates: TokenRateValues[];
  fallback: 'refuse' | 'charge';
  fallbackMarkup: string;
  packs: PackValues[];
  /** Per plan key, per balance key; empty for none. */
  planAllowances: Record<string, Record<string, string>>;
}

const micros = (value: string) => fromScaledInteger(value, MICROS_DECIMALS);
const fromBps = (bps: number | null) => (bps === null ? '' : basisPointsToPercent(bps));

/** The keys the conversion section shows: the balance keys, then (unit only) nothing else. */
export function conversionKeysOf(charging: StaffChargingView): string[] {
  return balanceKeysOf(charging);
}

/** The currencies a pack is priced in: the app's, then any the content holds besides. */
function packCurrencies(
  pack: PriceBookContentWire['packs'][number] | null,
  charging: StaffChargingView
) {
  return [...new Set([...charging.currencies, ...Object.keys(pack?.prices ?? {})])];
}

/** A blank pack, priced in each of the app's currencies. */
export function emptyPack(charging: StaffChargingView): PackValues {
  return {
    key: '',
    label: '',
    priceLookupKey: '',
    expiresAfterDays: '',
    prices: charging.currencies.map((currency) => ({
      currency,
      amount: '',
      price: '',
      taxInclusive: false,
      taxAt: 'purchase',
    })),
  };
}

/** The plans the allowance section lists: every plan the app sells, then any key the content holds besides. */
export function allowancePlanKeys(
  content: PriceBookContentWire,
  charging: StaffChargingView
): string[] {
  return [
    ...new Set([...charging.plans.map((plan) => plan.key), ...Object.keys(content.planAllowances)]),
  ];
}

/** The form's values for stored content. */
export function contentToValues(
  content: PriceBookContentWire,
  charging: StaffChargingView
): EditorValues {
  const balanceKeys = balanceKeysOf(charging);
  return {
    conversion: Object.fromEntries(
      conversionKeysOf(charging).map((key) => [
        key,
        content.microsPerUsd[key] === undefined ? '' : micros(content.microsPerUsd[key]),
      ])
    ),
    unitValue: Object.fromEntries(
      charging.currencies.map((currency) => [
        currency,
        content.unitValue[currency] === undefined ? '' : micros(content.unitValue[currency]),
      ])
    ),
    tiers: content.tiers.map((tier) => ({
      key: tier.key,
      label: tier.label,
      markup: basisPointsToPercent(tier.markupBps),
    })),
    defaultTier: content.defaultTier ?? '',
    ownKeyFee: fromBps(content.ownKeyFeeBps),
    // Hidden when the app does not price by token rates: no rows then, so no
    // blank row the person cannot see can block a save. The content's own
    // rates pass through untouched (valuesToContent).
    tokenRates: !sectionsFor(charging).tokenRates
      ? []
      : Object.entries(content.tokenRates).flatMap(([model, byKey]) => {
          const keys = [...new Set([...balanceKeys, ...Object.keys(byKey)])].filter(
            (key) => byKey[key] !== undefined || balanceKeys.includes(key)
          );
          return keys.map((balanceKey) => {
            const rate = byKey[balanceKey];
            return {
              model,
              balanceKey,
              input: rate ? micros(rate.input) : '',
              output: rate ? micros(rate.output) : '',
              cacheRead: rate?.cacheRead !== undefined ? micros(rate.cacheRead) : '',
              cacheWrite: rate?.cacheWrite !== undefined ? micros(rate.cacheWrite) : '',
            };
          });
        }),
    fallback: content.fallbackMarkupBps === null ? 'refuse' : 'charge',
    fallbackMarkup: fromBps(content.fallbackMarkupBps),
    packs: content.packs.map((pack) => ({
      key: pack.key,
      label: pack.label,
      priceLookupKey: pack.priceLookupKey,
      expiresAfterDays: pack.expiresAfterDays === null ? '' : String(pack.expiresAfterDays),
      prices: packCurrencies(pack, charging).map((currency) => {
        const price = pack.prices[currency];
        return {
          currency,
          amount: price ? micros(price.micros) : '',
          price: price ? fromScaledInteger(price.priceMinor, priceDecimals(currency)) : '',
          taxInclusive: price?.taxInclusive ?? false,
          taxAt: price?.taxAt ?? 'purchase',
        };
      }),
    })),
    planAllowances: Object.fromEntries(
      allowancePlanKeys(content, charging).map((plan) => [
        plan,
        Object.fromEntries(
          balanceKeys.map((key) => {
            const value = content.planAllowances[plan]?.[key];
            return [key, value === undefined ? '' : micros(value)];
          })
        ),
      ])
    ),
  };
}

/** What a typed field holds, scaled, or `undefined` when it is blank. Assumes {@link editorSchema} passed. */
function scaled(typed: string, decimals: number): string | undefined {
  if (typed.trim() === '') return undefined;
  return toScaledInteger(typed, decimals) ?? undefined;
}

function setOrDelete(record: Record<string, string>, key: string, value: string | undefined) {
  if (value === undefined) delete record[key];
  else record[key] = value;
}

/** Which of the price list's sections the app's way of charging uses. */
export interface ShownSections {
  unitValue: boolean;
  ownKeyFee: boolean;
  tokenRates: boolean;
  packs: boolean;
  planAllowances: boolean;
}

/** Which sections the app's way of charging uses: the others are not shown, and pass through. */
export function sectionsFor(charging: StaffChargingView): ShownSections {
  return {
    unitValue: charging.way === 'prepaid_unit',
    ownKeyFee: charging.ownKeyFee,
    tokenRates: charging.rule === 'per_native_token',
    packs: charging.way !== 'postpaid',
    planAllowances: charging.way !== 'postpaid',
  };
}

/**
 * The content the form's values stand for, starting from `original` so what
 * the form does not show is kept. Values must have passed {@link editorSchema}.
 */
export function valuesToContent(
  values: EditorValues,
  original: PriceBookContentWire,
  charging: StaffChargingView
): PriceBookContentWire {
  const shown = sectionsFor(charging);
  // What publishing accepts (`checkPriceBookForPublish()`): a section the app
  // does not read, which the form hides, is cleared where publishing would
  // refuse it, so a draft copied before the app changed how it charges can
  // still be published from the page. Anything publishing accepts is kept.
  const conversionAllowed = new Set([
    ...(charging.way === 'prepaid_unit' ? [UNIT_BALANCE_KEY] : []),
    ...charging.currencies,
  ]);
  const microsPerUsd = Object.fromEntries(
    Object.entries(original.microsPerUsd).filter(([key]) => conversionAllowed.has(key))
  );
  for (const key of conversionKeysOf(charging)) {
    setOrDelete(microsPerUsd, key, scaled(values.conversion[key] ?? '', MICROS_DECIMALS));
  }
  // Only the app's currencies: a stale one has no field, and publishing refuses it.
  const unitValue: Record<string, string> = shown.unitValue
    ? Object.fromEntries(
        Object.entries(original.unitValue).filter(([currency]) =>
          charging.currencies.includes(currency)
        )
      )
    : {};
  if (shown.unitValue) {
    for (const currency of charging.currencies) {
      setOrDelete(unitValue, currency, scaled(values.unitValue[currency] ?? '', MICROS_DECIMALS));
    }
  }
  const bps = (typed: string) => (typed.trim() === '' ? null : percentToBasisPoints(typed));

  const tokenRates: PriceBookContentWire['tokenRates'] = {};
  for (const row of values.tokenRates) {
    const input = scaled(row.input, MICROS_DECIMALS);
    const output = scaled(row.output, MICROS_DECIMALS);
    const model = row.model.trim();
    // A row with no rate typed is not a rate; the schema refuses half of one.
    if (model === '' || input === undefined || output === undefined) continue;
    const cacheRead = scaled(row.cacheRead, MICROS_DECIMALS);
    const cacheWrite = scaled(row.cacheWrite, MICROS_DECIMALS);
    tokenRates[model] = {
      ...tokenRates[model],
      [row.balanceKey]: {
        input,
        output,
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      },
    };
  }

  const planAllowances: PriceBookContentWire['planAllowances'] = {};
  for (const [plan, byKey] of Object.entries(values.planAllowances)) {
    const kept: Record<string, string> = {};
    for (const [key, typed] of Object.entries(byKey)) {
      setOrDelete(kept, key, scaled(typed, MICROS_DECIMALS));
    }
    if (Object.keys(kept).length > 0) planAllowances[plan] = kept;
  }

  return {
    microsPerUsd,
    unitValue,
    tiers: values.tiers.map((tier) => ({
      key: tier.key.trim(),
      label: tier.label.trim(),
      markupBps: percentToBasisPoints(tier.markup) ?? 0,
    })),
    // A default naming no tier (one removed or renamed) is no default: the
    // content's shape refuses a dangling one, which would stop the save, while
    // publishing names a missing default for staff to choose.
    defaultTier: values.tiers.some((tier) => tier.key.trim() === values.defaultTier.trim())
      ? values.defaultTier.trim()
      : null,
    ownKeyFeeBps: shown.ownKeyFee ? bps(values.ownKeyFee) : null,
    // An app's own rule may read token rates, so only cost plus markup,
    // which publishing refuses them under, clears them.
    tokenRates: shown.tokenRates
      ? tokenRates
      : charging.rule === 'cost_plus_markup'
        ? {}
        : original.tokenRates,
    fallbackMarkupBps: shown.tokenRates
      ? values.fallback === 'refuse'
        ? null
        : bps(values.fallbackMarkup)
      : charging.rule === 'cost_plus_markup'
        ? null
        : original.fallbackMarkupBps,
    packs: shown.packs
      ? values.packs.map((pack) => ({
          key: pack.key.trim(),
          label: pack.label.trim(),
          priceLookupKey: pack.priceLookupKey.trim(),
          expiresAfterDays:
            pack.expiresAfterDays.trim() === '' ? null : Number(pack.expiresAfterDays),
          prices: Object.fromEntries(
            pack.prices.flatMap((price) => {
              const amount = scaled(price.amount, MICROS_DECIMALS);
              const minor = scaled(price.price, priceDecimals(price.currency));
              if (amount === undefined || minor === undefined) return [];
              return [
                [
                  price.currency,
                  {
                    micros: amount,
                    priceMinor: minor,
                    taxInclusive: price.taxInclusive,
                    taxAt: price.taxAt,
                  },
                ],
              ];
            })
          ),
        }))
      : [],
    planAllowances: shown.planAllowances ? planAllowances : {},
  };
}

/** Error keys the schema reports, under `englishOnly.staff.priceBook.errors`. */
export type EditorErrorKey =
  | 'number'
  | 'aboveZero'
  | 'percent'
  | 'key'
  | 'label'
  | 'model'
  | 'lookupKey'
  | 'days'
  | 'priceDecimals'
  | 'bothOrNeither'
  | 'needsMarkup'
  | 'duplicateModel';

const DECIMAL = /^\d+(\.\d+)?$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const LOOKUP = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * The form's own checks: each field a number, key or name the content can
 * hold. Messages are error keys; the editor words them from the catalogue.
 */
export function editorSchema(message: (key: EditorErrorKey) => string): EditorSchema {
  return buildEditorSchema(message);
}

/** The schema {@link editorSchema} builds. */
export type EditorSchema = ReturnType<typeof buildEditorSchema>;

function buildEditorSchema(message: (key: EditorErrorKey) => string) {
  const amount = (required: boolean, positive = false) =>
    z.string().superRefine((value, ctx) => {
      const typed = value.trim();
      if (typed === '') {
        if (required) ctx.addIssue({ code: 'custom', message: message('number') });
        return;
      }
      const result = DECIMAL.test(typed) ? toScaledInteger(typed, MICROS_DECIMALS) : null;
      if (result === null || result.length > 18) {
        ctx.addIssue({ code: 'custom', message: message('number') });
      } else if (positive && /^0+$/.test(result)) {
        ctx.addIssue({ code: 'custom', message: message('aboveZero') });
      }
    });
  const percent = (required: boolean) =>
    z.string().superRefine((value, ctx) => {
      if (value.trim() === '') {
        if (required) ctx.addIssue({ code: 'custom', message: message('percent') });
        return;
      }
      const bps = percentToBasisPoints(value);
      if (bps === null || bps > MAX_BASIS_POINTS) {
        ctx.addIssue({ code: 'custom', message: message('percent') });
      }
    });
  const key = z.string().trim().regex(ENTITLEMENT_KEY_PATTERN, message('key'));
  const label = z.string().trim().min(1, message('label')).max(100, message('label'));

  return z
    .object({
      conversion: z.record(z.string(), amount(false, true)),
      unitValue: z.record(z.string(), amount(false, true)),
      tiers: z.array(z.object({ key, label, markup: percent(true) })),
      defaultTier: z.string(),
      ownKeyFee: percent(false),
      tokenRates: z
        .array(
          z
            .object({
              model: z.string().trim().regex(MODEL, message('model')),
              balanceKey: z.string(),
              input: amount(false),
              output: amount(false),
              cacheRead: amount(false),
              cacheWrite: amount(false),
            })
            // A model need not be rated in every currency: a row left blank is
            // no rate, and is dropped. Half a rate is refused.
            .superRefine((row, ctx) => {
              const typed = [row.input, row.output, row.cacheRead, row.cacheWrite].map(
                (value) => value.trim() !== ''
              );
              if (!typed.some(Boolean)) return;
              for (const part of ['input', 'output'] as const) {
                if (row[part].trim() === '') {
                  ctx.addIssue({ code: 'custom', path: [part], message: message('number') });
                }
              }
            })
        )
        .superRefine((rows, ctx) => {
          // Two rows for one model in one currency would save as one, silently
          // losing a rate: the later row is refused, naming its model.
          const seen = new Set<string>();
          rows.forEach((row, index) => {
            const pair = `${row.model.trim()}\u0000${row.balanceKey}`;
            if (row.model.trim() !== '' && seen.has(pair)) {
              ctx.addIssue({
                code: 'custom',
                path: [index, 'model'],
                message: message('duplicateModel'),
              });
            }
            seen.add(pair);
          });
        }),
      fallback: z.enum(['refuse', 'charge']),
      fallbackMarkup: z.string(),
      packs: z.array(
        z.object({
          key,
          label,
          priceLookupKey: z.string().trim().regex(LOOKUP, message('lookupKey')),
          expiresAfterDays: z
            .string()
            .trim()
            .refine((value) => {
              if (value === '') return true;
              if (!/^\d{1,4}$/.test(value)) return false;
              const days = Number(value);
              return days >= 1 && days <= 3650;
            }, message('days')),
          prices: z.array(
            z
              .object({
                currency: z.string(),
                amount: amount(false, true),
                price: z.string(),
                taxInclusive: z.boolean(),
                taxAt: z.enum(['purchase', 'spend']),
              })
              .superRefine((price, ctx) => {
                const typed = price.price.trim();
                if (typed !== '') {
                  const minor = toScaledInteger(typed, priceDecimals(price.currency));
                  if (minor === null || minor.length > 18) {
                    ctx.addIssue({
                      code: 'custom',
                      path: ['price'],
                      message: message('priceDecimals'),
                    });
                  } else if (/^0+$/.test(minor)) {
                    ctx.addIssue({
                      code: 'custom',
                      path: ['price'],
                      message: message('aboveZero'),
                    });
                  }
                }
                if ((typed === '') !== (price.amount.trim() === '')) {
                  ctx.addIssue({
                    code: 'custom',
                    path: [typed === '' ? 'price' : 'amount'],
                    message: message('bothOrNeither'),
                  });
                }
              })
          ),
        })
      ),
      planAllowances: z.record(z.string(), z.record(z.string(), amount(false, true))),
    })
    .superRefine((values, ctx) => {
      if (values.fallback === 'charge') {
        const bps =
          values.fallbackMarkup.trim() === '' ? null : percentToBasisPoints(values.fallbackMarkup);
        if (bps === null || bps > MAX_BASIS_POINTS) {
          ctx.addIssue({
            code: 'custom',
            path: ['fallbackMarkup'],
            message: message('needsMarkup'),
          });
        }
      }
    });
}
