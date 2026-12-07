/**
 * What was reported for AI use billed after the period, and the entries
 * behind it, as a CSV (§144 t-1221,
 * `.context/billing/prepaid-balances.md#postpaid`).
 *
 * Per org and period: one `report` row for each `ai_charge_minor` usage
 * report (what was counted, the excess reported, its status), followed by an
 * `entry` row for each `USAGE` entry the count took, with how it was priced.
 * The entries are exactly those the meter's count takes
 * ({@link chargedWithin}), so they sum to the report's `charges_micros`, and
 * rounding that half up to minor units is the report's `used`. An entry
 * charged after its own period was counted is in the period it was written
 * in, marked `counted_late`.
 *
 * Streamed through the billing exports' CSV writer, as the ledger export is
 * (t-1222): reports a page at a time by key, each report's entries a page at
 * a time by key.
 *
 * Tenancy posture: one org's rows as that org; every org's under the audited
 * system scope at `multi`. A report row goes with its org when the org is
 * erased; the entries stay in the ledger export.
 */

import { Prisma, type BillingUsageReportStatus } from '@prisma/client';

import type { CsvColumn } from '@/lib/billing/balance/csv';
import { chargedWithin } from '@/lib/billing/balance/postpaid';
import { AI_CHARGE_METER_KEY } from '@/lib/billing/overage';
import { aiCharging } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';

/** Reports read per page. */
export const AI_CHARGES_REPORT_PAGE = 100;

/** Entries read per page, within one report. */
export const AI_CHARGES_ENTRY_PAGE = 500;

/** Which reports the export holds. */
export interface AiChargesExportFilter {
  /** Inclusive, on the period's start. */
  from: Date;
  /** Exclusive, on the period's start. */
  to: Date;
  orgId?: string;
}

/** One row of the file: a report, or an entry behind the report above it. */
export interface AiChargesExportRow {
  rowType: 'report' | 'entry';
  orgId: string;
  orgName: string | null;
  periodStart: Date;
  periodEnd: Date;
  reportId: string;
  // A report row
  status: BillingUsageReportStatus | null;
  currency: string | null;
  chargesMicros: bigint | null;
  usedMinor: number | null;
  allowanceMinor: number | null;
  reportedMinor: number | null;
  providerMeter: string | null;
  countedAt: Date | null;
  sentAt: Date | null;
  // An entry row
  entryId: string | null;
  occurredAt: Date | null;
  recordedAt: Date | null;
  amountMicros: bigint | null;
  countedLate: boolean | null;
  priceBookVersion: number | null;
  ruleKey: string | null;
  tierKey: string | null;
  markupBps: number | null;
  usedFallback: boolean | null;
  ownKey: boolean | null;
  notCharged: string | null;
  lateVersion: boolean | null;
  activity: string | null;
  costLogId: string | null;
}

export const AI_CHARGES_EXPORT_COLUMNS: readonly CsvColumn<AiChargesExportRow>[] = [
  { header: 'row_type', kind: 'text', cell: (r) => r.rowType },
  { header: 'org_id', kind: 'text', cell: (r) => r.orgId },
  { header: 'org_name', kind: 'text', cell: (r) => r.orgName },
  { header: 'period_start_utc', kind: 'date', cell: (r) => r.periodStart },
  { header: 'period_end_utc', kind: 'date', cell: (r) => r.periodEnd },
  { header: 'report_id', kind: 'text', cell: (r) => r.reportId },
  { header: 'status', kind: 'text', cell: (r) => r.status },
  { header: 'currency', kind: 'text', cell: (r) => r.currency },
  { header: 'charges_micros', kind: 'number', cell: (r) => r.chargesMicros },
  { header: 'used_minor', kind: 'number', cell: (r) => r.usedMinor },
  { header: 'allowance_minor', kind: 'number', cell: (r) => r.allowanceMinor },
  { header: 'reported_minor', kind: 'number', cell: (r) => r.reportedMinor },
  { header: 'provider_meter', kind: 'text', cell: (r) => r.providerMeter },
  { header: 'counted_at_utc', kind: 'date', cell: (r) => r.countedAt },
  { header: 'sent_at_utc', kind: 'date', cell: (r) => r.sentAt },
  { header: 'entry_id', kind: 'text', cell: (r) => r.entryId },
  { header: 'occurred_at_utc', kind: 'date', cell: (r) => r.occurredAt },
  { header: 'recorded_at_utc', kind: 'date', cell: (r) => r.recordedAt },
  { header: 'amount_micros', kind: 'number', cell: (r) => r.amountMicros },
  { header: 'counted_late', kind: 'bool', cell: (r) => r.countedLate },
  { header: 'price_book_version', kind: 'number', cell: (r) => r.priceBookVersion },
  { header: 'rule', kind: 'text', cell: (r) => r.ruleKey },
  { header: 'tier', kind: 'text', cell: (r) => r.tierKey },
  { header: 'markup_bps', kind: 'number', cell: (r) => r.markupBps },
  { header: 'used_fallback', kind: 'bool', cell: (r) => r.usedFallback },
  { header: 'own_key', kind: 'bool', cell: (r) => r.ownKey },
  { header: 'not_charged', kind: 'text', cell: (r) => r.notCharged },
  { header: 'late_version', kind: 'bool', cell: (r) => r.lateVersion },
  { header: 'activity', kind: 'text', cell: (r) => r.activity },
  { header: 'cost_log_id', kind: 'text', cell: (r) => r.costLogId },
];

const BLANK_REPORT = {
  status: null,
  currency: null,
  chargesMicros: null,
  usedMinor: null,
  allowanceMinor: null,
  reportedMinor: null,
  providerMeter: null,
  countedAt: null,
  sentAt: null,
} as const;

const BLANK_ENTRY = {
  entryId: null,
  occurredAt: null,
  recordedAt: null,
  amountMicros: null,
  countedLate: null,
  priceBookVersion: null,
  ruleKey: null,
  tierKey: null,
  markupBps: null,
  usedFallback: null,
  ownKey: null,
  notCharged: null,
  lateVersion: null,
  activity: null,
  costLogId: null,
} as const;

function inScope<T>(filter: AiChargesExportFilter, fn: () => Promise<T>): Promise<T> {
  if (filter.orgId !== undefined) return runAsOrg(filter.orgId, fn);
  return isMultiTenant() ? runAsSystem('billing: AI charges export, every org', fn) : fn();
}

interface ReportRow {
  id: string;
  orgId: string;
  periodStart: Date;
  periodEnd: Date;
  status: BillingUsageReportStatus;
  used: number | null;
  allowance: number;
  quantity: number | null;
  providerMeter: string;
  countedAt: Date | null;
  sentAt: Date | null;
}

interface EntryRow {
  id: string;
  occurredAt: Date;
  createdAt: Date;
  amountMicros: bigint;
  priceBookVersionId: string | null;
  ruleKey: string | null;
  tierKey: string | null;
  markupBps: number | null;
  usedFallback: boolean;
  ownKey: boolean;
  notCharged: string | null;
  lateVersion: boolean;
  activityKey: string | null;
  operation: string | null;
  costLogId: string | null;
}

/** A page of the reports, by (periodStart, id). */
function readReports(
  filter: AiChargesExportFilter,
  cursor: { periodStart: Date; id: string } | null
): Promise<ReportRow[]> {
  return inScope(filter, () =>
    prisma.billingUsageReport.findMany({
      where: {
        meterKey: AI_CHARGE_METER_KEY,
        periodStart: { gte: filter.from, lt: filter.to },
        ...(filter.orgId !== undefined ? { orgId: filter.orgId } : {}),
        ...(cursor
          ? {
              OR: [
                { periodStart: { gt: cursor.periodStart } },
                { periodStart: cursor.periodStart, id: { gt: cursor.id } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        orgId: true,
        periodStart: true,
        periodEnd: true,
        status: true,
        used: true,
        allowance: true,
        quantity: true,
        providerMeter: true,
        countedAt: true,
        sentAt: true,
      },
      orderBy: [{ periodStart: 'asc' }, { id: 'asc' }],
      take: AI_CHARGES_REPORT_PAGE,
    })
  );
}

/** One report's entries, a page by (occurredAt, id), as the count takes them. */
function readEntries(
  filter: AiChargesExportFilter,
  report: ReportRow,
  cursor: { occurredAt: Date; id: string } | null,
  size: number
): Promise<EntryRow[]> {
  const window = { from: report.periodStart, to: report.periodEnd };
  const after = cursor
    ? Prisma.sql`AND (e."occurredAt", e."id") > (${cursor.occurredAt}, ${cursor.id})`
    : Prisma.empty;
  return inScope(
    filter,
    () =>
      prisma.$queryRaw<EntryRow[]>`
      SELECT e."id", e."occurredAt", e."createdAt", e."amountMicros", e."priceBookVersionId",
             e."ruleKey", e."tierKey", e."markupBps", e."usedFallback", e."ownKey",
             e."notCharged", e."lateVersion", e."activityKey", e."operation", e."costLogId"
      FROM "billing_ledger_entry" e
      WHERE ${chargedWithin(report.orgId, window)} ${after}
      ORDER BY e."occurredAt" ASC, e."id" ASC
      LIMIT ${size}`
  );
}

/** The report's entries in micros, and the org's name and currency. */
async function reportContext(
  filter: AiChargesExportFilter,
  report: ReportRow
): Promise<{ chargesMicros: bigint; orgName: string | null; currency: string | null }> {
  return inScope(filter, async () => {
    const [sum, org, account] = await Promise.all([
      prisma.$queryRaw<{ total: string | null }[]>`
        SELECT (-SUM(e."amountMicros"))::text AS total
        FROM "billing_ledger_entry" e
        WHERE ${chargedWithin(report.orgId, { from: report.periodStart, to: report.periodEnd })}`,
      prisma.org.findUnique({ where: { id: report.orgId }, select: { name: true } }),
      prisma.orgBillingAccount.findUnique({
        where: { orgId: report.orgId },
        select: { currency: true },
      }),
    ]);
    const total = sum[0]?.total ?? null;
    return {
      chargesMicros: total === null ? 0n : BigInt(total),
      orgName: org?.name ?? null,
      // As the count reads it: the app's first while the account has none.
      currency: account?.currency ?? aiCharging()?.currencies[0] ?? null,
    };
  });
}

/**
 * The export's rows, oldest period first: each report, then the entries
 * behind it, read a page at a time as the CSV stream pulls.
 */
export async function* aiChargesExportPages(
  filter: AiChargesExportFilter,
  entryPage: number = AI_CHARGES_ENTRY_PAGE
): AsyncGenerator<AiChargesExportRow[]> {
  let reportCursor: { periodStart: Date; id: string } | null = null;
  for (;;) {
    const reports = await readReports(filter, reportCursor);
    for (const report of reports) {
      const context = await reportContext(filter, report);
      const base = {
        orgId: report.orgId,
        orgName: context.orgName,
        periodStart: report.periodStart,
        periodEnd: report.periodEnd,
        reportId: report.id,
      };
      yield [
        {
          ...base,
          ...BLANK_ENTRY,
          rowType: 'report',
          status: report.status,
          currency: context.currency,
          chargesMicros: context.chargesMicros,
          usedMinor: report.used,
          allowanceMinor: report.allowance,
          reportedMinor: report.quantity,
          providerMeter: report.providerMeter,
          countedAt: report.countedAt,
          sentAt: report.sentAt,
        },
      ];

      let entryCursor: { occurredAt: Date; id: string } | null = null;
      const numbers = new Map<string, number | null>();
      for (;;) {
        const entries = await readEntries(filter, report, entryCursor, entryPage);
        const unknown = [
          ...new Set(entries.map((e) => e.priceBookVersionId).filter((id) => id !== null)),
        ].filter((id) => !numbers.has(id));
        if (unknown.length > 0) {
          // In the scope too: the stream pulls outside the request's context.
          const versions = await inScope(filter, () =>
            prisma.priceBookVersion.findMany({
              where: { id: { in: unknown } },
              select: { id: true, number: true },
            })
          );
          for (const version of versions) numbers.set(version.id, version.number);
        }
        if (entries.length > 0) {
          yield entries.map((entry): AiChargesExportRow => ({
            ...base,
            ...BLANK_REPORT,
            rowType: 'entry',
            entryId: entry.id,
            occurredAt: entry.occurredAt,
            recordedAt: entry.createdAt,
            amountMicros: BigInt(entry.amountMicros),
            countedLate:
              entry.occurredAt.getTime() < report.periodStart.getTime() ||
              entry.occurredAt.getTime() >= report.periodEnd.getTime(),
            priceBookVersion:
              entry.priceBookVersionId === null
                ? null
                : (numbers.get(entry.priceBookVersionId) ?? null),
            ruleKey: entry.ruleKey,
            tierKey: entry.tierKey,
            markupBps: entry.markupBps,
            usedFallback: entry.usedFallback,
            ownKey: entry.ownKey,
            notCharged: entry.notCharged,
            lateVersion: entry.lateVersion,
            activity: entry.activityKey ?? entry.operation,
            costLogId: entry.costLogId,
          }));
        }
        const last = entries.at(-1);
        if (entries.length < entryPage || last === undefined) break;
        entryCursor = { occurredAt: last.occurredAt, id: last.id };
      }
    }
    const last = reports.at(-1);
    if (reports.length < AI_CHARGES_REPORT_PAGE || last === undefined) return;
    reportCursor = { periodStart: last.periodStart, id: last.id };
  }
}

/** The download's file name: its scope and the range of period starts, in UTC dates. */
export function aiChargesExportFilename(filter: AiChargesExportFilter): string {
  const day = (date: Date) => date.toISOString().slice(0, 10);
  return `ai-charges-${filter.orgId ?? 'all-orgs'}-${day(filter.from)}-to-${day(filter.to)}-utc.csv`;
}
