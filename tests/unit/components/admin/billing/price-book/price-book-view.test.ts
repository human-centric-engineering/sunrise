/**
 * How the staff price list words amounts, changes and refusals (§144 t-1223),
 * against the real English catalogue.
 *
 * @see components/admin/billing/price-book/price-book-view.ts
 */

import { describe, it, expect } from 'vitest';

import {
  balanceKeysOf,
  changeLabels,
  describeChange,
  describeChangePlace,
  describeProblemPath,
  formatBalance,
  formatChangeValue,
  formatPercent,
  formatPrice,
  isWholeItem,
  keyName,
  namedRefusal,
  priceBookVersionHref,
  priceDecimals,
  problemsIn,
  readWireContent,
  type ChangeContext,
  type PriceBookT,
} from '@/components/admin/billing/price-book/price-book-view';
import { APIClientError } from '@/lib/api/client';
import type { PriceBookChange } from '@/lib/billing/price-book-diff';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';
import { translatorFor } from '@/tests/helpers/i18n';

const t = translatorFor('englishOnly.staff.priceBook') as unknown as PriceBookT;
const charging = chargingView();

function ctx(overrides: Partial<ChangeContext> = {}): ChangeContext {
  return {
    charging,
    t,
    tierLabels: { standard: 'Standard', partner: 'Partner' },
    packLabels: { starter: 'Starter', trial: 'Trial' },
    ...overrides,
  };
}

function change(overrides: Partial<PriceBookChange>): PriceBookChange {
  return {
    section: 'tiers',
    item: null,
    field: null,
    kind: 'changed',
    before: null,
    after: null,
    ...overrides,
  };
}

describe('priceBookVersionHref', () => {
  it('opens a version under the price list page', () => {
    expect(priceBookVersionHref('abc')).toBe('/admin/billing/price-book/abc');
  });
});

describe('readWireContent', () => {
  it('returns valid content in its canonical stored form', () => {
    expect(readWireContent(fullContent())).toEqual(fullContent());
  });

  it.each([
    ['null', null],
    ['a string', 'content'],
    ['an empty object', {}],
    ['an amount that is a float', { ...fullContent(), microsPerUsd: { unit: 12.5 } }],
    ['an unknown key', { ...fullContent(), extra: 1 }],
    ['a default tier that is not a tier', { ...fullContent(), defaultTier: 'nope' }],
  ])('returns null for %s', (_label, junk) => {
    expect(readWireContent(junk)).toBeNull();
  });
});

describe('problemsIn', () => {
  it('reads the errors a validation refusal names', () => {
    expect(
      problemsIn({ errors: [{ path: 'content.tiers', message: 'Needs one' }], other: 1 })
    ).toEqual([{ path: 'content.tiers', message: 'Needs one' }]);
  });

  it.each([undefined, null, 'x', {}, { errors: 'x' }, { errors: [{ path: 1, message: 'x' }] }])(
    'returns none for %j',
    (details) => {
      expect(problemsIn(details)).toEqual([]);
    }
  );
});

describe('balanceKeysOf and keyName', () => {
  it('holds a unit balance under unit and a money balance in each currency', () => {
    expect(balanceKeysOf(charging)).toEqual(['unit']);
    expect(balanceKeysOf(chargingView({ way: 'prepaid_money', unit: null }))).toEqual([
      'gbp',
      'usd',
    ]);
  });

  it('names the unit by its plural and a currency by its code in capitals', () => {
    expect(keyName('unit', charging)).toBe('credits');
    expect(keyName('gbp', charging)).toBe('GBP');
    expect(keyName('unit', chargingView({ unit: null }))).toBe('unit');
  });
});

describe('formatters', () => {
  it('shows a unit amount in units, grouped, without trailing zeros', () => {
    expect(formatBalance('12500000', 'unit', charging)).toBe('12.5 credits');
    expect(formatBalance('1234567000000', 'unit', charging)).toBe('1,234,567 credits');
  });

  it('shows a money amount with its currency decimals', () => {
    expect(formatBalance('40000000', 'gbp', charging)).toBe('40.00 GBP');
    expect(formatBalance('500000000', 'jpy', charging)).toBe('500 JPY');
  });

  it('shows a price in minor units as major units', () => {
    expect(formatPrice('4000', 'gbp')).toBe('40.00 GBP');
    expect(formatPrice('123456', 'usd')).toBe('1,234.56 USD');
    expect(formatPrice('500', 'jpy')).toBe('500 JPY');
  });

  it('treats a key that is not a currency as having two decimals, never throwing', () => {
    expect(priceDecimals('gbp')).toBe(2);
    expect(priceDecimals('jpy')).toBe(0);
    expect(priceDecimals('not_a_currency')).toBe(2);
    expect(formatPrice('4000', 'not_a_currency')).toBe('40.00 NOT_A_CURRENCY');
  });

  it('shows basis points as a percentage, from a number or its text', () => {
    expect(formatPercent(2200)).toBe('22%');
    expect(formatPercent('1250')).toBe('12.5%');
    expect(formatPercent(0)).toBe('0%');
    // Not whole basis points: shown as given, never rounded.
    expect(formatPercent(12.5)).toBe('12.5');
    expect(formatPercent('abc')).toBe('abc');
  });
});

describe('changeLabels', () => {
  it('reads tier and pack labels from both versions, the newer winning', () => {
    const before = fullContent();
    const after = fullContent();
    after.tiers[0].label = 'Standard plus';
    after.tiers.push({ key: 'extra', label: 'Extra', markupBps: 1 });

    const labels = changeLabels(before, after);

    expect(labels.tierLabels).toEqual({
      standard: 'Standard plus',
      partner: 'Partner',
      extra: 'Extra',
    });
    expect(labels.packLabels).toEqual({ starter: 'Starter' });
  });

  it('keeps a removed item named, and works with no version before', () => {
    const before = fullContent();
    const after = fullContent();
    after.tiers = [];

    expect(changeLabels(before, after).tierLabels).toEqual({
      standard: 'Standard',
      partner: 'Partner',
    });
    expect(changeLabels(null, after).tierLabels).toEqual({});
  });
});

describe('describeChange', () => {
  it('says a tier markup in a line', () => {
    const line = describeChange(
      change({
        section: 'tiers',
        item: 'partner',
        field: 'markupBps',
        before: '2000',
        after: '2200',
      }),
      ctx()
    );

    expect(line).toBe('Partner tier, markup: 20% becomes 22%');
  });

  it('says a tier renamed', () => {
    const line = describeChange(
      change({
        section: 'tiers',
        item: 'standard',
        field: 'label',
        before: 'Std',
        after: 'Standard',
      }),
      ctx()
    );

    expect(line).toBe('Standard tier, name: Std becomes Standard');
  });

  it('says a whole pack added or removed with no value', () => {
    expect(
      describeChange(
        change({ section: 'packs', item: 'trial', kind: 'added', after: 'trial' }),
        ctx()
      )
    ).toBe('New: Pack Trial');
    expect(
      describeChange(
        change({ section: 'tiers', item: 'partner', kind: 'removed', before: 'partner' }),
        ctx()
      )
    ).toBe('Removed: Partner tier');
  });

  it('falls back to the key when an item has no label', () => {
    expect(
      describeChange(
        change({ section: 'tiers', item: 'ghost', kind: 'added', after: 'ghost' }),
        ctx()
      )
    ).toBe('New: ghost tier');
  });

  it('says a currency added to a pack as new, and one removed as removed', () => {
    const added = change({
      section: 'packs',
      item: 'starter',
      field: 'prices.usd',
      kind: 'added',
      before: null,
      after: '',
    });
    const removed = { ...added, kind: 'removed' as const, before: '', after: null };

    expect(describeChange(added, ctx())).toBe('New: Pack Starter, price in USD');
    expect(describeChange(removed, ctx())).toBe('Removed: Pack Starter, price in USD');
  });

  it('shows none for a value that was not there, even when the change is not whole', () => {
    const line = describeChange(
      change({
        section: 'conversion',
        item: 'unit',
        kind: 'added',
        before: null,
        after: '12500000',
      }),
      ctx()
    );

    expect(line).toBe('credits per US dollar: none becomes 12.5 credits per US dollar of AI cost');
  });

  it('says a token rate in the balance it is in', () => {
    const line = describeChange(
      change({
        section: 'tokenRates',
        item: 'claude-sonnet-5-5',
        field: 'unit.input',
        before: '3000000',
        after: '4500000',
      }),
      ctx()
    );

    expect(line).toBe('claude-sonnet-5-5, Tokens in: 3 credits becomes 4.5 credits');
  });

  it('says a pack price, amount, tax and expiry in words', () => {
    const pack = (field: string, before: string, after: string) =>
      describeChange(change({ section: 'packs', item: 'starter', field, before, after }), ctx());

    expect(pack('prices.gbp.priceMinor', '4000', '4500')).toBe(
      'Pack Starter, GBP, Price: 40.00 GBP becomes 45.00 GBP'
    );
    expect(pack('prices.gbp.micros', '1000000000', '2000000000')).toBe(
      'Pack Starter, GBP, amount added: 1,000 credits becomes 2,000 credits'
    );
    expect(pack('prices.gbp.taxInclusive', 'true', 'false')).toBe(
      'Pack Starter, GBP, Price includes tax: yes becomes no'
    );
    expect(pack('prices.gbp.taxAt', 'purchase', 'spend')).toBe(
      'Pack Starter, GBP, Tax is charged: When the pack is bought becomes When the credits are spent'
    );
    expect(pack('expiresAfterDays', '30', '60')).toBe(
      'Pack Starter, Expire after (days): 30 days becomes 60 days'
    );
  });

  it('says a plan allowance, a unit value, the own-key fee and the fallback', () => {
    expect(
      describeChange(
        change({
          section: 'planAllowances',
          item: 'pro',
          field: 'unit',
          before: '100000000',
          after: '200000000',
        }),
        ctx()
      )
    ).toBe('Pro plan, credits each period: 100 credits becomes 200 credits');
    expect(
      describeChange(
        change({ section: 'unitValue', item: 'gbp', before: '10000', after: '12000' }),
        ctx()
      )
    ).toBe('One credit in GBP: 0.01 GBP becomes 0.012 GBP');
    expect(
      describeChange(change({ section: 'ownKeyFee', before: '500', after: '750' }), ctx())
    ).toBe('Fee on own AI keys: 5% becomes 7.5%');
    expect(
      describeChange(change({ section: 'fallback', before: '4000', after: null }), ctx())
    ).toBe('A model with no rate: 40% becomes refused');
    expect(
      describeChange(
        change({ section: 'defaultTier', before: 'standard', after: 'partner' }),
        ctx()
      )
    ).toBe('Default tier: standard becomes partner');
  });
});

describe('formatChangeValue and describeChangePlace', () => {
  it('says no value as none, or as refused for the fallback', () => {
    expect(formatChangeValue(change({ section: 'tiers' }), null, ctx())).toBe('none');
    expect(formatChangeValue(change({ section: 'fallback' }), null, ctx())).toBe('refused');
  });

  it('shows a plan the app no longer sells by its key', () => {
    expect(
      describeChangePlace(
        change({ section: 'planAllowances', item: 'legacy', field: 'unit' }),
        ctx()
      )
    ).toBe('legacy plan, credits each period');
    expect(describeChangePlace(change({ section: 'planAllowances', item: 'legacy' }), ctx())).toBe(
      'legacy plan allowance'
    );
  });

  it('names a model whole, in a balance, or in a rate', () => {
    const at = (field: string | null) =>
      describeChangePlace(change({ section: 'tokenRates', item: 'm-1', field }), ctx());

    expect(at(null)).toBe('m-1');
    expect(at('gbp')).toBe('m-1, GBP');
    expect(at('gbp.cacheWrite')).toBe('m-1, Cache write');
  });

  it('names a pack whole, by field, and by price', () => {
    const at = (field: string | null) =>
      describeChangePlace(change({ section: 'packs', item: 'starter', field }), ctx());

    expect(at(null)).toBe('Pack Starter');
    expect(at('priceLookupKey')).toBe('Pack Starter, Price reference at the payment provider');
    expect(at('prices.usd')).toBe('Pack Starter, price in USD');
  });
});

describe('describeProblemPath', () => {
  const content = fullContent();
  const describe_ = (path: string, c = content, ch = charging) =>
    describeProblemPath(path, c, ch, t);

  it('names the pack at a position by its label', () => {
    expect(describe_('packs.0.priceLookupKey')).toBe(
      'Pack Starter, Price reference at the payment provider'
    );
    expect(describe_('packs.0.prices.gbp.priceMinor')).toBe('Pack Starter, GBP, Price');
    expect(describe_('packs.0.prices.gbp')).toBe('Pack Starter, price in GBP');
    expect(describe_('packs.0')).toBe('Pack Starter');
  });

  it('strips a leading content. prefix', () => {
    expect(describe_('content.packs.0.priceLookupKey')).toBe(describe_('packs.0.priceLookupKey'));
  });

  it('names the publish form fields in words', () => {
    expect(describe_('effectiveFrom')).toBe('Takes effect');
    expect(describe_('note')).toBe('Note');
  });

  it('names the tier at a position, by field', () => {
    expect(describe_('tiers.1.markupBps')).toBe('Partner tier, markup');
    expect(describe_('tiers.1.label')).toBe('Partner tier, name');
    expect(describe_('tiers.1.key')).toBe('Partner tier, key');
    expect(describe_('tiers.1')).toBe('Partner tier');
    expect(describe_('tiers')).toBe('Tiers');
    // A position the content does not have names the section.
    expect(describe_('tiers.9.markupBps')).toBe('Tiers');
  });

  it('names a pack position the content does not have by the section', () => {
    expect(describe_('packs.7.key')).toBe('Packs');
    expect(describe_('packs.0.priceLookupKey', null as never)).toBe('Packs');
  });

  it('names the other sections', () => {
    expect(describe_('microsPerUsd.unit')).toBe('credits per US dollar');
    expect(describe_('microsPerUsd')).toBe('What a US dollar of AI cost is charged as');
    expect(describe_('unitValue.gbp')).toBe('One credit in GBP');
    expect(describe_('unitValue')).toBe('What a unit is shown as');
    expect(describe_('defaultTier')).toBe('Default tier');
    expect(describe_('ownKeyFeeBps')).toBe('Fee on own AI keys');
    expect(describe_('fallbackMarkupBps')).toBe('A model with no rate');
    expect(describe_('tokenRates')).toBe('Token rates');
    expect(describe_('tokenRates.m-1')).toBe('m-1');
    expect(describe_('tokenRates.m-1.unit.input')).toBe('m-1, Tokens in');
    expect(describe_('planAllowances')).toBe('Included with a plan');
    expect(describe_('planAllowances.pro')).toBe('Pro plan allowance');
    expect(describe_('planAllowances.pro.unit')).toBe('Pro plan, credits each period');
    expect(describe_('planAllowances.ghost')).toBe('ghost plan allowance');
  });

  it('leaves a path it does not know as it is', () => {
    expect(describe_('something.else')).toBe('something.else');
  });
});

describe('namedRefusal', () => {
  const describe_ = (path: string) => describeProblemPath(path, fullContent(), charging, t);

  it('says each field a validation refusal names, keeping its code, status and message', () => {
    const err = new APIClientError('Validation failed', 'VALIDATION_ERROR', 400, {
      errors: [
        { path: 'content.packs.0.priceLookupKey', message: 'Two packs have lookup key "x"' },
        { path: 'effectiveFrom', message: 'Must be after version 5 starts' },
        { path: '', message: 'Something general' },
      ],
    });

    const named = namedRefusal(err, describe_);

    expect(named).toBeInstanceOf(APIClientError);
    expect(named).not.toBe(err);
    const refusal = named as APIClientError;
    expect(refusal.code).toBe('VALIDATION_ERROR');
    expect(refusal.status).toBe(400);
    expect(refusal.message).toBe('Validation failed');
    expect(refusal.details?.errors).toEqual([
      {
        path: 'content.packs.0.priceLookupKey',
        message:
          'Pack Starter, Price reference at the payment provider: Two packs have lookup key "x"',
      },
      { path: 'effectiveFrom', message: 'Takes effect: Must be after version 5 starts' },
      { path: '', message: 'Something general' },
    ]);
  });

  it('drops an entry that is not an object and reads a missing message as empty', () => {
    const err = new APIClientError('Validation failed', 'VALIDATION_ERROR', 400, {
      errors: [null, 'text', { path: 'note' }, { message: 'No path' }],
    });

    const refusal = namedRefusal(err, describe_) as APIClientError;

    expect(refusal.details?.errors).toEqual([
      { path: 'note', message: 'Note: ' },
      { path: '', message: 'No path' },
    ]);
  });

  it('leaves a refusal that is not a validation error untouched', () => {
    const other = new APIClientError('Conflict', 'CONFLICT', 409, {
      errors: [{ path: 'note', message: 'x' }],
    });
    const plain = new Error('boom');

    expect(namedRefusal(other, describe_)).toBe(other);
    expect(namedRefusal(plain, describe_)).toBe(plain);
    expect(namedRefusal('text', describe_)).toBe('text');
  });

  it('leaves a validation error with no list of errors untouched', () => {
    const noDetails = new APIClientError('Validation failed', 'VALIDATION_ERROR', 400);
    const notList = new APIClientError('Validation failed', 'VALIDATION_ERROR', 400, {
      errors: 'x',
    });

    expect(namedRefusal(noDetails, describe_)).toBe(noDetails);
    expect(namedRefusal(notList, describe_)).toBe(notList);
  });
});

describe('review round 1: dotted model ids, and a value set where there was none', () => {
  const dotted = () => {
    const content = fullContent();
    content.tokenRates = { 'gpt-4.1': { unit: { input: '1', output: '2' } } };
    return content;
  };

  it('names a dotted model whole, with its rate, from the content', () => {
    expect(describeProblemPath('tokenRates.gpt-4.1.unit.output', dotted(), charging, t)).toBe(
      'gpt-4.1, Tokens out'
    );
  });

  it('names a dotted model and a balance key publishing refused', () => {
    expect(describeProblemPath('tokenRates.gpt-4.1.unit', dotted(), charging, t)).toBe(
      'gpt-4.1, credits'
    );
  });

  it('reads a trailing rate part from the end when the content lacks the model', () => {
    expect(describeProblemPath('content.tokenRates.gpt-4.1.unit.input', null, charging, t)).toBe(
      'gpt-4.1, Tokens in'
    );
  });

  it('treats a whole item added as new, and a value set where there was none as a change', () => {
    expect(
      isWholeItem(
        change({
          section: 'packs',
          item: 'trial',
          field: null,
          kind: 'added',
          before: null,
          after: 'trial',
        })
      )
    ).toBe(true);
    const fallback = change({
      section: 'fallback',
      item: null,
      field: null,
      kind: 'added',
      before: null,
      after: '2000',
    });
    expect(isWholeItem(fallback)).toBe(false);
    expect(formatChangeValue(fallback, fallback.before, ctx())).toBe('refused');
  });

  it('words a pack that used to never expire as never', () => {
    const expiry = change({
      section: 'packs',
      item: 'starter',
      field: 'expiresAfterDays',
      kind: 'added',
      before: null,
      after: '30',
    });
    expect(formatChangeValue(expiry, null, ctx())).toBe('Never');
  });
});
