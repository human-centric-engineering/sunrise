/**
 * The prepaid billing answers as a page receives them (§144 t-1219): every
 * `bigint` a decimal string, every date an ISO string. Types only, from the
 * reads that build them, so a field added to a read reaches the screens.
 */

import type { OrgBalanceView, StaffBalanceView } from '@/lib/billing/balance/staff';
import type { OrgPeriodChargesView } from '@/lib/billing/balance/period-charges';
import type { TopUpTerms, TopUpView } from '@/lib/billing/balance/top-up';

/** `T` as JSON carries it: `bigint` and `Date` become strings. */
export type Json<T> = T extends bigint
  ? string
  : T extends Date
    ? string
    : T extends readonly (infer U)[]
      ? Json<U>[]
      : T extends object
        ? { [K in keyof T]: Json<T[K]> }
        : T;

/** `GET /api/v1/orgs/[id]/billing/balance`. */
export type OrgBalanceJson = Json<OrgBalanceView> & { mayChange: boolean };

/** `GET /api/v1/orgs/[id]/billing/top-up`. */
export type TopUpJson = Json<TopUpView> & {
  terms: Json<Omit<TopUpTerms, 'priceBookVersionId'>> | null;
  termsUnavailable: { reason: string; message: string } | null;
  agreedBy: string | null;
  mayChange: boolean;
  cardNeeded?: boolean;
};

/** `GET /api/v1/orgs/[id]/billing/ai-use`. */
export type PeriodChargesJson = Json<OrgPeriodChargesView>;

/** `GET /api/v1/admin/orgs/[id]/balance`. */
export type StaffBalanceJson = Json<StaffBalanceView> & { orgId: string; mayChange: boolean };

/** What an amount of balance is counted in: the app's unit, or money. */
export interface BalanceMeasure {
  unit: { singular: string; plural: string } | null;
  currency: string | null;
}
