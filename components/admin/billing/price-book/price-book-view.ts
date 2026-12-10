/**
 * What the staff price list page reads from the price book routes, and how
 * it words amounts and changes (§144 t-1223).
 *
 * No `'use client'`: the server pages and the client editor share it. It
 * holds no state and reads nothing; words come from the caller's translator
 * (`englishOnly.staff.priceBook`).
 */

import { z } from 'zod';

import { APIClientError } from '@/lib/api/client';

import type { StaffChargingView } from '@/lib/billing/price-book-routes';
import { minorUnitExponent } from '@/lib/billing/currency';
import {
  basisPointsToPercent,
  fromScaledInteger,
  fromScaledIntegerFixed,
  groupThousands,
  MICROS_DECIMALS,
} from '@/lib/billing/decimal-amount';
import type { PriceBookChange } from '@/lib/billing/price-book-diff';
import {
  priceBookContentSchema,
  serializePriceBookContent,
  UNIT_BALANCE_KEY,
  type PriceBookContentWire,
} from '@/lib/validations/price-book';

export type { StaffChargingView };

/** The staff price list page. */
export const PRICE_BOOK_PAGE_PATH = '/admin/billing/price-book';

/** Where a version opens. */
export function priceBookVersionHref(id: string): string {
  return `${PRICE_BOOK_PAGE_PATH}/${id}`;
}

/** One version as `GET /api/v1/admin/billing/price-book` lists it (dates as ISO strings). */
export interface StaffVersionRow {
  id: string;
  number: number | null;
  status: 'DRAFT' | 'PUBLISHED';
  effectiveFrom: string | null;
  note: string | null;
  publishedAt: string | null;
  publishedById: string | null;
  createdAt: string;
  updatedAt: string;
  pinnedOrgs: number;
  publishedByName: string | null;
  startedByName: string | null;
}

/** `GET /api/v1/admin/billing/price-book`. */
export interface PriceBookListView {
  versions: StaffVersionRow[];
  mayChange: boolean;
  charging: StaffChargingView;
}

/** One problem the server named, by its path in the content. */
export interface PriceBookProblem {
  path: string;
  message: string;
}

/** `GET /api/v1/admin/billing/price-book/[id]`. */
export interface PriceBookVersionView extends Omit<
  StaffVersionRow,
  'pinnedOrgs' | 'publishedByName' | 'startedByName'
> {
  content: unknown;
  publishProblems: PriceBookProblem[] | null;
  modelsWithoutRate: string[] | null;
}

/**
 * A version's content as the page works on it, checked against the real
 * schema and written back in its canonical stored form; `null` when it does
 * not parse (a version an older schema accepted).
 */
export function readWireContent(content: unknown): PriceBookContentWire | null {
  const parsed = priceBookContentSchema.safeParse(content);
  return parsed.success ? serializePriceBookContent(parsed.data) : null;
}

const validationDetailsSchema = z.object({
  errors: z.array(z.object({ path: z.string(), message: z.string() })),
});

/** The field problems in a `VALIDATION_ERROR`'s details, or none. */
export function problemsIn(details: unknown): PriceBookProblem[] {
  const parsed = validationDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data.errors : [];
}

/** The page's translator for `englishOnly.staff.priceBook`, taking a key built at run time. */
export type PriceBookT = (key: string, values?: Record<string, string | number>) => string;

/** What a balance is held in, in the order the page shows them: `unit`, or each currency. */
export function balanceKeysOf(charging: StaffChargingView): string[] {
  return charging.way === 'prepaid_unit' ? [UNIT_BALANCE_KEY] : [...charging.currencies];
}

/** A balance key or currency as people read it: the unit's plural, or the code in capitals. */
export function keyName(key: string, charging: StaffChargingView): string {
  if (key === UNIT_BALANCE_KEY) return charging.unit?.plural ?? key;
  return key.toUpperCase();
}

function exponentOf(currency: string): number {
  try {
    return minorUnitExponent(currency);
  } catch {
    // A stored key that is not a currency: shown plainly, never thrown.
    return 2;
  }
}

/** An amount in micros of a balance key: `"12.5 credits"`, `"40.00 GBP"`. */
export function formatBalance(micros: string, key: string, charging: StaffChargingView): string {
  const amount =
    key === UNIT_BALANCE_KEY
      ? fromScaledInteger(micros, MICROS_DECIMALS)
      : fromScaledIntegerFixed(micros, MICROS_DECIMALS, exponentOf(key));
  return `${groupThousands(amount)} ${keyName(key, charging)}`;
}

/** A price in a currency's minor units: `"40.00 GBP"`. */
export function formatPrice(minor: string, currency: string): string {
  const exponent = exponentOf(currency);
  return `${groupThousands(fromScaledIntegerFixed(minor, exponent, exponent))} ${currency.toUpperCase()}`;
}

/** Basis points as a percentage: `"22%"`. */
export function formatPercent(bps: number | string): string {
  const value = typeof bps === 'number' ? bps : Number(bps);
  return Number.isInteger(value) ? `${basisPointsToPercent(value)}%` : String(bps);
}

/** The currency's minor-unit exponent, for typing a price: 2 for `gbp`. */
export function priceDecimals(currency: string): number {
  return exponentOf(currency);
}

/** Names the page needs to word a change: the items' labels in the newer content. */
export interface ChangeContext {
  charging: StaffChargingView;
  t: PriceBookT;
  /** Tier and pack labels by key, from either version. */
  tierLabels: Record<string, string>;
  packLabels: Record<string, string>;
}

/** The labels a {@link ChangeContext} needs, from both versions (the newer wins). */
export function changeLabels(
  before: PriceBookContentWire | null,
  after: PriceBookContentWire
): Pick<ChangeContext, 'tierLabels' | 'packLabels'> {
  const labels = (list: readonly { key: string; label: string }[]) =>
    Object.fromEntries(list.map((entry) => [entry.key, entry.label]));
  return {
    tierLabels: { ...labels(before?.tiers ?? []), ...labels(after.tiers) },
    packLabels: { ...labels(before?.packs ?? []), ...labels(after.packs) },
  };
}

/** A change's value as people read it, by what the field holds. */
export function formatChangeValue(
  change: PriceBookChange,
  value: string | null,
  ctx: ChangeContext
): string {
  const { charging, t } = ctx;
  if (value === null) {
    if (change.section === 'fallback') return t('values.refuse');
    // A cache rate left out is charged at the in rate, not at nothing (t-1226).
    if (change.section === 'tokenRates' && /\.cache(Read|Write)$/.test(change.field ?? '')) {
      return t('values.inRate');
    }
    if (change.field === 'expiresAfterDays') return t('editor.never');
    return t('values.none');
  }
  const field = change.field ?? '';
  switch (change.section) {
    case 'conversion':
      return t('values.perUsd', {
        amount: groupThousands(fromScaledInteger(value, MICROS_DECIMALS)),
        key: keyName(change.item ?? '', charging),
      });
    case 'unitValue':
      return `${groupThousands(fromScaledInteger(value, MICROS_DECIMALS))} ${(change.item ?? '').toUpperCase()}`;
    case 'ownKeyFee':
    case 'fallback':
      return formatPercent(value);
    case 'tiers':
      return field === 'markupBps' ? formatPercent(value) : value;
    case 'tokenRates': {
      const [key] = field.split('.');
      return change.field === null || field === key ? value : formatBalance(value, key, charging);
    }
    case 'planAllowances':
      return change.field === null ? value : formatBalance(value, field, charging);
    case 'packs': {
      if (field === 'expiresAfterDays') return t('values.days', { days: value });
      const [, currency, part] = field.split('.');
      if (part === 'micros') {
        return formatBalance(
          value,
          charging.way === 'prepaid_unit' ? UNIT_BALANCE_KEY : currency,
          charging
        );
      }
      if (part === 'priceMinor') return formatPrice(value, currency);
      if (part === 'taxInclusive') return value === 'true' ? t('values.yes') : t('values.no');
      if (part === 'taxAt')
        return value === 'spend' ? t('values.taxAtSpend') : t('values.taxAtPurchase');
      return value;
    }
    default:
      return value;
  }
}

/** Where a change is, as people read it: "Partner tier, markup". */
export function describeChangePlace(change: PriceBookChange, ctx: ChangeContext): string {
  const { charging, t } = ctx;
  const item = change.item ?? '';
  const field = change.field ?? '';
  switch (change.section) {
    case 'conversion':
      return t('places.conversion', { key: keyName(item, charging) });
    case 'unitValue':
      return t('places.unitValue', {
        currency: item.toUpperCase(),
        unit: charging.unit?.singular ?? '',
      });
    case 'tiers': {
      const name = ctx.tierLabels[item] ?? item;
      if (change.field === null) return t('places.tier', { name });
      return t(field === 'markupBps' ? 'places.tierMarkup' : 'places.tierName', { name });
    }
    case 'defaultTier':
      return t('places.defaultTier');
    case 'ownKeyFee':
      return t('places.ownKeyFee');
    case 'fallback':
      return t('places.fallback');
    case 'tokenRates': {
      if (change.field === null) return t('places.model', { model: item });
      const [key, part] = field.split('.');
      if (part === undefined)
        return t('places.modelKey', { model: item, key: keyName(key, charging) });
      return t('places.modelRate', { model: item, rate: t(`rates.${part}`) });
    }
    case 'packs': {
      const name = ctx.packLabels[item] ?? item;
      if (change.field === null) return t('places.pack', { name });
      const [head, currency, part] = field.split('.');
      if (head !== 'prices') return t('places.packField', { name, field: t(`packFields.${head}`) });
      if (part === undefined)
        return t('places.packPrice', { name, currency: currency.toUpperCase() });
      return t('places.packPriceField', {
        name,
        currency: currency.toUpperCase(),
        field: t(`packFields.${part}`),
      });
    }
    case 'planAllowances': {
      const plan = charging.plans.find((p) => p.key === item)?.label ?? item;
      return change.field === null
        ? t('places.plan', { plan })
        : t('places.planKey', { plan, key: keyName(field, charging) });
    }
  }
}

/**
 * Whether a change adds or removes a whole item (a tier, pack, model or plan,
 * or a currency's whole entry in one), which has no value to show, rather
 * than moving a value: a value set where there was none reads "none" before.
 */
export function isWholeItem(change: PriceBookChange): boolean {
  return (
    change.kind !== 'changed' &&
    ((change.field === null &&
      change.item !== null &&
      change.section !== 'conversion' &&
      change.section !== 'unitValue') ||
      change.before === '' ||
      change.after === '')
  );
}

/** A change in a line: "Partner tier, markup: 20% becomes 22%". */
export function describeChange(change: PriceBookChange, ctx: ChangeContext): string {
  const place = describeChangePlace(change, ctx);
  const whole = isWholeItem(change);
  if (whole) {
    return ctx.t(change.kind === 'added' ? 'changes.added' : 'changes.removed', { place });
  }
  return ctx.t('changes.changed', {
    place,
    before: formatChangeValue(change, change.before, ctx),
    after: formatChangeValue(change, change.after, ctx),
  });
}

const RATE_PARTS = new Set(['input', 'output', 'cacheRead', 'cacheWrite']);

/**
 * A token rate's path after `tokenRates.` as its model, balance key and rate
 * part. A model id may hold dots (`gpt-4.1`), so the model is the longest one
 * the content rates that the path starts with; failing that, a trailing rate
 * part and the key before it are taken from the end.
 */
function splitRatePath(
  rest: readonly string[],
  content: PriceBookContentWire | null
): { model: string; key?: string; part?: string } {
  const joined = rest.join('.');
  const model = Object.keys(content?.tokenRates ?? {})
    .filter((m) => joined === m || joined.startsWith(`${m}.`))
    .sort((a, b) => b.length - a.length)[0];
  if (model !== undefined) {
    const [key, part] = joined === model ? [] : joined.slice(model.length + 1).split('.');
    return { model, key, part: part && RATE_PARTS.has(part) ? part : undefined };
  }
  const last = rest[rest.length - 1];
  if (rest.length >= 3 && RATE_PARTS.has(last)) {
    return { model: rest.slice(0, -2).join('.'), key: rest[rest.length - 2], part: last };
  }
  return { model: joined };
}

/**
 * A server path in the content (`packs.2.priceLookupKey`, with or without a
 * leading `content.`) as people read it, naming the section and field, so a
 * refusal says where. `content` gives the pack and tier at a position.
 */
export function describeProblemPath(
  path: string,
  content: PriceBookContentWire | null,
  charging: StaffChargingView,
  t: PriceBookT
): string {
  const parts = path.replace(/^content\./, '').split('.');
  const [head, second, third, fourth] = parts;
  switch (head) {
    case 'effectiveFrom':
      return t('publish.takesEffect');
    case 'note':
      return t('publish.note');
    case 'microsPerUsd':
      return second
        ? t('places.conversion', { key: keyName(second, charging) })
        : t('sections.conversion');
    case 'unitValue':
      return second
        ? t('places.unitValue', {
            currency: second.toUpperCase(),
            unit: charging.unit?.singular ?? '',
          })
        : t('sections.unitValue');
    case 'tiers': {
      const tier = second === undefined ? undefined : content?.tiers[Number(second)];
      if (!tier) return t('sections.tiers');
      const name = tier.label || tier.key;
      if (third === 'markupBps') return t('places.tierMarkup', { name });
      if (third === 'label') return t('places.tierName', { name });
      if (third === 'key') return t('places.tierKey', { name });
      return t('places.tier', { name });
    }
    case 'defaultTier':
      return t('places.defaultTier');
    case 'ownKeyFeeBps':
      return t('places.ownKeyFee');
    case 'fallbackMarkupBps':
      return t('places.fallback');
    case 'tokenRates': {
      if (!second) return t('sections.tokenRates');
      const { model, key, part } = splitRatePath(parts.slice(1), content);
      if (part) return t('places.modelRate', { model, rate: t(`rates.${part}`) });
      if (key) return t('places.modelKey', { model, key: keyName(key, charging) });
      return t('places.model', { model });
    }
    case 'packs': {
      const pack = second === undefined ? undefined : content?.packs[Number(second)];
      if (!pack) return t('sections.packs');
      const name = pack.label || pack.key;
      if (third === 'prices' && fourth) {
        const part = parts[4];
        return part
          ? t('places.packPriceField', {
              name,
              currency: fourth.toUpperCase(),
              field: t(`packFields.${part}`),
            })
          : t('places.packPrice', { name, currency: fourth.toUpperCase() });
      }
      if (
        third &&
        ['key', 'label', 'priceLookupKey', 'expiresAfterDays', 'prices'].includes(third)
      ) {
        return t('places.packField', { name, field: t(`packFields.${third}`) });
      }
      return t('places.pack', { name });
    }
    case 'planAllowances': {
      if (!second) return t('sections.planAllowances');
      const plan = charging.plans.find((p) => p.key === second)?.label ?? second;
      return third
        ? t('places.planKey', { plan, key: keyName(third, charging) })
        : t('places.plan', { plan });
    }
    default:
      return path;
  }
}

/**
 * A server refusal with each field it names said in words ("Packs, Trial,
 * price reference: …"), so the summary beside Save says where.
 */
export function namedRefusal(err: unknown, describe: (path: string) => string): unknown {
  if (!(err instanceof APIClientError) || err.code !== 'VALIDATION_ERROR') return err;
  const details = err.details;
  const raw = details && Array.isArray(details.errors) ? details.errors : null;
  if (!raw) return err;
  const errors = raw.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const path = 'path' in entry && typeof entry.path === 'string' ? entry.path : '';
    const message = 'message' in entry && typeof entry.message === 'string' ? entry.message : '';
    return [{ path, message: path ? `${describe(path)}: ${message}` : message }];
  });
  return new APIClientError(err.message, err.code, err.status, { ...details, errors });
}
