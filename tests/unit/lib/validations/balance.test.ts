/**
 * Unit Tests: lib/validations/balance.ts (§144 t-1216)
 *
 * Real schemas. Amounts travel as decimal strings and come out as bigint.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ZodType } from 'zod';

import { MAX_MOVEMENT_MICROS } from '@/lib/billing/balance/debit';
import {
  adjustBalanceSchema,
  balancePageQuerySchema,
  billingExportQuerySchema,
  grantBalanceSchema,
  offlinePurchaseSchema,
} from '@/lib/validations/balance';

/** The message of the first issue at `path`, or null when the input parses. */
function issueAt(schema: ZodType, input: unknown, path: string): string | null {
  const result = schema.safeParse(input);
  if (result.success) return null;
  return result.error.issues.find((i) => i.path.join('.') === path)?.message ?? '';
}

afterEach(() => {
  vi.useRealTimers();
});

describe('grantBalanceSchema', () => {
  const ok = { amountMicros: '5000000', reason: 'Goodwill' };

  it('parses the amount to a bigint and trims the reason', () => {
    const parsed = grantBalanceSchema.parse({ ...ok, reason: '  Goodwill  ' });

    expect(parsed.amountMicros).toBe(5_000_000n);
    expect(parsed.reason).toBe('Goodwill');
    expect(parsed.expiresAt).toBeUndefined();
  });

  it('accepts exactly the maximum and refuses one micro above it', () => {
    expect(
      grantBalanceSchema.parse({ ...ok, amountMicros: MAX_MOVEMENT_MICROS.toString() }).amountMicros
    ).toBe(MAX_MOVEMENT_MICROS);
    expect(
      issueAt(
        grantBalanceSchema,
        { ...ok, amountMicros: (MAX_MOVEMENT_MICROS + 1n).toString() },
        'amountMicros'
      )
    ).toContain(MAX_MOVEMENT_MICROS.toString());
  });

  it.each([
    ['zero', '0'],
    ['a negative', '-5'],
    ['a decimal', '1.5'],
    ['a leading zero', '05'],
    ['an empty string', ''],
    ['words', 'five'],
    ['more than 18 digits', '1000000000000000000'],
    ['a number, not a string', 5],
    ['a bigint', 5n],
  ])('refuses an amount that is %s', (_name, amountMicros) => {
    expect(grantBalanceSchema.safeParse({ ...ok, amountMicros }).success).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['over 500 characters', 'x'.repeat(501)],
  ])('refuses a reason that is %s', (_name, reason) => {
    expect(grantBalanceSchema.safeParse({ amountMicros: '1', reason }).success).toBe(false);
  });

  it('accepts a reason of exactly 500 characters', () => {
    expect(
      grantBalanceSchema.safeParse({ amountMicros: '1', reason: 'x'.repeat(500) }).success
    ).toBe(true);
  });

  it('refuses an unknown field', () => {
    expect(grantBalanceSchema.safeParse({ ...ok, currency: 'gbp' }).success).toBe(false);
  });

  describe('expiresAt', () => {
    it('parses a future ISO date to a Date', () => {
      const future = new Date(Date.now() + 86_400_000).toISOString();

      const parsed = grantBalanceSchema.parse({ ...ok, expiresAt: future });

      expect(parsed.expiresAt).toEqual(new Date(future));
    });

    it('accepts null for never', () => {
      expect(grantBalanceSchema.parse({ ...ok, expiresAt: null }).expiresAt).toBeNull();
    });

    it('refuses a date in the past', () => {
      const past = new Date(Date.now() - 1000).toISOString();

      expect(issueAt(grantBalanceSchema, { ...ok, expiresAt: past }, 'expiresAt')).toBe(
        'Must be in the future'
      );
    });

    it('refuses a date equal to now, and accepts one a millisecond later', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));

      expect(
        grantBalanceSchema.safeParse({ ...ok, expiresAt: '2026-12-07T00:00:00.000Z' }).success
      ).toBe(false);
      expect(
        grantBalanceSchema.safeParse({ ...ok, expiresAt: '2026-12-07T00:00:00.001Z' }).success
      ).toBe(true);
    });

    it('refuses a string that is not a date', () => {
      expect(grantBalanceSchema.safeParse({ ...ok, expiresAt: 'someday' }).success).toBe(false);
    });
  });
});

describe('adjustBalanceSchema', () => {
  it.each([
    ['up', '2000000', 2_000_000n],
    ['down', '-2000000', -2_000_000n],
  ])('parses an adjustment %s to a signed bigint', (_name, amountMicros, expected) => {
    expect(adjustBalanceSchema.parse({ amountMicros, reason: 'Fix' }).amountMicros).toBe(expected);
  });

  it('accepts exactly the maximum either way, and refuses one micro past it either way', () => {
    const max = MAX_MOVEMENT_MICROS;
    expect(
      adjustBalanceSchema.safeParse({ amountMicros: max.toString(), reason: 'r' }).success
    ).toBe(true);
    expect(
      adjustBalanceSchema.safeParse({ amountMicros: (-max).toString(), reason: 'r' }).success
    ).toBe(true);
    expect(
      adjustBalanceSchema.safeParse({ amountMicros: (max + 1n).toString(), reason: 'r' }).success
    ).toBe(false);
    expect(
      adjustBalanceSchema.safeParse({ amountMicros: (-max - 1n).toString(), reason: 'r' }).success
    ).toBe(false);
  });

  it.each([
    ['zero', '0', 'Must not be zero'],
    ['negative zero', '-0', 'Must not be zero'],
  ])('refuses %s', (_name, amountMicros, message) => {
    expect(issueAt(adjustBalanceSchema, { amountMicros, reason: 'r' }, 'amountMicros')).toBe(
      message
    );
  });

  it.each([
    ['a decimal', '1.5'],
    ['a plus sign', '+5'],
    ['a leading zero', '-05'],
    ['a number, not a string', -5],
    ['empty', ''],
  ])('refuses an amount that is %s', (_name, amountMicros) => {
    expect(adjustBalanceSchema.safeParse({ amountMicros, reason: 'r' }).success).toBe(false);
  });

  it('requires a reason and refuses unknown fields', () => {
    expect(adjustBalanceSchema.safeParse({ amountMicros: '5' }).success).toBe(false);
    expect(
      adjustBalanceSchema.safeParse({ amountMicros: '5', reason: 'r', expiresAt: null }).success
    ).toBe(false);
  });
});

describe('offlinePurchaseSchema', () => {
  const ok = {
    amountMicros: '9000000',
    moneyValueMinor: '1200',
    currency: 'gbp',
    reference: 'INV-77',
  };

  it('parses amounts to bigint and trims the reference, leaving reason and expiry unset', () => {
    const parsed = offlinePurchaseSchema.parse({ ...ok, reference: '  INV-77 ' });

    expect(parsed).toEqual({
      amountMicros: 9_000_000n,
      moneyValueMinor: 1_200n,
      currency: 'gbp',
      reference: 'INV-77',
    });
  });

  it('accepts a zero money value (a free lot recorded for the books) but not a zero amount', () => {
    expect(offlinePurchaseSchema.parse({ ...ok, moneyValueMinor: '0' }).moneyValueMinor).toBe(0n);
    expect(offlinePurchaseSchema.safeParse({ ...ok, amountMicros: '0' }).success).toBe(false);
  });

  it.each([
    ['negative', '-1'],
    ['a decimal', '12.50'],
    ['a number', 1200],
  ])('refuses a money value that is %s', (_name, moneyValueMinor) => {
    expect(offlinePurchaseSchema.safeParse({ ...ok, moneyValueMinor }).success).toBe(false);
  });

  it.each([
    ['upper case', 'GBP', 'Must be a lower-case ISO 4217 currency code, such as gbp'],
    ['too short', 'gb', 'Must be a lower-case ISO 4217 currency code, such as gbp'],
    ['too long', 'gbpp', 'Must be a lower-case ISO 4217 currency code, such as gbp'],
    ['three letters that are no currency', 'zzz', 'Not an ISO 4217 currency code'],
  ])('refuses a currency that is %s', (_name, currency, message) => {
    expect(issueAt(offlinePurchaseSchema, { ...ok, currency }, 'currency')).toBe(message);
  });

  it.each(['gbp', 'usd', 'jpy'])('accepts %s', (currency) => {
    expect(offlinePurchaseSchema.parse({ ...ok, currency }).currency).toBe(currency);
  });

  it.each([
    ['missing', undefined],
    ['blank', '  '],
    ['over 200 characters', 'x'.repeat(201)],
  ])('refuses a reference that is %s', (_name, reference) => {
    expect(offlinePurchaseSchema.safeParse({ ...ok, reference }).success).toBe(false);
  });

  it('takes an optional or null reason and a null or future expiry, and refuses a past one', () => {
    expect(offlinePurchaseSchema.parse({ ...ok, reason: null, expiresAt: null })).toMatchObject({
      reason: null,
      expiresAt: null,
    });
    expect(offlinePurchaseSchema.parse({ ...ok, reason: ' Bank ' }).reason).toBe('Bank');
    expect(
      offlinePurchaseSchema.safeParse({
        ...ok,
        expiresAt: new Date(Date.now() - 5000).toISOString(),
      }).success
    ).toBe(false);
    expect(offlinePurchaseSchema.safeParse({ ...ok, reason: '  ' }).success).toBe(false);
  });

  it('refuses an amount over the maximum and an unknown field', () => {
    expect(
      offlinePurchaseSchema.safeParse({
        ...ok,
        amountMicros: (MAX_MOVEMENT_MICROS + 1n).toString(),
      }).success
    ).toBe(false);
    expect(offlinePurchaseSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});

describe('balancePageQuerySchema', () => {
  it('defaults the limit to 50 with no cursor', () => {
    expect(balancePageQuerySchema.parse({})).toEqual({ limit: 50 });
  });

  it('coerces a limit from a query string', () => {
    expect(balancePageQuerySchema.parse({ limit: '25', cursor: 'abc' })).toEqual({
      limit: 25,
      cursor: 'abc',
    });
  });

  it.each([
    ['zero', '0'],
    ['over 200', '201'],
    ['fractional', '1.5'],
    ['negative', '-1'],
  ])('refuses a limit that is %s', (_name, limit) => {
    expect(balancePageQuerySchema.safeParse({ limit }).success).toBe(false);
  });

  it('accepts the limits 1 and 200', () => {
    expect(balancePageQuerySchema.parse({ limit: '1' }).limit).toBe(1);
    expect(balancePageQuerySchema.parse({ limit: '200' }).limit).toBe(200);
  });

  it('refuses an empty cursor and one over 64 characters', () => {
    expect(balancePageQuerySchema.safeParse({ cursor: '' }).success).toBe(false);
    expect(balancePageQuerySchema.safeParse({ cursor: 'x'.repeat(65) }).success).toBe(false);
    expect(balancePageQuerySchema.safeParse({ cursor: 'x'.repeat(64) }).success).toBe(true);
  });
});

describe('billingExportQuerySchema', () => {
  it('takes a date as midnight UTC and a date-time with its zone', () => {
    expect(
      billingExportQuerySchema.parse({ from: '2026-11-01', to: '2026-11-15T12:00:00+01:00' })
    ).toEqual({
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-11-15T11:00:00Z'),
    });
  });

  it.each([
    ['a date not on the calendar', { from: '2026-02-30', to: '2026-03-31' }],
    ['a month that is not one', { from: '2026-13-01', to: '2027-01-01' }],
    ['a time with no zone', { from: '2026-11-01T00:00:00', to: '2026-12-01' }],
    ['to not after from', { from: '2026-11-01', to: '2026-11-01' }],
    ['an org id that is not one', { from: '2026-11-01', to: '2026-12-01', orgId: '../x' }],
  ])('refuses %s', (_name, query) => {
    expect(billingExportQuerySchema.safeParse(query).success).toBe(false);
  });

  it('takes the last day of February in a leap year', () => {
    expect(
      billingExportQuerySchema.safeParse({ from: '2028-02-29', to: '2028-03-01' }).success
    ).toBe(true);
  });
});
