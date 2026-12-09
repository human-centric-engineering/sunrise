/**
 * The draft editor's values and what they stand for (§144 t-1223): stored
 * content to the form's typed amounts and back by string arithmetic, the
 * sections the app does not use passing through, and the form's own checks.
 *
 * @see components/admin/billing/price-book/editor-values.ts
 */

import { describe, it, expect } from 'vitest';

import {
  allowancePlanKeys,
  contentToValues,
  editorSchema,
  emptyPack,
  sectionsFor,
  valuesToContent,
  type EditorErrorKey,
  type EditorValues,
} from '@/components/admin/billing/price-book/editor-values';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';

const schema = editorSchema((key: EditorErrorKey) => `E:${key}`);

/** The issues the schema reports for values, as `path => message`. */
function issuesOf(values: EditorValues): Record<string, string> {
  const result = schema.safeParse(values);
  if (result.success) return {};
  return Object.fromEntries(result.error.issues.map((i) => [i.path.join('.'), i.message]));
}

function baseValues(): EditorValues {
  return contentToValues(fullContent(), chargingView());
}

describe('contentToValues', () => {
  it('shows each stored amount in the unit a person reads', () => {
    const values = baseValues();

    expect(values.conversion).toEqual({ unit: '12.5' });
    // 10,000 micros of money is one pence.
    expect(values.unitValue).toEqual({ gbp: '0.01', usd: '0.012' });
    expect(values.tiers).toEqual([
      { key: 'standard', label: 'Standard', markup: '20' },
      { key: 'partner', label: 'Partner', markup: '12.5' },
    ]);
    expect(values.defaultTier).toBe('standard');
    expect(values.ownKeyFee).toBe('5');
    expect(values.tokenRates).toEqual([
      {
        model: 'claude-sonnet-5-5',
        balanceKey: 'unit',
        input: '3',
        output: '15',
        cacheRead: '0.3',
        cacheWrite: '3.75',
      },
    ]);
    expect(values.fallback).toBe('charge');
    expect(values.fallbackMarkup).toBe('40');
    expect(values.packs[0]).toEqual({
      key: 'starter',
      label: 'Starter',
      priceLookupKey: 'starter_v1',
      expiresAfterDays: '365',
      prices: [
        { currency: 'gbp', amount: '1000', price: '40', taxInclusive: true, taxAt: 'purchase' },
        { currency: 'usd', amount: '1000', price: '50', taxInclusive: false, taxAt: 'spend' },
      ],
    });
    expect(values.planAllowances).toEqual({ pro: { unit: '100' } });
  });

  it('leaves blank what the content does not hold', () => {
    const content = fullContent();
    content.microsPerUsd = {};
    content.unitValue = {};
    content.ownKeyFeeBps = null;
    content.fallbackMarkupBps = null;
    content.defaultTier = null;
    content.planAllowances = {};
    content.packs[0].expiresAfterDays = null;
    delete content.tokenRates['claude-sonnet-5-5'].unit.cacheRead;
    delete content.tokenRates['claude-sonnet-5-5'].unit.cacheWrite;

    const values = contentToValues(content, chargingView());

    expect(values.conversion).toEqual({ unit: '' });
    expect(values.unitValue).toEqual({ gbp: '', usd: '' });
    expect(values.ownKeyFee).toBe('');
    expect(values.fallback).toBe('refuse');
    expect(values.fallbackMarkup).toBe('');
    expect(values.defaultTier).toBe('');
    expect(values.planAllowances).toEqual({ pro: { unit: '' } });
    expect(values.packs[0].expiresAfterDays).toBe('');
    expect(values.tokenRates[0]).toMatchObject({ cacheRead: '', cacheWrite: '' });
  });

  it('adds a blank row for each balance key a model has no rate in', () => {
    const content = fullContent();

    const values = contentToValues(content, chargingView({ way: 'prepaid_money' }));

    // Balances are money now: one row per currency, the stored rate for none of them.
    expect(values.tokenRates.map((r) => [r.balanceKey, r.input])).toEqual([
      ['gbp', ''],
      ['usd', ''],
      ['unit', '3'],
    ]);
  });

  it('keeps a currency a pack is priced in that the app no longer bills in', () => {
    const content = fullContent();
    content.packs[0].prices.jpy = {
      micros: '5000000',
      priceMinor: '500',
      taxInclusive: false,
      taxAt: 'purchase',
    };

    const values = contentToValues(content, chargingView());

    expect(values.packs[0].prices.map((p) => p.currency)).toEqual(['gbp', 'usd', 'jpy']);
    // Yen has no minor unit, so 500 is 500 yen.
    expect(values.packs[0].prices[2].price).toBe('500');
  });

  it('lists a plan the content allows that the app no longer sells', () => {
    const content = fullContent();
    content.planAllowances.legacy = { unit: '5000000' };

    expect(allowancePlanKeys(content, chargingView())).toEqual(['pro', 'legacy']);
    expect(contentToValues(content, chargingView()).planAllowances.legacy).toEqual({ unit: '5' });
  });
});

describe('valuesToContent', () => {
  it('round-trips full content unchanged', () => {
    const content = fullContent();
    const charging = chargingView();

    const back = valuesToContent(contentToValues(content, charging), content, charging);

    expect(back).toEqual(content);
  });

  it('round-trips through the form schema too', () => {
    const content = fullContent();
    const charging = chargingView();
    const parsed = schema.parse(contentToValues(content, charging));

    expect(valuesToContent(parsed, content, charging)).toEqual(content);
  });

  it('keeps every digit of an 18-digit amount', () => {
    const content = fullContent();
    const charging = chargingView();
    content.planAllowances.pro.unit = '123456789012345678';
    content.microsPerUsd.unit = '999999999999999999';
    content.packs[0].prices.gbp.priceMinor = '987654321098765432';

    const values = contentToValues(content, charging);

    expect(values.planAllowances.pro.unit).toBe('123456789012.345678');
    expect(values.conversion.unit).toBe('999999999999.999999');
    const back = valuesToContent(values, content, charging);
    expect(back.planAllowances.pro.unit).toBe('123456789012345678');
    expect(back.microsPerUsd.unit).toBe('999999999999999999');
    expect(back.packs[0].prices.gbp.priceMinor).toBe('987654321098765432');
  });

  it('writes typed amounts as decimal strings of whole micros', () => {
    const charging = chargingView();
    const values = baseValues();
    values.conversion.unit = '12.5';
    values.tiers[1].markup = '22';
    values.packs[0].prices[0].price = '40.5';

    const content = valuesToContent(values, fullContent(), charging);

    expect(content.microsPerUsd.unit).toBe('12500000');
    expect(content.tiers[1].markupBps).toBe(2200);
    expect(content.packs[0].prices.gbp.priceMinor).toBe('4050');
  });

  it('deletes the key of a blank conversion or unit value', () => {
    const charging = chargingView();
    const values = baseValues();
    values.conversion.unit = '';
    values.unitValue.gbp = '  ';

    const content = valuesToContent(values, fullContent(), charging);

    expect(content.microsPerUsd).toEqual({});
    expect(content.unitValue).toEqual({ usd: '12000' });
  });

  it('drops a pack price row with neither amount nor price typed', () => {
    const charging = chargingView();
    const values = baseValues();
    values.packs[0].prices[1] = { ...values.packs[0].prices[1], amount: '', price: '' };

    const content = valuesToContent(values, fullContent(), charging);

    expect(Object.keys(content.packs[0].prices)).toEqual(['gbp']);
  });

  it('maps fallback refuse to null and charge 40 to 4000 basis points', () => {
    const charging = chargingView();
    const refuse = baseValues();
    refuse.fallback = 'refuse';
    refuse.fallbackMarkup = '40'; // typed but ignored: refuse wins
    const charge = baseValues();
    charge.fallback = 'charge';
    charge.fallbackMarkup = '40';

    expect(valuesToContent(refuse, fullContent(), charging).fallbackMarkupBps).toBeNull();
    expect(valuesToContent(charge, fullContent(), charging).fallbackMarkupBps).toBe(4000);
  });

  it('maps a blank own-key fee to null and a typed one to basis points', () => {
    const charging = chargingView();
    const blank = baseValues();
    blank.ownKeyFee = '';
    const typed = baseValues();
    typed.ownKeyFee = '7.5';

    expect(valuesToContent(blank, fullContent(), charging).ownKeyFeeBps).toBeNull();
    expect(valuesToContent(typed, fullContent(), charging).ownKeyFeeBps).toBe(750);
  });

  it('turns no default tier into null and trims keys, labels and lookup keys', () => {
    const charging = chargingView();
    const values = baseValues();
    values.defaultTier = '';
    values.tiers[0] = { key: ' gold ', label: '  Gold  ', markup: '5' };
    values.packs[0].key = ' big ';
    values.packs[0].priceLookupKey = ' big_v1 ';
    values.packs[0].expiresAfterDays = '';

    const content = valuesToContent(values, fullContent(), charging);

    expect(content.defaultTier).toBeNull();
    expect(content.tiers[0]).toEqual({ key: 'gold', label: 'Gold', markupBps: 500 });
    expect(content.packs[0]).toMatchObject({
      key: 'big',
      priceLookupKey: 'big_v1',
      expiresAfterDays: null,
    });
  });

  it('keeps a default tier that is still a tier and nulls one that is removed or renamed', () => {
    const charging = chargingView();
    const kept = baseValues();
    const removed = baseValues();
    removed.tiers = removed.tiers.filter((tier) => tier.key !== 'standard');
    const renamed = baseValues();
    renamed.tiers[0].key = 'basic';

    expect(valuesToContent(kept, fullContent(), charging).defaultTier).toBe('standard');
    expect(valuesToContent(removed, fullContent(), charging).defaultTier).toBeNull();
    expect(valuesToContent(renamed, fullContent(), charging).defaultTier).toBeNull();
  });

  it('writes the days a pack lasts as a number', () => {
    const values = baseValues();
    values.packs[0].expiresAfterDays = '30';

    expect(valuesToContent(values, fullContent(), chargingView()).packs[0].expiresAfterDays).toBe(
      30
    );
  });

  it('drops a token rate row with no model or only half a rate, and merges a model across balance keys', () => {
    const charging = chargingView({ way: 'prepaid_money' });
    const values = baseValues();
    values.tokenRates = [
      { model: 'm-a', balanceKey: 'gbp', input: '1', output: '2', cacheRead: '', cacheWrite: '' },
      {
        model: ' m-a ',
        balanceKey: 'usd',
        input: '1.5',
        output: '2.5',
        cacheRead: '0.1',
        cacheWrite: '',
      },
      { model: 'm-b', balanceKey: 'gbp', input: '1', output: '', cacheRead: '', cacheWrite: '' },
      { model: '', balanceKey: 'gbp', input: '1', output: '2', cacheRead: '', cacheWrite: '' },
    ];

    const content = valuesToContent(values, fullContent(), charging);

    expect(content.tokenRates).toEqual({
      'm-a': {
        gbp: { input: '1000000', output: '2000000' },
        usd: { input: '1500000', output: '2500000', cacheRead: '100000' },
      },
    });
  });

  it('drops a plan whose allowances are all blank', () => {
    const values = baseValues();
    values.planAllowances = { pro: { unit: '' }, team: { unit: '2.5' } };

    expect(valuesToContent(values, fullContent(), chargingView()).planAllowances).toEqual({
      team: { unit: '2500000' },
    });
  });

  describe('a section the app does not use', () => {
    it('clears token rates and the fallback under cost plus markup, which publishing refuses them under', () => {
      const charging = chargingView({ rule: 'cost_plus_markup' });
      const original = fullContent();
      const values = contentToValues(original, charging);

      const content = valuesToContent(values, original, charging);

      expect(Object.keys(original.tokenRates).length).toBeGreaterThan(0);
      expect(content.tokenRates).toEqual({});
      expect(content.fallbackMarkupBps).toBeNull();
    });

    it("keeps token rates and the fallback under an app's own rule, which may read them", () => {
      const charging = chargingView({ rule: 'per_document' });
      const original = fullContent();
      const values = contentToValues(original, charging);

      const content = valuesToContent(values, original, charging);

      expect(content.tokenRates).toEqual(original.tokenRates);
      expect(content.fallbackMarkupBps).toBe(original.fallbackMarkupBps);
    });

    it('clears packs, allowances, unit values and conversions publishing refuses under postpaid', () => {
      const charging = chargingView({
        way: 'postpaid',
        unit: null,
        currencies: ['usd'],
        rule: 'cost_plus_markup',
      });
      const original = fullContent();
      const values = contentToValues(original, charging);
      values.conversion = { usd: '1' };

      const content = valuesToContent(values, original, charging);

      expect(content.packs).toEqual([]);
      expect(content.planAllowances).toEqual({});
      expect(content.unitValue).toEqual({});
      // Only the app's currencies are conversions publishing accepts here.
      expect(Object.keys(content.microsPerUsd)).toEqual(['usd']);
      // What it does show is still written: a dollar of cost is charged as 1 USD.
      expect(content.microsPerUsd.usd).toBe('1000000');
    });

    it('clears the own-key fee when the app charges none', () => {
      const charging = chargingView({ ownKeyFee: false });
      const original = fullContent();
      expect(original.ownKeyFeeBps).not.toBeNull();
      const values = contentToValues(original, charging);

      expect(valuesToContent(values, original, charging).ownKeyFeeBps).toBeNull();
    });
  });
});

describe('sectionsFor', () => {
  it('shows each section only for the ways that use it', () => {
    expect(sectionsFor(chargingView())).toEqual({
      unitValue: true,
      ownKeyFee: true,
      tokenRates: true,
      packs: true,
      planAllowances: true,
    });
    expect(
      sectionsFor(chargingView({ way: 'prepaid_money', unit: null, ownKeyFee: false }))
    ).toEqual({
      unitValue: false,
      ownKeyFee: false,
      tokenRates: true,
      packs: true,
      planAllowances: true,
    });
    expect(
      sectionsFor(chargingView({ way: 'postpaid', unit: null, rule: 'cost_plus_markup' }))
    ).toEqual({
      unitValue: false,
      ownKeyFee: true,
      tokenRates: false,
      packs: false,
      planAllowances: false,
    });
  });
});

describe('emptyPack', () => {
  it('is blank, priced in each of the app currencies', () => {
    expect(emptyPack(chargingView())).toEqual({
      key: '',
      label: '',
      priceLookupKey: '',
      expiresAfterDays: '',
      prices: [
        { currency: 'gbp', amount: '', price: '', taxInclusive: false, taxAt: 'purchase' },
        { currency: 'usd', amount: '', price: '', taxInclusive: false, taxAt: 'purchase' },
      ],
    });
  });
});

describe('editorSchema', () => {
  it('accepts the values of full content', () => {
    expect(issuesOf(baseValues())).toEqual({});
  });

  it('accepts a blank where the field is optional', () => {
    const values = baseValues();
    values.conversion.unit = '';
    values.unitValue.gbp = '';
    values.ownKeyFee = '';
    values.tokenRates[0].cacheRead = '';
    values.tokenRates[0].cacheWrite = '';
    values.packs[0].expiresAfterDays = '';
    values.packs[0].prices[1] = { ...values.packs[0].prices[1], amount: '', price: '' };
    values.planAllowances.pro.unit = '';
    values.fallback = 'refuse';
    values.fallbackMarkup = '';

    expect(issuesOf(values)).toEqual({});
  });

  it.each(['abc', '1,5', '-1', '1e3', '1.2.3', '.5', '1.1234567'])(
    'rejects %j as a conversion',
    (typed) => {
      const values = baseValues();
      values.conversion.unit = typed;

      expect(issuesOf(values)['conversion.unit']).toBe('E:number');
    }
  );

  it('rejects an amount over 18 digits once scaled', () => {
    const values = baseValues();
    values.conversion.unit = '1000000000000'; // 13 digits + 6 places = 19

    expect(issuesOf(values)['conversion.unit']).toBe('E:number');
    values.conversion.unit = '999999999999.999999'; // exactly 18
    expect(issuesOf(values)['conversion.unit']).toBeUndefined();
  });

  it('rejects a conversion of zero but accepts a zero cache rate', () => {
    const values = baseValues();
    values.conversion.unit = '0';
    values.tokenRates[0].cacheRead = '0';

    const issues = issuesOf(values);

    expect(issues['conversion.unit']).toBe('E:aboveZero');
    expect(issues['tokenRates.0.cacheRead']).toBeUndefined();
  });

  it('requires a token rate in and out', () => {
    const values = baseValues();
    values.tokenRates[0].input = '';
    values.tokenRates[0].output = '';

    const issues = issuesOf(values);

    expect(issues['tokenRates.0.input']).toBe('E:number');
    expect(issues['tokenRates.0.output']).toBe('E:number');
  });

  it('rejects a bad model id', () => {
    const values = baseValues();
    values.tokenRates[0].model = 'not a model';

    expect(issuesOf(values)['tokenRates.0.model']).toBe('E:model');
  });

  it('rejects a price with more decimals than its currency has', () => {
    const values = baseValues();
    values.packs[0].prices[0].price = '40.001'; // gbp has 2

    expect(issuesOf(values)['packs.0.prices.0.price']).toBe('E:priceDecimals');
  });

  it('takes no decimals in a price in a currency with none', () => {
    const values = baseValues();
    values.packs[0].prices = [
      { currency: 'jpy', amount: '10', price: '500.5', taxInclusive: false, taxAt: 'purchase' },
    ];
    expect(issuesOf(values)['packs.0.prices.0.price']).toBe('E:priceDecimals');

    values.packs[0].prices[0].price = '500';
    expect(issuesOf(values)).toEqual({});
  });

  it('rejects a price of zero', () => {
    const values = baseValues();
    values.packs[0].prices[0].price = '0.00';

    expect(issuesOf(values)['packs.0.prices.0.price']).toBe('E:aboveZero');
  });

  it('requires a pack price and its amount together', () => {
    const noAmount = baseValues();
    noAmount.packs[0].prices[0].amount = '';
    const noPrice = baseValues();
    noPrice.packs[0].prices[0].price = '';

    expect(issuesOf(noAmount)['packs.0.prices.0.amount']).toBe('E:bothOrNeither');
    expect(issuesOf(noPrice)['packs.0.prices.0.price']).toBe('E:bothOrNeither');
  });

  it('rejects a pack amount of zero', () => {
    const values = baseValues();
    values.packs[0].prices[0].amount = '0';

    expect(issuesOf(values)['packs.0.prices.0.amount']).toBe('E:aboveZero');
  });

  it('rejects a percentage above 1000', () => {
    const values = baseValues();
    values.tiers[0].markup = '1000.01';
    values.ownKeyFee = '1001';

    const issues = issuesOf(values);

    expect(issues['tiers.0.markup']).toBe('E:percent');
    expect(issues.ownKeyFee).toBe('E:percent');
  });

  it('accepts exactly 1000 percent and rejects a third decimal place', () => {
    const values = baseValues();
    values.tiers[0].markup = '1000';
    values.tiers[1].markup = '12.345';

    const issues = issuesOf(values);

    expect(issues['tiers.0.markup']).toBeUndefined();
    expect(issues['tiers.1.markup']).toBe('E:percent');
  });

  it('requires a tier markup', () => {
    const values = baseValues();
    values.tiers[0].markup = '';

    expect(issuesOf(values)['tiers.0.markup']).toBe('E:percent');
  });

  it('rejects bad tier and pack keys, labels, lookup keys and days', () => {
    const values = baseValues();
    values.tiers[0].key = 'Bad Key';
    values.tiers[0].label = '   ';
    values.packs[0].key = '1abc';
    values.packs[0].label = 'x'.repeat(101);
    values.packs[0].priceLookupKey = 'has space';

    const issues = issuesOf(values);

    expect(issues['tiers.0.key']).toBe('E:key');
    expect(issues['tiers.0.label']).toBe('E:label');
    expect(issues['packs.0.key']).toBe('E:key');
    expect(issues['packs.0.label']).toBe('E:label');
    expect(issues['packs.0.priceLookupKey']).toBe('E:lookupKey');
  });

  it.each(['0', '3651', '1.5', '-3', 'abc', '12345'])('rejects %j days', (days) => {
    const values = baseValues();
    values.packs[0].expiresAfterDays = days;

    expect(issuesOf(values)['packs.0.expiresAfterDays']).toBe('E:days');
  });

  it.each(['1', '3650'])('accepts %j days', (days) => {
    const values = baseValues();
    values.packs[0].expiresAfterDays = days;

    expect(issuesOf(values)['packs.0.expiresAfterDays']).toBeUndefined();
  });

  it('requires a markup when an unrated model is charged', () => {
    const blank = baseValues();
    blank.fallback = 'charge';
    blank.fallbackMarkup = '';
    const junk = baseValues();
    junk.fallback = 'charge';
    junk.fallbackMarkup = 'lots';
    const tooHigh = baseValues();
    tooHigh.fallback = 'charge';
    tooHigh.fallbackMarkup = '1001';

    expect(issuesOf(blank).fallbackMarkup).toBe('E:needsMarkup');
    expect(issuesOf(junk).fallbackMarkup).toBe('E:needsMarkup');
    expect(issuesOf(tooHigh).fallbackMarkup).toBe('E:needsMarkup');
  });

  it('does not check the markup when unrated models are refused', () => {
    const values = baseValues();
    values.fallback = 'refuse';
    values.fallbackMarkup = 'lots';

    expect(issuesOf(values)).toEqual({});
  });

  it('checks plan allowances as positive amounts', () => {
    const values = baseValues();
    values.planAllowances.pro.unit = '0';

    expect(issuesOf(values)['planAllowances.pro.unit']).toBe('E:aboveZero');
  });
});

describe('token rates hidden from the form', () => {
  it('builds no rows when the app does not price by token rates, so a draft with rates still saves', () => {
    const content = fullContent();
    // A rate in a balance key the money app has, with the other key blank:
    // shown, this would be a blank row whose rates are required.
    const charging = chargingView({ way: 'prepaid_money', rule: 'cost_plus_markup', unit: null });
    content.tokenRates = { 'claude-haiku-5-5': { gbp: { input: '1', output: '2' } } };

    const values = contentToValues(content, charging);

    expect(values.tokenRates).toEqual([]);
    expect(schema.safeParse(values).success).toBe(true);
    // Cost plus markup reads no token rates and publishing refuses them, so
    // saving clears them rather than leaving them where staff cannot reach.
    expect(valuesToContent(values, content, charging).tokenRates).toEqual({});
  });
});

describe('a model rated in some currencies only', () => {
  const charging = chargingView({ way: 'prepaid_money', unit: null, currencies: ['gbp', 'usd'] });

  it("leaves the other currency's blank row out, so the draft saves", () => {
    const content = fullContent();
    content.tokenRates = { 'gpt-4.1': { gbp: { input: '1000000', output: '2000000' } } };
    const values = contentToValues(content, charging);

    expect(values.tokenRates.map((row) => row.balanceKey)).toEqual(['gbp', 'usd']);
    expect(schema.safeParse(values).success).toBe(true);
    expect(valuesToContent(values, content, charging).tokenRates).toEqual(content.tokenRates);
  });

  it('refuses half a rate: tokens out typed with no tokens in', () => {
    const values = contentToValues(fullContent(), charging);
    values.tokenRates = [
      {
        model: 'gpt-4.1',
        balanceKey: 'usd',
        input: '',
        output: '2',
        cacheRead: '',
        cacheWrite: '',
      },
    ];

    expect(issuesOf(values)).toMatchObject({ 'tokenRates.0.input': 'E:number' });
  });
});

describe('review round 2', () => {
  it('drops a unit value in a currency the app no longer bills in', () => {
    const charging = chargingView();
    const original = fullContent();
    original.unitValue = { ...original.unitValue, eur: '90000' };
    const values = contentToValues(original, charging);

    const content = valuesToContent(values, original, charging);

    expect(content.unitValue.eur).toBeUndefined();
    expect(Object.keys(content.unitValue).sort()).toEqual([...charging.currencies].sort());
  });

  it('refuses a second row for the same model in the same currency, naming the later row', () => {
    const values = baseValues();
    const first = values.tokenRates[0];
    values.tokenRates = [first, { ...first, input: '5' }];

    expect(issuesOf(values)).toMatchObject({ 'tokenRates.1.model': 'E:duplicateModel' });
  });
});

describe('review round 3', () => {
  it('keeps a default tier whose key was typed with a stray space, trimmed', () => {
    const values = baseValues();
    values.tiers[0] = { ...values.tiers[0], key: `${values.tiers[0].key} ` };
    values.defaultTier = `${values.tiers[0].key}`;

    const content = valuesToContent(values, fullContent(), chargingView());

    expect(content.defaultTier).toBe(values.tiers[0].key.trim());
  });
});
