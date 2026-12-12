/**
 * Amounts of balance as words (§144 t-1219): exact from micros, in the
 * unit's names, with a sign on a change.
 */

import { describe, expect, it } from 'vitest';

import {
  balanceAmount,
  moneyAmount,
  signedBalanceAmount,
} from '@/components/admin/billing/prepaid/format';

const UNIT = { unit: { singular: 'credit', plural: 'credits' }, currency: null };
const UNIT_WITH_CURRENCY = { unit: { singular: 'credit', plural: 'credits' }, currency: 'gbp' };

describe('balanceAmount', () => {
  it('names the unit, singular for exactly one', () => {
    expect(balanceAmount('en-GB', '1240000000', UNIT)).toBe('1,240 credits');
    expect(balanceAmount('en-GB', '1000000', UNIT)).toBe('1 credit');
    expect(balanceAmount('en-GB', '1500000', UNIT)).toBe('1.5 credits');
  });

  it('counts exactly past 2^53', () => {
    expect(balanceAmount('en-GB', '9007199254740993000000', UNIT)).toBe(
      '9,007,199,254,740,993 credits'
    );
  });

  it('counts in the unit, never as money, when the org has a currency', () => {
    expect(balanceAmount('en-GB', '12500000', UNIT_WITH_CURRENCY)).toBe('12.5 credits');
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
