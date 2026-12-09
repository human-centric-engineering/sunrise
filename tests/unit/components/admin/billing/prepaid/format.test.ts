/**
 * Amounts of balance as words (§144 t-1219): exact from micros, in the
 * unit's names or the currency, with a sign on a change.
 */

import { describe, expect, it } from 'vitest';

import {
  balanceAmount,
  moneyAmount,
  signedBalanceAmount,
} from '@/components/admin/billing/prepaid/format';

const UNIT = { unit: { singular: 'credit', plural: 'credits' }, currency: null };
const MONEY = { unit: null, currency: 'gbp' };
const NEITHER = { unit: null, currency: null };

describe('balanceAmount', () => {
  it('names the unit, singular for exactly one', () => {
    expect(balanceAmount('en-GB', '1240000000', UNIT)).toBe('1,240 credits');
    expect(balanceAmount('en-GB', '1000000', UNIT)).toBe('1 credit');
    expect(balanceAmount('en-GB', '1500000', UNIT)).toBe('1.5 credits');
  });

  it('reads a money balance in its currency, exactly past 2^53', () => {
    expect(balanceAmount('en-GB', '12500000', MONEY)).toBe('£12.50');
    expect(balanceAmount('en-GB', '9007199254740993000000', MONEY)).toBe(
      '£9,007,199,254,740,993.00'
    );
  });

  it('falls back to a bare count with neither unit nor currency', () => {
    expect(balanceAmount('en-GB', '2500000', NEITHER)).toBe('2.5');
  });
});

describe('signedBalanceAmount', () => {
  it('puts a plus on an addition and a minus sign on a draw', () => {
    expect(signedBalanceAmount('en-GB', '500000000', UNIT)).toBe('+500 credits');
    expect(signedBalanceAmount('en-GB', '-3200000', UNIT)).toBe('−3.2 credits');
  });

  it('gives zero no sign', () => {
    expect(signedBalanceAmount('en-GB', '0', UNIT)).toBe('0 credits');
  });
});

describe('moneyAmount', () => {
  it('formats minor units in the currency', () => {
    expect(moneyAmount('en-GB', '9920', 'gbp')).toBe('£99.20');
  });

  it('answers the bare figure with no currency', () => {
    expect(moneyAmount('en-GB', '9920', null)).toBe('9920');
  });
});
