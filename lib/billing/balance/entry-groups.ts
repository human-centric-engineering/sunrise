/**
 * The staff ledger's filter (§144 t-1219): each kind of entry in one of five
 * groups, as "Every movement" on the staff org page offers them. Shared by
 * the staff balance route, which takes `group=`, and the page's filter.
 */

import type { BillingEntryKind } from '@prisma/client';

export const ENTRY_GROUPS = {
  ai_use: ['USAGE', 'ACTIVITY', 'ACTIVITY_REVERSED'],
  purchases: ['PURCHASE', 'OFFLINE_PURCHASE', 'ALLOWANCE', 'SHORTFALL_SETTLED'],
  grants_adjustments: ['GRANT', 'ADJUSTMENT'],
  expiry: ['EXPIRY'],
  refunds_disputes: ['REFUND', 'DISPUTE'],
} as const satisfies Record<string, readonly BillingEntryKind[]>;

export type EntryGroup = keyof typeof ENTRY_GROUPS;

export const ENTRY_GROUP_KEYS = Object.keys(ENTRY_GROUPS) as EntryGroup[];

/** Whether `value` names a group. */
export function isEntryGroup(value: unknown): value is EntryGroup {
  return typeof value === 'string' && Object.hasOwn(ENTRY_GROUPS, value);
}
