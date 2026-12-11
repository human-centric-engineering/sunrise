/**
 * Fixtures for the org's prepaid billing screens (§144 t-1219): the wire
 * shapes `components/admin/billing/prepaid/types.ts` describes, every amount
 * a decimal string and every date an ISO string, as the routes send them.
 */

import type {
  BalanceMeasure,
  OrgBalanceJson,
  PeriodChargesJson,
  TopUpJson,
} from '@/components/admin/billing/prepaid/types';

/** One unit of the app's balance, in micros. */
export const CREDIT = 1_000_000n;

/** `n` units of the app's balance, as the decimal string of micros the routes send. */
export function credits(n: number): string {
  return (BigInt(Math.round(n * 1000)) * (CREDIT / 1000n)).toString();
}

export const UNIT_MEASURE: BalanceMeasure = {
  unit: { singular: 'credit', plural: 'credits' },
  currency: null,
};

export const MONEY_MEASURE: BalanceMeasure = { unit: null, currency: 'gbp' };

export type Pack = NonNullable<OrgBalanceJson['packs']>[number];
export type Entry = OrgBalanceJson['entries'][number];
export type Lot = OrgBalanceJson['lots'][number];
export type EntrySource = NonNullable<Entry['source']>;

export const STARTER_PACK: Pack = {
  key: 'starter',
  label: 'Starter',
  currency: 'gbp',
  priceMinor: '1000',
  taxInclusive: false,
  micros: credits(100),
  expiresAfterDays: 30,
};

export const PRO_PACK: Pack = {
  key: 'pro',
  label: 'Pro',
  currency: 'gbp',
  priceMinor: '4000',
  taxInclusive: true,
  micros: credits(500),
  expiresAfterDays: null,
};

/** A balance of 1,240 credits, healthy, with both packs and every section. */
export function makeBalance(overrides: Partial<OrgBalanceJson> = {}): OrgBalanceJson {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credit', singular: 'credit', plural: 'credits' },
    currency: 'gbp',
    balanceMicros: credits(1240),
    reserveMicros: credits(5),
    belowReserve: false,
    lowBalanceMicros: credits(10),
    sections: ['balance', 'packs', 'topUp', 'activity'],
    worth: { currency: 'gbp', unitValueMicros: '80000', amountMinor: '9920' },
    packs: [STARTER_PACK, PRO_PACK],
    lots: [],
    entries: [],
    nextCursor: null,
    mayChange: true,
    ...overrides,
  };
}

export function makeEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: 'e1',
    kind: 'USAGE',
    amountMicros: `-${credits(1.5)}`,
    balanceAfterMicros: credits(1238.5),
    label: 'Support bot chat',
    reason: null,
    source: null,
    occurredAt: '2026-12-02T09:30:00.000Z',
    ...overrides,
  };
}

export function makeLot(overrides: Partial<Lot> = {}): Lot {
  return {
    id: 'l1',
    kind: 'PURCHASE',
    amountMicros: credits(100),
    remainingMicros: credits(100),
    expiresAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Automatic top-up, off, with both packs to choose from. */
export function makeTopUp(overrides: Partial<TopUpJson> = {}): TopUpJson {
  return {
    available: true,
    unavailable: null,
    state: 'off',
    settings: {
      enabled: false,
      thresholdMicros: null,
      packKey: null,
      monthlyMaximumMinor: null,
      maximumIncludesTax: true,
      pausedAt: null,
      dueAt: null,
    },
    inFlight: null,
    month: {
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      chargedMinor: '0',
      maximumMinor: null,
    },
    consent: null,
    priceRise: null,
    packs: [
      {
        key: 'starter',
        label: 'Starter',
        currency: 'gbp',
        priceMinor: '1000',
        taxInclusive: false,
        micros: credits(100),
      },
      {
        key: 'pro',
        label: 'Pro',
        currency: 'gbp',
        priceMinor: '4000',
        taxInclusive: true,
        micros: credits(500),
      },
    ],
    currency: 'gbp',
    terms: null,
    termsUnavailable: null,
    agreedBy: null,
    mayChange: true,
    ...overrides,
  };
}

/** Automatic top-up, on: below 20 credits buy Starter, at most £50 a month. */
export function makeTopUpOn(overrides: Partial<TopUpJson> = {}): TopUpJson {
  return makeTopUp({
    state: 'on',
    settings: {
      enabled: true,
      thresholdMicros: credits(20),
      packKey: 'starter',
      monthlyMaximumMinor: '5000',
      maximumIncludesTax: true,
      pausedAt: null,
      dueAt: null,
    },
    month: {
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      chargedMinor: '2500',
      maximumMinor: '5000',
    },
    ...overrides,
  });
}

export function makeCharges(overrides: Partial<PeriodChargesJson> = {}): PeriodChargesJson {
  return {
    way: 'postpaid',
    currency: 'gbp',
    period: {
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      fromSubscription: true,
    },
    chargedMicros: '12340000',
    chargedMinor: '1234',
    charges: [
      {
        id: 'c1',
        label: 'Support bot chat',
        chargeMicros: '340000',
        periodSoFarMicros: '12340000',
        occurredAt: '2026-12-02T09:30:00.000Z',
      },
    ],
    more: false,
    ...overrides,
  };
}
