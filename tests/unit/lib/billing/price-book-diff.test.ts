/**
 * Unit Tests: price book diff (§144 t-1223)
 *
 * What differs between two versions' content, by section, item and field; and
 * where each published version stands at a moment. Pins: lists match by key
 * (reordering is not a change), each section's fields are compared, and the
 * in-force rule picks the latest effective date at or before now.
 */
import { describe, it, expect } from 'vitest';
import {
  changeAt,
  diffPriceBooks,
  publishedVersionStatuses,
  type PriceBookChange,
} from '@/lib/billing/price-book-diff';
import type { PriceBookContentWire } from '@/lib/validations/price-book';

type Pack = PriceBookContentWire['packs'][number];

function pack(key: string, over: Partial<Pack> = {}): Pack {
  return {
    key,
    label: key.toUpperCase(),
    priceLookupKey: `lk_${key}`,
    expiresAfterDays: null,
    prices: {
      gbp: { micros: '10000000', priceMinor: '1000', taxInclusive: true, taxAt: 'purchase' },
    },
    ...over,
  };
}

function content(over: Partial<PriceBookContentWire> = {}): PriceBookContentWire {
  return {
    microsPerUsd: { unit: '1000000' },
    tiers: [
      { key: 'standard', label: 'Standard', markupBps: 2000 },
      { key: 'partner', label: 'Partner', markupBps: 1000 },
    ],
    defaultTier: 'standard',
    fallbackMarkupBps: null,
    ownKeyFeeBps: null,
    tokenRates: { 'model-a': { unit: { input: '100', output: '200' } } },
    packs: [pack('small'), pack('large')],
    planAllowances: { pro: { unit: '5000000' } },
    unitValue: { gbp: '40000' },
    ...over,
  };
}

describe('diffPriceBooks', () => {
  it('answers nothing for identical content, even as separate copies', () => {
    expect(diffPriceBooks(content(), content())).toEqual([]);
  });

  describe('conversion and unit value', () => {
    it('names a changed conversion rate by its balance key', () => {
      const out = diffPriceBooks(content(), content({ microsPerUsd: { unit: '2000000' } }));
      expect(out).toEqual([
        {
          section: 'conversion',
          item: 'unit',
          field: null,
          kind: 'changed',
          before: '1000000',
          after: '2000000',
        },
      ]);
    });

    it('names an added and a removed conversion key', () => {
      const out = diffPriceBooks(
        content({ microsPerUsd: { unit: '1000000' } }),
        content({ microsPerUsd: { gbp: '1300000' } })
      );
      expect(out).toContainEqual({
        section: 'conversion',
        item: 'gbp',
        field: null,
        kind: 'added',
        before: null,
        after: '1300000',
      });
      expect(out).toContainEqual({
        section: 'conversion',
        item: 'unit',
        field: null,
        kind: 'removed',
        before: '1000000',
        after: null,
      });
    });

    it('names a changed unit value by currency', () => {
      const out = diffPriceBooks(content(), content({ unitValue: { gbp: '50000' } }));
      expect(out).toEqual([
        {
          section: 'unitValue',
          item: 'gbp',
          field: null,
          kind: 'changed',
          before: '40000',
          after: '50000',
        },
      ]);
    });
  });

  describe('tiers', () => {
    it('reports an added tier by key with the key as its after text', () => {
      const after = content({
        tiers: [...content().tiers, { key: 'vip', label: 'VIP', markupBps: 500 }],
      });
      expect(diffPriceBooks(content(), after)).toEqual([
        { section: 'tiers', item: 'vip', field: null, kind: 'added', before: null, after: 'vip' },
      ]);
    });

    it('reports a removed tier by key', () => {
      const after = content({ tiers: [content().tiers[0]] });
      expect(diffPriceBooks(content(), after)).toEqual([
        {
          section: 'tiers',
          item: 'partner',
          field: null,
          kind: 'removed',
          before: 'partner',
          after: null,
        },
      ]);
    });

    it('reports a changed markup and a changed label as separate fields', () => {
      const after = content({
        tiers: [{ key: 'standard', label: 'Std', markupBps: 2500 }, content().tiers[1]],
      });
      const out = diffPriceBooks(content(), after);
      expect(out).toHaveLength(2);
      expect(changeAt(out, 'tiers', 'standard', 'markupBps')).toMatchObject({
        kind: 'changed',
        before: '2000',
        after: '2500',
      });
      expect(changeAt(out, 'tiers', 'standard', 'label')).toMatchObject({
        kind: 'changed',
        before: 'Standard',
        after: 'Std',
      });
    });

    it('does not count reordering the tiers as a change', () => {
      const [a, b] = content().tiers;
      expect(diffPriceBooks(content(), content({ tiers: [b, a] }))).toEqual([]);
    });
  });

  describe('single values', () => {
    it('reports a changed default tier', () => {
      expect(diffPriceBooks(content(), content({ defaultTier: 'partner' }))).toEqual([
        {
          section: 'defaultTier',
          item: null,
          field: null,
          kind: 'changed',
          before: 'standard',
          after: 'partner',
        },
      ]);
    });

    it('reports a default tier set from nothing as added', () => {
      const out = diffPriceBooks(content({ defaultTier: null }), content());
      expect(out).toEqual([
        {
          section: 'defaultTier',
          item: null,
          field: null,
          kind: 'added',
          before: null,
          after: 'standard',
        },
      ]);
    });

    it('reports the own-key fee, zero basis points counting as a value', () => {
      expect(diffPriceBooks(content(), content({ ownKeyFeeBps: 0 }))).toEqual([
        { section: 'ownKeyFee', item: null, field: null, kind: 'added', before: null, after: '0' },
      ]);
      expect(
        diffPriceBooks(content({ ownKeyFeeBps: 500 }), content({ ownKeyFeeBps: 750 }))
      ).toEqual([
        {
          section: 'ownKeyFee',
          item: null,
          field: null,
          kind: 'changed',
          before: '500',
          after: '750',
        },
      ]);
    });

    it('reports the fallback markup going from none to a number, and back', () => {
      expect(diffPriceBooks(content(), content({ fallbackMarkupBps: 3000 }))).toEqual([
        {
          section: 'fallback',
          item: null,
          field: null,
          kind: 'added',
          before: null,
          after: '3000',
        },
      ]);
      expect(diffPriceBooks(content({ fallbackMarkupBps: 3000 }), content())).toEqual([
        {
          section: 'fallback',
          item: null,
          field: null,
          kind: 'removed',
          before: '3000',
          after: null,
        },
      ]);
    });
  });

  describe('token rates', () => {
    it('reports an added and a removed model by name', () => {
      const out = diffPriceBooks(
        content(),
        content({ tokenRates: { 'model-b': { unit: { input: '1', output: '2' } } } })
      );
      expect(out).toContainEqual({
        section: 'tokenRates',
        item: 'model-b',
        field: null,
        kind: 'added',
        before: null,
        after: 'model-b',
      });
      expect(out).toContainEqual({
        section: 'tokenRates',
        item: 'model-a',
        field: null,
        kind: 'removed',
        before: 'model-a',
        after: null,
      });
      expect(out).toHaveLength(2);
    });

    it('reports a balance key added to a model, naming the key as the field', () => {
      const after = content({
        tokenRates: {
          'model-a': { unit: { input: '100', output: '200' }, gbp: { input: '1', output: '2' } },
        },
      });
      expect(diffPriceBooks(content(), after)).toEqual([
        {
          section: 'tokenRates',
          item: 'model-a',
          field: 'gbp',
          kind: 'added',
          before: null,
          after: '',
        },
      ]);
    });

    it('reports a balance key removed from a model', () => {
      const before = content({
        tokenRates: {
          'model-a': { unit: { input: '100', output: '200' }, gbp: { input: '1', output: '2' } },
        },
      });
      expect(diffPriceBooks(before, content())).toEqual([
        {
          section: 'tokenRates',
          item: 'model-a',
          field: 'gbp',
          kind: 'removed',
          before: '',
          after: null,
        },
      ]);
    });

    it('reports a changed rate field under balanceKey.field', () => {
      const after = content({
        tokenRates: { 'model-a': { unit: { input: '100', output: '250' } } },
      });
      expect(diffPriceBooks(content(), after)).toEqual([
        {
          section: 'tokenRates',
          item: 'model-a',
          field: 'unit.output',
          kind: 'changed',
          before: '200',
          after: '250',
        },
      ]);
    });

    it('reports a cache read rate appearing as an added field', () => {
      const after = content({
        tokenRates: { 'model-a': { unit: { input: '100', output: '200', cacheRead: '10' } } },
      });
      expect(diffPriceBooks(content(), after)).toEqual([
        {
          section: 'tokenRates',
          item: 'model-a',
          field: 'unit.cacheRead',
          kind: 'added',
          before: null,
          after: '10',
        },
      ]);
    });
  });

  describe('packs', () => {
    it('reports an added pack and a removed pack by key', () => {
      const out = diffPriceBooks(
        content({ packs: [pack('small')] }),
        content({ packs: [pack('small'), pack('huge')] })
      );
      expect(out).toEqual([
        { section: 'packs', item: 'huge', field: null, kind: 'added', before: null, after: 'huge' },
      ]);
      const back = diffPriceBooks(
        content({ packs: [pack('small'), pack('huge')] }),
        content({ packs: [pack('small')] })
      );
      expect(back).toEqual([
        {
          section: 'packs',
          item: 'huge',
          field: null,
          kind: 'removed',
          before: 'huge',
          after: null,
        },
      ]);
    });

    it('does not count reordering the packs as a change', () => {
      expect(diffPriceBooks(content(), content({ packs: [pack('large'), pack('small')] }))).toEqual(
        []
      );
    });

    it('reports changed label, lookup key and expiry as fields of the pack', () => {
      const after = content({
        packs: [
          pack('small', { label: 'Tiny', priceLookupKey: 'lk_new', expiresAfterDays: 365 }),
          pack('large'),
        ],
      });
      const out = diffPriceBooks(content(), after);
      expect(out).toHaveLength(3);
      expect(changeAt(out, 'packs', 'small', 'label')).toMatchObject({
        before: 'SMALL',
        after: 'Tiny',
      });
      expect(changeAt(out, 'packs', 'small', 'priceLookupKey')).toMatchObject({
        before: 'lk_small',
        after: 'lk_new',
      });
      expect(changeAt(out, 'packs', 'small', 'expiresAfterDays')).toMatchObject({
        kind: 'added',
        before: null,
        after: '365',
      });
    });

    it('reports a currency price added to a pack', () => {
      const after = content({
        packs: [
          pack('small', {
            prices: {
              ...pack('small').prices,
              usd: { micros: '10000000', priceMinor: '1300', taxInclusive: false, taxAt: 'spend' },
            },
          }),
          pack('large'),
        ],
      });
      expect(diffPriceBooks(content(), after)).toEqual([
        {
          section: 'packs',
          item: 'small',
          field: 'prices.usd',
          kind: 'added',
          before: null,
          after: '',
        },
      ]);
    });

    it('reports a currency price removed from a pack', () => {
      const before = content({
        packs: [
          pack('small', {
            prices: {
              ...pack('small').prices,
              usd: { micros: '10000000', priceMinor: '1300', taxInclusive: false, taxAt: 'spend' },
            },
          }),
          pack('large'),
        ],
      });
      expect(diffPriceBooks(before, content())).toEqual([
        {
          section: 'packs',
          item: 'small',
          field: 'prices.usd',
          kind: 'removed',
          before: '',
          after: null,
        },
      ]);
    });

    it('reports each changed price field under prices.currency.field', () => {
      const after = content({
        packs: [
          pack('small', {
            prices: {
              gbp: { micros: '20000000', priceMinor: '1500', taxInclusive: false, taxAt: 'spend' },
            },
          }),
          pack('large'),
        ],
      });
      const out = diffPriceBooks(content(), after);
      expect(out).toHaveLength(4);
      expect(changeAt(out, 'packs', 'small', 'prices.gbp.micros')).toMatchObject({
        before: '10000000',
        after: '20000000',
      });
      expect(changeAt(out, 'packs', 'small', 'prices.gbp.priceMinor')).toMatchObject({
        before: '1000',
        after: '1500',
      });
      expect(changeAt(out, 'packs', 'small', 'prices.gbp.taxInclusive')).toMatchObject({
        before: 'true',
        after: 'false',
      });
      expect(changeAt(out, 'packs', 'small', 'prices.gbp.taxAt')).toMatchObject({
        before: 'purchase',
        after: 'spend',
      });
    });
  });

  describe('plan allowances', () => {
    it('reports a changed allowance by plan and balance key', () => {
      const out = diffPriceBooks(
        content(),
        content({ planAllowances: { pro: { unit: '9000000' } } })
      );
      expect(out).toEqual([
        {
          section: 'planAllowances',
          item: 'pro',
          field: 'unit',
          kind: 'changed',
          before: '5000000',
          after: '9000000',
        },
      ]);
    });

    it('reports an allowance added for an existing plan and a whole plan removed', () => {
      expect(
        diffPriceBooks(
          content(),
          content({ planAllowances: { pro: { unit: '5000000', gbp: '1' } } })
        )
      ).toEqual([
        {
          section: 'planAllowances',
          item: 'pro',
          field: 'gbp',
          kind: 'added',
          before: null,
          after: '1',
        },
      ]);
      expect(diffPriceBooks(content(), content({ planAllowances: {} }))).toEqual([
        {
          section: 'planAllowances',
          item: 'pro',
          field: null,
          kind: 'removed',
          before: 'pro',
          after: null,
        },
      ]);
    });
  });

  it('answers the sections in the order the page shows them', () => {
    const after = content({
      microsPerUsd: { unit: '2' },
      unitValue: { gbp: '1' },
      defaultTier: 'partner',
      ownKeyFeeBps: 1,
      fallbackMarkupBps: 1,
      planAllowances: {},
      packs: [],
      tokenRates: {},
    });
    const sections = diffPriceBooks(content(), after).map((c) => c.section);
    const order = [
      'conversion',
      'unitValue',
      'tiers',
      'defaultTier',
      'ownKeyFee',
      'tokenRates',
      'fallback',
      'packs',
      'planAllowances',
    ];
    expect([...new Set(sections)]).toEqual(order.filter((s) => sections.includes(s as never)));
    expect(new Set(sections).size).toBe(8); // everything but tiers changed
  });
});

describe('changeAt', () => {
  const changes: PriceBookChange[] = [
    {
      section: 'tiers',
      item: 'standard',
      field: 'markupBps',
      kind: 'changed',
      before: '1',
      after: '2',
    },
    {
      section: 'tiers',
      item: 'standard',
      field: null,
      kind: 'added',
      before: null,
      after: 'standard',
    },
    { section: 'defaultTier', item: null, field: null, kind: 'changed', before: 'a', after: 'b' },
  ];

  it('finds the change at exactly that section, item and field', () => {
    expect(changeAt(changes, 'tiers', 'standard', 'markupBps')).toBe(changes[0]);
    expect(changeAt(changes, 'tiers', 'standard')).toBe(changes[1]);
    expect(changeAt(changes, 'defaultTier')).toBe(changes[2]);
  });

  it('answers undefined where nothing changed', () => {
    expect(changeAt(changes, 'tiers', 'partner')).toBeUndefined();
    expect(changeAt(changes, 'tiers', 'standard', 'label')).toBeUndefined();
    expect(changeAt(changes, 'packs')).toBeUndefined();
    expect(changeAt([], 'defaultTier')).toBeUndefined();
  });
});

describe('publishedVersionStatuses', () => {
  const NOW = new Date('2027-06-01T00:00:00.000Z');

  it('puts the latest date at or before now in force, earlier ones replaced, later ones starting', () => {
    const out = publishedVersionStatuses(
      [
        { id: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z' },
        { id: 'v2', effectiveFrom: '2027-03-01T00:00:00.000Z' },
        { id: 'v3', effectiveFrom: '2027-09-01T00:00:00.000Z' },
      ],
      NOW
    );
    expect(out.get('v1')).toEqual({ kind: 'replaced' });
    expect(out.get('v2')).toEqual({ kind: 'in_force' });
    expect(out.get('v3')).toEqual({ kind: 'starts', on: '2027-09-01T00:00:00.000Z' });
  });

  it('does not depend on the order the versions are given in', () => {
    const out = publishedVersionStatuses(
      [
        { id: 'v3', effectiveFrom: '2027-09-01T00:00:00.000Z' },
        { id: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z' },
        { id: 'v2', effectiveFrom: '2027-03-01T00:00:00.000Z' },
      ],
      NOW
    );
    expect(out.get('v2')).toEqual({ kind: 'in_force' });
    expect(out.get('v1')).toEqual({ kind: 'replaced' });
  });

  it('counts a version dated exactly now as in force', () => {
    const out = publishedVersionStatuses(
      [
        { id: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z' },
        { id: 'v2', effectiveFrom: NOW.toISOString() },
      ],
      NOW
    );
    expect(out.get('v2')).toEqual({ kind: 'in_force' });
    expect(out.get('v1')).toEqual({ kind: 'replaced' });
  });

  it('leaves out a version with no date, as the draft has none', () => {
    const out = publishedVersionStatuses(
      [
        { id: 'draft', effectiveFrom: null },
        { id: 'v1', effectiveFrom: '2026-01-01T00:00:00.000Z' },
      ],
      NOW
    );
    expect(out.has('draft')).toBe(false);
    expect(out.get('v1')).toEqual({ kind: 'in_force' });
  });

  it('has none in force when every version is in the future', () => {
    const out = publishedVersionStatuses(
      [
        { id: 'v1', effectiveFrom: '2028-01-01T00:00:00.000Z' },
        { id: 'v2', effectiveFrom: '2029-01-01T00:00:00.000Z' },
      ],
      NOW
    );
    expect([...out.values()].map((s) => s.kind)).toEqual(['starts', 'starts']);
  });

  it('answers an empty map for no versions', () => {
    expect(publishedVersionStatuses([], NOW).size).toBe(0);
  });
});
