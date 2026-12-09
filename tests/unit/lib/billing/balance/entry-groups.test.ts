/**
 * Unit Tests: lib/billing/balance/entry-groups.ts (§144 t-1219)
 *
 * The staff ledger's five filter groups. Pins the grouping against the
 * schema's own list of entry kinds, so a kind added to the ledger without a
 * group fails here rather than vanishing from the filter.
 */
import { describe, it, expect } from 'vitest';
import { BillingEntryKind } from '@prisma/client';

import { ENTRY_GROUP_KEYS, ENTRY_GROUPS, isEntryGroup } from '@/lib/billing/balance/entry-groups';

describe('ENTRY_GROUPS', () => {
  it('names the five groups the staff page offers, in order', () => {
    expect(ENTRY_GROUP_KEYS).toEqual([
      'ai_use',
      'purchases',
      'grants_adjustments',
      'expiry',
      'refunds_disputes',
    ]);
  });

  it('puts every kind of ledger entry in exactly one group', () => {
    const grouped = Object.values(ENTRY_GROUPS).flat();

    expect([...grouped].sort()).toEqual(Object.values(BillingEntryKind).sort());
    expect(new Set(grouped).size).toBe(grouped.length);
  });
});

describe('isEntryGroup', () => {
  it.each(['ai_use', 'purchases', 'grants_adjustments', 'expiry', 'refunds_disputes'])(
    'accepts %s',
    (value) => {
      expect(isEntryGroup(value)).toBe(true);
    }
  );

  it.each([
    ['unknown', 'nonsense'],
    ['a kind, not a group', 'USAGE'],
    ['empty', ''],
    ['an object-prototype key', 'toString'],
    ['a number', 3],
    ['null', null],
    ['undefined', undefined],
  ])('refuses %s', (_name, value) => {
    expect(isEntryGroup(value)).toBe(false);
  });
});
