/**
 * What differs between two price book versions, and where a published
 * version stands (§144 t-1223, the staff price list page).
 *
 * The routes serve each version's content whole; the page works out the
 * difference from the two documents here, so nothing new is stored. A
 * change is named by its section, the item in it (a tier, pack or model by
 * its key, a plan, a currency or `unit`) and the field within the item, so
 * the editor can mark the field and the publish dialog can say it in words.
 * Lists are matched by key, never by position: moving a pack is not a change.
 *
 * Pure: no I/O, safe in the browser. Reads the content as stored and sent
 * (`PriceBookContentWire`), every amount a decimal string.
 */

import type { PriceBookContentWire } from '@/lib/validations/price-book';

/** The parts of a version, in the order the page shows them. */
export type PriceBookSection =
  | 'conversion'
  | 'unitValue'
  | 'tiers'
  | 'defaultTier'
  | 'ownKeyFee'
  | 'tokenRates'
  | 'fallback'
  | 'packs'
  | 'planAllowances';

/** One difference between two versions. */
export interface PriceBookChange {
  section: PriceBookSection;
  /** The item's key: a tier, pack, model or plan key, or a balance key or currency; null for a single value. */
  item: string | null;
  /**
   * The field within the item (`markupBps`, `prices.gbp.priceMinor`,
   * `unit.input`); null when the whole item was added or removed, or the
   * section is a single value.
   */
  field: string | null;
  kind: 'added' | 'removed' | 'changed';
  /** The value before, as text; null when there was none. */
  before: string | null;
  /** The value after, as text; null when there is none. */
  after: string | null;
}

type Leaf = string | number | boolean | null | undefined;

const text = (value: Leaf): string | null =>
  value === null || value === undefined ? null : String(value);

/** A change between two leaf values, or nothing when they are equal. */
function leaf(
  section: PriceBookSection,
  item: string | null,
  field: string | null,
  before: Leaf,
  after: Leaf
): PriceBookChange[] {
  const a = text(before);
  const b = text(after);
  if (a === b) return [];
  const kind = a === null ? 'added' : b === null ? 'removed' : 'changed';
  return [{ section, item, field, kind, before: a, after: b }];
}

function keysOf(...records: Array<Record<string, unknown>>): string[] {
  return [...new Set(records.flatMap((record) => Object.keys(record)))];
}

/** Items matched by key: whole additions and removals, and `compare` for those in both. */
function byKey<T>(
  section: PriceBookSection,
  before: Record<string, T>,
  after: Record<string, T>,
  compare: (item: string, a: T, b: T) => PriceBookChange[]
): PriceBookChange[] {
  return keysOf(before, after).flatMap((item) => {
    const a = Object.hasOwn(before, item) ? before[item] : undefined;
    const b = Object.hasOwn(after, item) ? after[item] : undefined;
    if (a === undefined && b !== undefined) {
      return [{ section, item, field: null, kind: 'added' as const, before: null, after: item }];
    }
    if (a !== undefined && b === undefined) {
      return [{ section, item, field: null, kind: 'removed' as const, before: item, after: null }];
    }
    return a !== undefined && b !== undefined ? compare(item, a, b) : [];
  });
}

/** Each key's leaf value, one change per key that differs. */
function leaves(
  section: PriceBookSection,
  before: Record<string, Leaf>,
  after: Record<string, Leaf>
): PriceBookChange[] {
  return keysOf(before, after).flatMap((item) =>
    leaf(section, item, null, before[item], after[item])
  );
}

function fields<T extends Record<string, unknown>>(
  section: PriceBookSection,
  item: string,
  names: readonly (keyof T & string)[],
  a: T,
  b: T,
  prefix = ''
): PriceBookChange[] {
  return names.flatMap((name) =>
    leaf(section, item, `${prefix}${name}`, a[name] as Leaf, b[name] as Leaf)
  );
}

function keyed<T extends { key: string }>(list: readonly T[]): Record<string, T> {
  return Object.fromEntries(list.map((entry) => [entry.key, entry]));
}

/**
 * Every difference from `before` to `after`, in the order the page shows the
 * sections. Empty when they price the same.
 */
export function diffPriceBooks(
  before: PriceBookContentWire,
  after: PriceBookContentWire
): PriceBookChange[] {
  type Rate = PriceBookContentWire['tokenRates'][string][string];
  type Pack = PriceBookContentWire['packs'][number];
  type Price = Pack['prices'][string];
  const RATE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  const PRICE_FIELDS = ['micros', 'priceMinor', 'taxInclusive', 'taxAt'] as const;

  return [
    ...leaves('conversion', before.microsPerUsd, after.microsPerUsd),
    ...leaves('unitValue', before.unitValue, after.unitValue),
    ...byKey('tiers', keyed(before.tiers), keyed(after.tiers), (item, a, b) =>
      fields('tiers', item, ['label', 'markupBps'], a, b)
    ),
    ...leaf('defaultTier', null, null, before.defaultTier, after.defaultTier),
    ...leaf('ownKeyFee', null, null, before.ownKeyFeeBps, after.ownKeyFeeBps),
    ...byKey('tokenRates', before.tokenRates, after.tokenRates, (model, a, b) =>
      keysOf(a, b).flatMap((balanceKey) => {
        const ra: Rate | undefined = a[balanceKey];
        const rb: Rate | undefined = b[balanceKey];
        if (!ra || !rb) return leaf('tokenRates', model, balanceKey, ra && '', rb && '');
        return fields('tokenRates', model, RATE_FIELDS, ra, rb, `${balanceKey}.`);
      })
    ),
    ...leaf('fallback', null, null, before.fallbackMarkupBps, after.fallbackMarkupBps),
    ...byKey('packs', keyed(before.packs), keyed(after.packs), (item, a: Pack, b: Pack) => [
      ...fields('packs', item, ['label', 'priceLookupKey', 'expiresAfterDays'], a, b),
      ...keysOf(a.prices, b.prices).flatMap((currency) => {
        const pa: Price | undefined = a.prices[currency];
        const pb: Price | undefined = b.prices[currency];
        if (!pa || !pb) return leaf('packs', item, `prices.${currency}`, pa && '', pb && '');
        return fields('packs', item, PRICE_FIELDS, pa, pb, `prices.${currency}.`);
      }),
    ]),
    ...byKey('planAllowances', before.planAllowances, after.planAllowances, (plan, a, b) =>
      keysOf(a, b).flatMap((balanceKey) =>
        leaf('planAllowances', plan, balanceKey, a[balanceKey], b[balanceKey])
      )
    ),
  ];
}

/** The change at one place, if there is one: for marking a field. */
export function changeAt(
  changes: readonly PriceBookChange[],
  section: PriceBookSection,
  item: string | null = null,
  field: string | null = null
): PriceBookChange | undefined {
  return changes.find(
    (change) => change.section === section && change.item === item && change.field === field
  );
}

/** Where a published version stands at a moment. */
export type PublishedVersionStatus =
  { kind: 'starts'; on: string } | { kind: 'in_force' } | { kind: 'replaced' };

/**
 * Each published version's status at `now`, by id: the one with the latest
 * effective date at or before `now` is in force, a later one starts on its
 * date, and every earlier one is replaced. Dates are ISO strings, as the
 * API sends them. Versions without a date (the draft) are left out.
 */
export function publishedVersionStatuses(
  versions: readonly { id: string; effectiveFrom: string | null }[],
  now: Date
): Map<string, PublishedVersionStatus> {
  const dated = versions.flatMap((version) =>
    version.effectiveFrom === null
      ? []
      : [{ id: version.id, from: version.effectiveFrom, at: Date.parse(version.effectiveFrom) }]
  );
  const inForce = dated
    .filter((version) => version.at <= now.getTime())
    .reduce<(typeof dated)[number] | null>(
      (latest, version) => (latest === null || version.at > latest.at ? version : latest),
      null
    );
  return new Map(
    dated.map((version): [string, PublishedVersionStatus] => [
      version.id,
      version.at > now.getTime()
        ? { kind: 'starts', on: version.from }
        : version.id === inForce?.id
          ? { kind: 'in_force' }
          : { kind: 'replaced' },
    ])
  );
}
