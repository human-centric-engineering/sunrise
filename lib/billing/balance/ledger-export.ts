/**
 * The prepaid ledger as a CSV, for the accountant (§144 t-1222,
 * `.context/billing/prepaid-balances.md#reading-the-ledger-export`).
 *
 * One row per ledger entry whose `occurredAt` is in `[from, to)`, for every
 * org or one, oldest first, with the lot it drew from or made and what was
 * paid for that lot. Until reporting by financial period is built (deferred,
 * owner 2026-12-06), this is the raw record the accountant works from: the
 * spec's guide shows how to read amount owed, value used and value lapsed
 * from it.
 *
 * **Streamed.** {@link ledgerExportPages} pages through the ledger by key
 * (`occurredAt`, then `id`) and {@link csvStream} writes each page as the
 * reader takes it, so the file is never held in memory.
 *
 * **Across orgs.** Every org's entries, and an erased org's (its `orgId` is
 * null, so no org scope reaches them), are read under the audited system
 * scope at `TENANCY_MODE=multi` (`runAsSystem`), as the other platform-admin
 * reads across orgs are; one org's are read as that org. An erased org's
 * rows are in the all-orgs file, with the org's id and name blank.
 *
 * **Units.** Amounts are whole micros of the balance's unit (the `unit`
 * column: the app's unit under `prepaid_unit`, else the currency); money is
 * whole minor units of `lot_currency`. Dates are UTC.
 *
 * **The provider's payment and invoice reference** is the lot's `reference`
 * today: an offline purchase's, as staff wrote it. A pack's payment record
 * (`BillingPayment`, t-1217) is not built yet; when it is, its references
 * join here.
 */

import type { BillingEntryKind, BillingLotKind, Prisma } from '@prisma/client';

import type { AiCharging } from '@/lib/billing/ai-charging';
import type { CsvColumn } from '@/lib/billing/balance/csv';
import { prisma } from '@/lib/db/client';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';

/** Entries read per page. */
export const LEDGER_EXPORT_PAGE = 500;

/** Which entries the export holds. */
export interface LedgerExportFilter {
  /** Inclusive, on `occurredAt`. */
  from: Date;
  /** Exclusive, on `occurredAt`. */
  to: Date;
  /** One org's entries; every org's, an erased org's included, when left out. */
  orgId?: string;
}

/** One row of the file: an entry with its lot, version number and org. */
export interface LedgerExportRow {
  id: string;
  occurredAt: Date;
  createdAt: Date;
  orgId: string | null;
  orgName: string | null;
  kind: BillingEntryKind;
  /** What a micro is a millionth of: the app's unit, or the currency. */
  unit: string | null;
  amountMicros: bigint;
  balanceAfterMicros: bigint;
  settledMicros: bigint | null;
  movementId: string;
  part: number;
  lotId: string | null;
  lotKind: BillingLotKind | null;
  lotAmountMicros: bigint | null;
  lotMoneyValueMinor: bigint | null;
  lotCurrency: string | null;
  lotExpiresAt: Date | null;
  /** The lot's reference: an offline purchase's payment or invoice reference. */
  reference: string | null;
  priceBookVersion: number | null;
  ruleKey: string | null;
  tierKey: string | null;
  markupBps: number | null;
  usedFallback: boolean;
  ownKey: boolean;
  notCharged: string | null;
  lateVersion: boolean;
  /** The app's activity key, else the cost row's operation. */
  activity: string | null;
  reason: string | null;
  costLogId: string | null;
  reversesEntryId: string | null;
}

/** The file's columns, in order. The guide in the spec names them. */
export const LEDGER_EXPORT_COLUMNS: readonly CsvColumn<LedgerExportRow>[] = [
  { header: 'occurred_at_utc', kind: 'date', cell: (r) => r.occurredAt },
  { header: 'recorded_at_utc', kind: 'date', cell: (r) => r.createdAt },
  { header: 'entry_id', kind: 'text', cell: (r) => r.id },
  { header: 'org_id', kind: 'text', cell: (r) => r.orgId },
  { header: 'org_name', kind: 'text', cell: (r) => r.orgName },
  { header: 'kind', kind: 'text', cell: (r) => r.kind },
  { header: 'unit', kind: 'text', cell: (r) => r.unit },
  { header: 'amount_micros', kind: 'number', cell: (r) => r.amountMicros },
  { header: 'balance_after_micros', kind: 'number', cell: (r) => r.balanceAfterMicros },
  { header: 'settled_micros', kind: 'number', cell: (r) => r.settledMicros },
  { header: 'lot_id', kind: 'text', cell: (r) => r.lotId },
  { header: 'lot_kind', kind: 'text', cell: (r) => r.lotKind },
  { header: 'lot_amount_micros', kind: 'number', cell: (r) => r.lotAmountMicros },
  { header: 'lot_money_value_minor', kind: 'number', cell: (r) => r.lotMoneyValueMinor },
  { header: 'lot_currency', kind: 'text', cell: (r) => r.lotCurrency },
  { header: 'lot_expires_at_utc', kind: 'date', cell: (r) => r.lotExpiresAt },
  { header: 'payment_reference', kind: 'text', cell: (r) => r.reference },
  { header: 'price_book_version', kind: 'number', cell: (r) => r.priceBookVersion },
  { header: 'rule', kind: 'text', cell: (r) => r.ruleKey },
  { header: 'tier', kind: 'text', cell: (r) => r.tierKey },
  { header: 'markup_bps', kind: 'number', cell: (r) => r.markupBps },
  { header: 'used_fallback', kind: 'bool', cell: (r) => r.usedFallback },
  { header: 'own_key', kind: 'bool', cell: (r) => r.ownKey },
  { header: 'not_charged', kind: 'text', cell: (r) => r.notCharged },
  { header: 'late_version', kind: 'bool', cell: (r) => r.lateVersion },
  { header: 'activity', kind: 'text', cell: (r) => r.activity },
  { header: 'reason', kind: 'text', cell: (r) => r.reason },
  { header: 'cost_log_id', kind: 'text', cell: (r) => r.costLogId },
  { header: 'reverses_entry_id', kind: 'text', cell: (r) => r.reversesEntryId },
  { header: 'movement_id', kind: 'text', cell: (r) => r.movementId },
  { header: 'part', kind: 'number', cell: (r) => r.part },
];

const ENTRY_SELECT = {
  id: true,
  kind: true,
  amountMicros: true,
  balanceAfterMicros: true,
  settledMicros: true,
  movementId: true,
  part: true,
  lotId: true,
  costLogId: true,
  activityKey: true,
  operation: true,
  reason: true,
  reversesEntryId: true,
  priceBookVersionId: true,
  ruleKey: true,
  tierKey: true,
  markupBps: true,
  usedFallback: true,
  lateVersion: true,
  ownKey: true,
  notCharged: true,
  occurredAt: true,
  orgId: true,
  createdAt: true,
} as const satisfies Prisma.BillingLedgerEntrySelect;

type EntryRow = Prisma.BillingLedgerEntryGetPayload<{ select: typeof ENTRY_SELECT }>;

/**
 * Run a read in the scope the filter needs: one org's as that org; every
 * org's under the audited system scope at `multi`, since an erased org's rows
 * have no org for a scope to name.
 */
function inScope<T>(filter: LedgerExportFilter, what: string, fn: () => Promise<T>): Promise<T> {
  if (filter.orgId !== undefined) return runAsOrg(filter.orgId, fn);
  return isMultiTenant() ? runAsSystem(`billing: ledger export, ${what}, every org`, fn) : fn();
}

/** The keyset condition for the page after `after`, in `(occurredAt, id)` order. */
function after(
  cursor: { occurredAt: Date; id: string } | null
): Prisma.BillingLedgerEntryWhereInput {
  if (cursor === null) return {};
  return {
    OR: [
      { occurredAt: { gt: cursor.occurredAt } },
      { occurredAt: cursor.occurredAt, id: { gt: cursor.id } },
    ],
  };
}

/** What a micro is a millionth of, for one entry. */
function unitOf(
  charging: AiCharging,
  accountCurrency: string | null | undefined,
  lotCurrency: string | null
): string | null {
  if (charging.way === 'prepaid_unit') return charging.unit?.key ?? null;
  // A money balance, or postpaid charges: the org's currency, which pricing
  // takes as the app's first while the account has none.
  return accountCurrency ?? lotCurrency ?? charging.currencies[0] ?? null;
}

/** One page of entries, joined to their lots, versions, orgs and accounts. */
async function readPage(
  filter: LedgerExportFilter,
  charging: AiCharging,
  cursor: { occurredAt: Date; id: string } | null,
  size: number
): Promise<{ rows: LedgerExportRow[]; last: EntryRow | null; full: boolean }> {
  return inScope(filter, 'a page of entries', async () => {
    const entries = await prisma.billingLedgerEntry.findMany({
      where: {
        occurredAt: { gte: filter.from, lt: filter.to },
        ...(filter.orgId !== undefined ? { orgId: filter.orgId } : {}),
        ...after(cursor),
      },
      select: ENTRY_SELECT,
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take: size,
    });
    const unique = <V>(values: (V | null)[]): V[] =>
      [...new Set(values)].filter((v): v is V => v !== null);
    const lotIds = unique(entries.map((e) => e.lotId));
    const versionIds = unique(entries.map((e) => e.priceBookVersionId));
    const orgIds = unique(entries.map((e) => e.orgId));
    const [lots, versions, orgs, accounts] = await Promise.all([
      lotIds.length === 0
        ? []
        : prisma.billingLot.findMany({
            where: { id: { in: lotIds } },
            select: {
              id: true,
              kind: true,
              amountMicros: true,
              moneyValueMinor: true,
              currency: true,
              expiresAt: true,
              reference: true,
            },
          }),
      versionIds.length === 0
        ? []
        : prisma.priceBookVersion.findMany({
            where: { id: { in: versionIds } },
            select: { id: true, number: true },
          }),
      orgIds.length === 0
        ? []
        : prisma.org.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } }),
      orgIds.length === 0
        ? []
        : prisma.orgBillingAccount.findMany({
            where: { orgId: { in: orgIds } },
            select: { orgId: true, currency: true },
          }),
    ]);
    const lotOf = new Map(lots.map((lot) => [lot.id, lot]));
    const numberOf = new Map(versions.map((v) => [v.id, v.number]));
    const nameOf = new Map(orgs.map((org) => [org.id, org.name]));
    const currencyOf = new Map(accounts.map((a) => [a.orgId, a.currency]));

    const rows = entries.map((entry): LedgerExportRow => {
      const lot = entry.lotId === null ? undefined : lotOf.get(entry.lotId);
      return {
        id: entry.id,
        occurredAt: entry.occurredAt,
        createdAt: entry.createdAt,
        orgId: entry.orgId,
        orgName: entry.orgId === null ? null : (nameOf.get(entry.orgId) ?? null),
        kind: entry.kind,
        unit: unitOf(
          charging,
          entry.orgId === null ? null : currencyOf.get(entry.orgId),
          lot?.currency ?? null
        ),
        amountMicros: entry.amountMicros,
        balanceAfterMicros: entry.balanceAfterMicros,
        settledMicros: entry.settledMicros,
        movementId: entry.movementId,
        part: entry.part,
        lotId: entry.lotId,
        lotKind: lot?.kind ?? null,
        lotAmountMicros: lot?.amountMicros ?? null,
        lotMoneyValueMinor: lot?.moneyValueMinor ?? null,
        lotCurrency: lot?.currency ?? null,
        lotExpiresAt: lot?.expiresAt ?? null,
        reference: lot?.reference ?? null,
        priceBookVersion:
          entry.priceBookVersionId === null
            ? null
            : (numberOf.get(entry.priceBookVersionId) ?? null),
        ruleKey: entry.ruleKey,
        tierKey: entry.tierKey,
        markupBps: entry.markupBps,
        usedFallback: entry.usedFallback,
        ownKey: entry.ownKey,
        notCharged: entry.notCharged,
        lateVersion: entry.lateVersion,
        activity: entry.activityKey ?? entry.operation,
        reason: entry.reason,
        costLogId: entry.costLogId,
        reversesEntryId: entry.reversesEntryId,
      };
    });
    return { rows, last: entries.at(-1) ?? null, full: entries.length === size };
  });
}

/**
 * The export's rows, a page at a time, oldest first: an async iterator the
 * CSV stream pulls from, so the next page is read only once the last is
 * written.
 */
export async function* ledgerExportPages(
  filter: LedgerExportFilter,
  charging: AiCharging,
  size: number = LEDGER_EXPORT_PAGE
): AsyncGenerator<LedgerExportRow[]> {
  let cursor: { occurredAt: Date; id: string } | null = null;
  for (;;) {
    const page = await readPage(filter, charging, cursor, size);
    if (page.rows.length > 0) yield page.rows;
    if (!page.full || page.last === null) return;
    cursor = { occurredAt: page.last.occurredAt, id: page.last.id };
  }
}

/** The download's file name: what it holds and the range, in UTC dates. */
export function ledgerExportFilename(filter: LedgerExportFilter): string {
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const scope = filter.orgId ?? 'all-orgs';
  return `ledger-${scope}-${day(filter.from)}-to-${day(filter.to)}-utc.csv`;
}
