/**
 * Unit Tests: the price book version's content (§144 t-1215)
 *
 * Pins: amounts are decimal strings parsed to `bigint` and never JSON
 * numbers; what the shape refuses; that serialising the parsed form gives
 * back the stored form exactly; and the request bodies.
 *
 * @see lib/validations/price-book.ts
 */
import { describe, expect, it } from 'vitest';
import {
  addOrgPricingTermSchema,
  emptyPriceBookContent,
  priceBookContentSchema,
  publishPriceBookDraftSchema,
  serializePriceBookContent,
  updatePriceBookDraftSchema,
  type PriceBookContentWire,
} from '@/lib/validations/price-book';

/** The spec's ConQuest version 1, as stored. */
const CONQUEST: PriceBookContentWire = {
  microsPerUsd: { unit: '100000000' },
  tiers: [
    { key: 'standard', label: 'Standard', markupBps: 3000 },
    { key: 'partner', label: 'Partner', markupBps: 1500 },
  ],
  defaultTier: 'standard',
  fallbackMarkupBps: null,
  ownKeyFeeBps: null,
  tokenRates: {},
  packs: [
    {
      key: 'credits_1000',
      label: '1,000 credits',
      priceLookupKey: 'credits_1000_v1',
      expiresAfterDays: null,
      prices: {
        gbp: { micros: '1000000000', priceMinor: '900', taxInclusive: false, taxAt: 'purchase' },
        usd: { micros: '1000000000', priceMinor: '1100', taxInclusive: false, taxAt: 'purchase' },
      },
    },
  ],
  planAllowances: { pro: { unit: '500000000' } },
  unitValue: { gbp: '7900', usd: '10000' },
};

function issuesOf(value: unknown): string[] {
  const result = priceBookContentSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
}

describe('priceBookContentSchema', () => {
  it('parses every amount to a bigint, past 2^53 without losing a digit', () => {
    const parsed = priceBookContentSchema.parse({
      ...CONQUEST,
      microsPerUsd: { unit: '900000000000000001' },
    });
    expect(parsed.microsPerUsd.unit).toBe(900_000_000_000_000_001n);
    expect(parsed.packs[0].prices.gbp).toEqual({
      micros: 1_000_000_000n,
      priceMinor: 900n,
      taxInclusive: false,
      taxAt: 'purchase',
    });
    expect(parsed.planAllowances.pro.unit).toBe(500_000_000n);
  });

  it('round-trips: serialising the parsed form gives back the stored form', () => {
    expect(serializePriceBookContent(priceBookContentSchema.parse(CONQUEST))).toEqual(CONQUEST);
    const rates = {
      ...CONQUEST,
      tokenRates: { 'claude-sonnet-5-5': { unit: { input: '1', output: '2', cacheRead: '0' } } },
    };
    expect(serializePriceBookContent(priceBookContentSchema.parse(rates))).toEqual(rates);
  });

  it('takes the empty content a first draft starts from', () => {
    const empty = serializePriceBookContent(emptyPriceBookContent());
    expect(priceBookContentSchema.safeParse(empty).success).toBe(true);
  });

  it.each([
    ['an amount as a JSON number', { microsPerUsd: { unit: 100000000 } }, 'microsPerUsd.unit'],
    ['a fractional amount', { microsPerUsd: { unit: '1.5' } }, 'microsPerUsd.unit'],
    ['a negative amount', { microsPerUsd: { unit: '-1' } }, 'microsPerUsd.unit'],
    ['a leading zero', { microsPerUsd: { unit: '01' } }, 'microsPerUsd.unit'],
    ['a conversion of zero', { microsPerUsd: { unit: '0' } }, 'microsPerUsd.unit'],
    [
      'an amount past a bigint column',
      { microsPerUsd: { unit: '1'.repeat(19) } },
      'microsPerUsd.unit',
    ],
    ['an upper-case currency', { unitValue: { GBP: '1' } }, 'unitValue.GBP'],
    [
      'a balance key that is neither unit nor a currency',
      { microsPerUsd: { credits: '1' } },
      'microsPerUsd.credits',
    ],
    [
      'a markup past 100,000 basis points',
      { tiers: [{ key: 'a', label: 'A', markupBps: 100_001 }] },
      'tiers.0.markupBps',
    ],
    [
      'a fractional markup',
      { tiers: [{ key: 'a', label: 'A', markupBps: 2.5 }] },
      'tiers.0.markupBps',
    ],
    ['a default tier not in the tiers', { defaultTier: 'gold' }, 'defaultTier'],
    ['a field it does not know', { discount: 5 }, ''],
  ])('refuses %s', (_label, change, path) => {
    expect(issuesOf({ ...CONQUEST, ...change })).toContain(path);
  });

  it('refuses a tier, a pack or a pack lookup key listed twice', () => {
    const pack = CONQUEST.packs[0];
    expect(
      issuesOf({
        ...CONQUEST,
        tiers: [...CONQUEST.tiers, { key: 'standard', label: 'Again', markupBps: 1 }],
        packs: [pack, { ...pack, priceLookupKey: 'other' }, { ...pack, key: 'other' }],
      })
    ).toEqual(['tiers.2.key', 'packs.1.key', 'packs.2.priceLookupKey']);
  });

  it('refuses a pack with no price', () => {
    expect(issuesOf({ ...CONQUEST, packs: [{ ...CONQUEST.packs[0], prices: {} }] })).toEqual([
      'packs.0.prices',
    ]);
  });

  it('refuses more tiers than the limit', () => {
    const tiers = Array.from({ length: 51 }, (_, i) => ({
      key: `t${i}`,
      label: 'T',
      markupBps: 0,
    }));
    expect(issuesOf({ ...CONQUEST, tiers, defaultTier: 't0' })).toEqual(['tiers']);
  });
});

describe('request bodies', () => {
  it('a draft update needs content, a note, or both', () => {
    expect(updatePriceBookDraftSchema.safeParse({}).success).toBe(false);
    expect(updatePriceBookDraftSchema.safeParse({ note: null }).success).toBe(true);
    expect(updatePriceBookDraftSchema.safeParse({ content: CONQUEST }).success).toBe(true);
  });

  it('publishing needs a note, and reads an ISO date', () => {
    expect(publishPriceBookDraftSchema.safeParse({}).success).toBe(false);
    expect(
      publishPriceBookDraftSchema.parse({ note: 'Q1', effectiveFrom: '2027-03-01T00:00:00Z' })
    ).toEqual({ note: 'Q1', effectiveFrom: new Date('2027-03-01T00:00:00Z') });
  });

  it('a term takes only the value its kind has, and a reason', () => {
    expect(
      addOrgPricingTermSchema.safeParse({ kind: 'tier', tierKey: 'partner', reason: 'Partner' })
        .success
    ).toBe(true);
    expect(
      addOrgPricingTermSchema.safeParse({ kind: 'tier', bps: 100, reason: 'Partner' }).success
    ).toBe(false);
    expect(
      addOrgPricingTermSchema.safeParse({ kind: 'markup_override', bps: null, reason: 'Back' })
        .success
    ).toBe(true);
    expect(
      addOrgPricingTermSchema.safeParse({ kind: 'markup_override', bps: 500, reason: '' }).success
    ).toBe(false);
    expect(
      addOrgPricingTermSchema.safeParse({ kind: 'version_pin', versionId: 'v1', reason: 'r' })
        .success
    ).toBe(false);
    expect(addOrgPricingTermSchema.safeParse({ kind: 'discount', reason: 'r' }).success).toBe(
      false
    );
  });
});
