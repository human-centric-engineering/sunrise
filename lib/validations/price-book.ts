/**
 * The price book version's content (§144 t-1215,
 * `.context/billing/prepaid-balances.md#what-a-version-holds`).
 *
 * One JSON document per version, stored in `PriceBookVersion.content`. Every
 * amount in it is a **decimal string** of a whole number (`"100000000"`),
 * never a JSON number: a number loses precision past 2^53, and a balance in
 * micros passes that at nine billion units. {@link priceBookContentSchema}
 * parses those strings to `bigint`; {@link serializePriceBookContent} turns
 * the parsed form back into the stored one, so what is stored is always
 * canonical. Rates that are not amounts (basis points, days) are JSON
 * integers.
 *
 * This checks the document's **shape** only, which is all a draft needs. A
 * version is checked against the app's registration (its way, currencies,
 * rule and plans) as it is published: `checkPriceBookForPublish()` in
 * `lib/billing/price-book.ts`.
 *
 * A balance key is what a balance is held in: `unit` under `prepaid_unit`,
 * or a lower-case ISO 4217 currency code.
 */

import { z } from 'zod';

import { CURRENCY_CODE_PATTERN, isCurrencyCode } from '@/lib/billing/currency';
import { ENTITLEMENT_KEY_PATTERN } from '@/lib/validations/tenancy';

/** The key a `prepaid_unit` balance's rates and amounts are under. */
export const UNIT_BALANCE_KEY = 'unit';

/** Limits on a version's lists. Sanity limits, not design ones. */
export const PRICE_BOOK_LIMITS = {
  tiers: 50,
  packs: 50,
  tokenRateModels: 1000,
  planAllowances: 50,
  balanceKeys: 21,
} as const;

/** The most a markup, fallback markup or own-key fee may be: 100,000 basis points is 1,000%. */
export const MAX_BASIS_POINTS = 100_000;

/** A whole number as a decimal string, at most 18 digits so it fits a Postgres `bigint`. */
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,17})$/;

/** A model id as the cost row records it (`claude-sonnet-5-5`, `openai/gpt-5`). */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

/** A price's lookup key at the provider, as `lib/billing/plans.ts` takes a plan's. */
const PRICE_LOOKUP_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;

const amount = z
  .string()
  .regex(AMOUNT_PATTERN, 'Must be a whole number of zero or more, as a decimal string')
  .transform((value) => BigInt(value));

const positiveAmount = z
  .string()
  .regex(AMOUNT_PATTERN, 'Must be a whole number above zero, as a decimal string')
  .refine((value) => value !== '0', 'Must be above zero')
  .transform((value) => BigInt(value));

const basisPoints = z.number().int().min(0).max(MAX_BASIS_POINTS);

const keySchema = z
  .string()
  .regex(
    ENTITLEMENT_KEY_PATTERN,
    'Must be lower-case letters, digits and underscores, starting with a letter'
  );

const labelSchema = z.string().trim().min(1).max(100);

const currencyCode = z
  .string()
  .regex(CURRENCY_CODE_PATTERN, 'Must be a lower-case ISO 4217 currency code, such as gbp')
  .refine(isCurrencyCode, 'Not an ISO 4217 currency code');

const balanceKey = z
  .string()
  .refine(
    (key) => key === UNIT_BALANCE_KEY || isCurrencyCode(key),
    `Must be "${UNIT_BALANCE_KEY}" or a lower-case ISO 4217 currency code`
  );

/** A record keyed by balance key, with at most as many keys as there can be. */
function byBalanceKey<T extends z.ZodType>(value: T) {
  return z
    .record(balanceKey, value)
    .refine(
      (record) => Object.keys(record).length <= PRICE_BOOK_LIMITS.balanceKeys,
      `At most ${PRICE_BOOK_LIMITS.balanceKeys} keys`
    );
}

const tokenRateSchema = z
  .object({
    /** Micros of the balance's unit per million uncached input tokens. */
    input: amount,
    output: amount,
    /** Left out: the input rate. */
    cacheRead: amount.optional(),
    cacheWrite: amount.optional(),
  })
  .strict();

const tierSchema = z
  .object({ key: keySchema, label: labelSchema, markupBps: basisPoints })
  .strict();

const packPriceSchema = z
  .object({
    /** The balance it adds, in micros. */
    micros: positiveAmount,
    /** Its price, in the currency's minor units. */
    priceMinor: positiveAmount,
    /** Whether the price includes tax. */
    taxInclusive: z.boolean(),
    /** When its tax is charged: at purchase, or on value spent. */
    taxAt: z.enum(['purchase', 'spend']),
  })
  .strict();

const packSchema = z
  .object({
    key: keySchema,
    label: labelSchema,
    /** Its price's lookup key at the provider; unique across every version. */
    priceLookupKey: z
      .string()
      .regex(PRICE_LOOKUP_KEY_PATTERN, 'Must be letters, digits and _ . : -, at most 200'),
    /** Days from payment until it lapses, or `null` for never. */
    expiresAfterDays: z.number().int().min(1).max(3650).nullable(),
    prices: z
      .record(currencyCode, packPriceSchema)
      .refine((prices) => Object.keys(prices).length > 0, 'A pack needs a price in a currency'),
  })
  .strict();

/** One version's content, parsed: every amount a `bigint`. */
export const priceBookContentSchema = z
  .object({
    /** What one US dollar of charge is in each balance key, in micros. */
    microsPerUsd: byBalanceKey(positiveAmount),
    tiers: z.array(tierSchema).max(PRICE_BOOK_LIMITS.tiers),
    /** The tier an org with no term of its own is on; null only on a draft. */
    defaultTier: keySchema.nullable(),
    /** Per native token only: the markup for what has no rate; null to refuse it. */
    fallbackMarkupBps: basisPoints.nullable(),
    /** The own-key fee rate, when the app charges one. */
    ownKeyFeeBps: basisPoints.nullable(),
    /** Per model id, per balance key. */
    tokenRates: z
      .record(z.string().regex(MODEL_ID_PATTERN, 'Not a model id'), byBalanceKey(tokenRateSchema))
      .refine(
        (rates) => Object.keys(rates).length <= PRICE_BOOK_LIMITS.tokenRateModels,
        `At most ${PRICE_BOOK_LIMITS.tokenRateModels} models`
      ),
    packs: z.array(packSchema).max(PRICE_BOOK_LIMITS.packs),
    /** Per plan key, per balance key: what each period includes, in micros. */
    planAllowances: z
      .record(keySchema, byBalanceKey(positiveAmount))
      .refine(
        (allowances) => Object.keys(allowances).length <= PRICE_BOOK_LIMITS.planAllowances,
        `At most ${PRICE_BOOK_LIMITS.planAllowances} plans`
      ),
    /** `prepaid_unit` only: one unit's value per currency, in micros of money. */
    unitValue: z.record(currencyCode, positiveAmount),
  })
  .strict()
  .superRefine((content, ctx) => {
    const tierKeys = new Set<string>();
    content.tiers.forEach((tier, index) => {
      if (tierKeys.has(tier.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tiers', index, 'key'],
          message: `Tier "${tier.key}" is listed twice`,
        });
      }
      tierKeys.add(tier.key);
    });
    if (content.defaultTier !== null && !tierKeys.has(content.defaultTier)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultTier'],
        message: `"${content.defaultTier}" is not one of the tiers`,
      });
    }
    const packKeys = new Set<string>();
    const lookupKeys = new Set<string>();
    content.packs.forEach((pack, index) => {
      if (packKeys.has(pack.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['packs', index, 'key'],
          message: `Pack "${pack.key}" is listed twice`,
        });
      }
      packKeys.add(pack.key);
      if (lookupKeys.has(pack.priceLookupKey)) {
        ctx.addIssue({
          code: 'custom',
          path: ['packs', index, 'priceLookupKey'],
          message: `Two packs have lookup key "${pack.priceLookupKey}"; each pack has its own`,
        });
      }
      lookupKeys.add(pack.priceLookupKey);
    });
  });

/** A version's content, parsed. */
export type PriceBookContent = z.output<typeof priceBookContentSchema>;
/** A version's content as stored and sent over the API: amounts as decimal strings. */
export type PriceBookContentWire = z.input<typeof priceBookContentSchema>;

/** The content a first draft starts from, when no version exists to copy. */
export function emptyPriceBookContent(): PriceBookContent {
  return {
    microsPerUsd: {},
    tiers: [],
    defaultTier: null,
    fallbackMarkupBps: null,
    ownKeyFeeBps: null,
    tokenRates: {},
    packs: [],
    planAllowances: {},
    unitValue: {},
  };
}

function mapValues<T, U>(record: Record<string, T>, fn: (value: T) => U): Record<string, U> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, fn(value)]));
}

const str = (value: bigint): string => value.toString();

/** The stored form of parsed content: every `bigint` back to a decimal string. */
export function serializePriceBookContent(content: PriceBookContent): PriceBookContentWire {
  return {
    microsPerUsd: mapValues(content.microsPerUsd, str),
    tiers: content.tiers.map((tier) => ({ ...tier })),
    defaultTier: content.defaultTier,
    fallbackMarkupBps: content.fallbackMarkupBps,
    ownKeyFeeBps: content.ownKeyFeeBps,
    tokenRates: mapValues(content.tokenRates, (byKey) =>
      mapValues(byKey, (rate) => ({
        input: str(rate.input),
        output: str(rate.output),
        ...(rate.cacheRead !== undefined ? { cacheRead: str(rate.cacheRead) } : {}),
        ...(rate.cacheWrite !== undefined ? { cacheWrite: str(rate.cacheWrite) } : {}),
      }))
    ),
    packs: content.packs.map((pack) => ({
      ...pack,
      prices: mapValues(pack.prices, (price) => ({
        ...price,
        micros: str(price.micros),
        priceMinor: str(price.priceMinor),
      })),
    })),
    planAllowances: mapValues(content.planAllowances, (byKey) => mapValues(byKey, str)),
    unitValue: mapValues(content.unitValue, str),
  };
}

/** A price book version id in a route's `[id]` segment. */
export const priceBookVersionParamSchema = z.object({ id: z.cuid('Invalid ID format') });

/** `PATCH …/price-book/[id]`: the draft's new content, note, or both. */
export const updatePriceBookDraftSchema = z
  .object({
    content: priceBookContentSchema.optional(),
    note: z.string().trim().max(2000).nullable().optional(),
  })
  .strict()
  .refine((body) => body.content !== undefined || body.note !== undefined, {
    message: 'Send content, note, or both',
  });

/** `POST …/price-book/[id]/publish`. */
export const publishPriceBookDraftSchema = z
  .object({
    /** When it applies; left out, now. Not before now, and after every published version's. */
    effectiveFrom: z.coerce.date().optional(),
    /** What changed, for the record. */
    note: z.string().trim().min(1).max(2000),
  })
  .strict();

/** The four kinds of pricing term, as the API names them. */
export const PRICING_TERM_KINDS = [
  'version_pin',
  'tier',
  'markup_override',
  'own_key_fee',
] as const;
export type PricingTermKindName = (typeof PRICING_TERM_KINDS)[number];

const termCommon = {
  /** When it takes effect; left out, now. Not before now. */
  effectiveFrom: z.coerce.date().optional(),
  reason: z.string().trim().min(1).max(500),
};

/** `POST /api/v1/admin/orgs/[id]/pricing-terms`: one new term. */
export const addOrgPricingTermSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('version_pin'), versionId: z.cuid().nullable(), ...termCommon })
    .strict(),
  z.object({ kind: z.literal('tier'), tierKey: keySchema.nullable(), ...termCommon }).strict(),
  z
    .object({ kind: z.literal('markup_override'), bps: basisPoints.nullable(), ...termCommon })
    .strict(),
  z.object({ kind: z.literal('own_key_fee'), bps: basisPoints.nullable(), ...termCommon }).strict(),
]);
export type AddOrgPricingTermInput = z.output<typeof addOrgPricingTermSchema>;
