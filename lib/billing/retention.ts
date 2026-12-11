/**
 * How long an erased org's financial records are kept (§144 t-1230,
 * `.context/billing/prepaid-balances.md#privacy-export-and-erasure`).
 *
 * **The period is the app's.** What the law asks depends on the operator's
 * country and business, so a starter does not fix it. An app declares it with
 * {@link setFinancialRecordRetention} from `initAppBilling()`
 * (`lib/app/billing.ts`); with none declared it is Sunrise's seven years,
 * exactly as before. It is its own registration, not part of
 * `setAiCharging()`: the records exist whichever way the app charges.
 *
 * Seven years is a starting point, not advice: six years from the end of the
 * financial year a record falls in, which UK company and tax law ask for,
 * rounded up. Each operator confirms its own period. A shorter period deletes,
 * for good, every detached record older than it at the retention job's next
 * run (`pruneDetachedFinancialRecords`, `lib/billing/balance/expiry.ts`).
 * That job runs only while the app charges for AI use in some way (any way,
 * prepaid or postpaid), as every billing job does at rest: an app that stops
 * charging keeps its detached records until it charges again.
 *
 * **Read through `lib/billing/plans.ts`** (`financialRecordRetentionYears()`),
 * which runs the app's init lazily before the first read
 * (`platform.seam-realm`). This module only holds and checks the choice, so it
 * imports nothing that runs the init, and the billing init gate snapshots it:
 * an init that throws after declaring a period leaves Sunrise's default, and
 * the retention job deletes nothing while the init has failed
 * (`platform.seam-design`).
 */

/** Sunrise's period, in years, when the app declares none. */
export const DEFAULT_FINANCIAL_RECORD_RETENTION_YEARS = 7;

/** The longest period an app may declare. A sanity limit, not a legal one. */
export const MAX_FINANCIAL_RECORD_RETENTION_YEARS = 100;

/** What an app passes to {@link setFinancialRecordRetention}. */
export interface FinancialRecordRetentionDefinition {
  /** Whole years, from 1 to {@link MAX_FINANCIAL_RECORD_RETENTION_YEARS}. */
  years: number;
}

interface FinancialRecordRetentionState {
  /** The app's period in years, or `null` for Sunrise's default. */
  years: number | null;
}

const state: FinancialRecordRetentionState = { years: null };

/**
 * The choice's live state, for the billing init gate's snapshot and restore
 * and for its reader (`lib/billing/plans.ts`). Not for anything else: read
 * through `financialRecordRetentionYears()`, which runs the app's init first.
 */
export function financialRecordRetentionSlot(): FinancialRecordRetentionState {
  return state;
}

/**
 * Say how long an erased org's financial records (ledger entries, lots and
 * payments, detached from it) are kept before the retention job deletes
 * them, for the install. Call from `initAppBilling()`; a later call replaces
 * it. Anything but a whole number of years from 1 to
 * {@link MAX_FINANCIAL_RECORD_RETENTION_YEARS} throws, which rolls back the
 * whole init.
 *
 * @example Ten years.
 * ```ts
 * import { setFinancialRecordRetention } from '@/lib/billing/retention';
 *
 * export function initAppBilling(): void {
 *   setFinancialRecordRetention({ years: 10 });
 * }
 * ```
 */
export function setFinancialRecordRetention(definition: FinancialRecordRetentionDefinition): void {
  // Checked rather than trusted: an init written in JavaScript, or built from
  // config, can pass anything.
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('setFinancialRecordRetention() needs an object: { years }');
  }
  const years: unknown = definition.years;
  if (
    typeof years !== 'number' ||
    !Number.isInteger(years) ||
    years < 1 ||
    years > MAX_FINANCIAL_RECORD_RETENTION_YEARS
  ) {
    throw new Error(
      `Financial record retention years ${JSON.stringify(years)} must be a whole number from 1 to ${MAX_FINANCIAL_RECORD_RETENTION_YEARS}`
    );
  }
  state.years = years;
}
