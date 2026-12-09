/**
 * Fixtures for the staff price list page's tests (§144 t-1223): a way of
 * charging as the routes describe it, and full price book content in the
 * stored form (every amount a decimal string).
 */

import type { StaffChargingView } from '@/components/admin/billing/price-book/price-book-view';
import type { PriceBookContentWire } from '@/lib/validations/price-book';

export function chargingView(overrides: Partial<StaffChargingView> = {}): StaffChargingView {
  return {
    way: 'prepaid_unit',
    unit: { singular: 'credit', plural: 'credits' },
    currencies: ['gbp', 'usd'],
    rule: 'per_native_token',
    ownKeyFee: true,
    plans: [{ key: 'pro', label: 'Pro' }],
    ...overrides,
  };
}

/** Full content for `chargingView()`: every section holds something. */
export function fullContent(): PriceBookContentWire {
  return {
    microsPerUsd: { unit: '12500000' },
    unitValue: { gbp: '10000', usd: '12000' },
    tiers: [
      { key: 'standard', label: 'Standard', markupBps: 2000 },
      { key: 'partner', label: 'Partner', markupBps: 1250 },
    ],
    defaultTier: 'standard',
    ownKeyFeeBps: 500,
    tokenRates: {
      'claude-sonnet-5-5': {
        unit: { input: '3000000', output: '15000000', cacheRead: '300000', cacheWrite: '3750000' },
      },
    },
    fallbackMarkupBps: 4000,
    packs: [
      {
        key: 'starter',
        label: 'Starter',
        priceLookupKey: 'starter_v1',
        expiresAfterDays: 365,
        prices: {
          gbp: { micros: '1000000000', priceMinor: '4000', taxInclusive: true, taxAt: 'purchase' },
          usd: { micros: '1000000000', priceMinor: '5000', taxInclusive: false, taxAt: 'spend' },
        },
      },
    ],
    planAllowances: { pro: { unit: '100000000' } },
  };
}
