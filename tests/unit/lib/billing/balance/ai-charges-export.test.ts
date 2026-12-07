/**
 * Unit Tests: AI charges as a CSV (§144 t-1221)
 *
 * Runs against an in-memory fake Prisma: `findMany` applies the report `where`
 * the export builds (the range, the org, the keyset) and `$queryRaw` answers
 * the SUM and the entry pages from the window and cursor the export passes in
 * its SQL. The CSV writer is real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Prisma } from '@prisma/client';

type Where = Record<string, unknown>;

interface ReportFixture {
  id: string;
  orgId: string;
  meterKey: string;
  periodStart: Date;
  periodEnd: Date;
  status: string;
  used: number | null;
  allowance: number;
  quantity: number | null;
  providerMeter: string;
  countedAt: Date | null;
  sentAt: Date | null;
}

interface EntryFixture {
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

const db = vi.hoisted(() => ({
  reports: [] as unknown[],
  /** Entries each report's window takes, by report id. */
  entries: new Map<string, unknown[]>(),
  orgs: [] as { id: string; name: string }[],
  accounts: [] as { orgId: string; currency: string | null }[],
  versions: [] as { id: string; number: number }[],
}));

const mockPrisma = vi.hoisted(() => ({
  billingUsageReport: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
  org: { findUnique: vi.fn() },
  orgBillingAccount: { findUnique: vi.fn() },
  priceBookVersion: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockTenancy = vi.hoisted(() => ({
  multi: true,
  runAsOrg: vi.fn((_orgId: string, fn: () => Promise<unknown>) => fn()),
  runAsSystem: vi.fn((_reason: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@/lib/tenancy/context', () => ({
  isMultiTenant: () => mockTenancy.multi,
  runAsOrg: mockTenancy.runAsOrg,
  runAsSystem: mockTenancy.runAsSystem,
}));
vi.mock('@/lib/logging', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { csvStream } from '@/lib/billing/balance/csv';
import {
  AI_CHARGES_EXPORT_COLUMNS,
  AI_CHARGES_REPORT_PAGE,
  aiChargesExportFilename,
  aiChargesExportPages,
  type AiChargesExportFilter,
} from '@/lib/billing/balance/ai-charges-export';

const ORG = 'cmorg00000000000000000acme';
const OTHER = 'cmorg00000000000000000beta';
const d = (iso: string) => new Date(`${iso}Z`);
const NOVEMBER = { from: d('2026-11-01T00:00:00'), to: d('2026-12-01T00:00:00') };

function report(fields: Partial<ReportFixture> & Pick<ReportFixture, 'id'>): ReportFixture {
  return {
    orgId: ORG,
    meterKey: 'ai_charge_minor',
    periodStart: d('2026-11-01T00:00:00'),
    periodEnd: d('2026-12-01T00:00:00'),
    status: 'SENT',
    used: 12,
    allowance: 10,
    quantity: 2,
    providerMeter: 'meter_ai',
    countedAt: d('2026-12-01T00:05:00'),
    sentAt: d('2026-12-01T00:06:00'),
    ...fields,
  };
}

let entrySeq = 0;
function entry(fields: Partial<EntryFixture> & Pick<EntryFixture, 'occurredAt'>): EntryFixture {
  entrySeq += 1;
  return {
    id: `e${String(entrySeq).padStart(4, '0')}`,
    createdAt: fields.occurredAt,
    amountMicros: -123n,
    priceBookVersionId: null,
    ruleKey: 'cost_plus_markup',
    tierKey: 'standard',
    markupBps: 3000,
    usedFallback: false,
    ownKey: false,
    notCharged: null,
    lateVersion: false,
    activityKey: null,
    operation: 'chat',
    costLogId: 'cost1',
    ...fields,
  };
}

/** The `where` the export builds for a page of reports, as Postgres would read it. */
function reportMatches(r: ReportFixture, where: Where): boolean {
  const range = where.periodStart as { gte: Date; lt: Date };
  if (where.meterKey !== r.meterKey) return false;
  if (r.periodStart.getTime() < range.gte.getTime()) return false;
  if (r.periodStart.getTime() >= range.lt.getTime()) return false;
  if (where.orgId !== undefined && where.orgId !== r.orgId) return false;
  const or = where.OR as { periodStart: Date | { gt: Date }; id?: { gt: string } }[] | undefined;
  if (or) {
    const [later, tie] = or;
    const after = (later.periodStart as { gt: Date }).gt.getTime();
    const sameTime = (tie.periodStart as Date).getTime();
    const keep =
      r.periodStart.getTime() > after ||
      (r.periodStart.getTime() === sameTime && r.id > (tie.id as { gt: string }).gt);
    if (!keep) return false;
  }
  return true;
}

type Call = [TemplateStringsArray, ...unknown[]];

/** The entry-page queries the export ran (not the per-report SUM), in order. */
function entryQueries(): Call[] {
  const calls: Call[] = mockPrisma.$queryRaw.mock.calls.map((call): Call => [
    call[0] as TemplateStringsArray,
    ...call.slice(1),
  ]);
  return calls.filter(([strings]) => !strings.join('?').includes('SUM('));
}

beforeEach(() => {
  vi.clearAllMocks();
  entrySeq = 0;
  mockTenancy.multi = true;
  db.reports = [];
  db.entries = new Map();
  db.orgs = [
    { id: ORG, name: 'Acme Ltd' },
    { id: OTHER, name: 'Beta' },
  ];
  db.accounts = [
    { orgId: ORG, currency: 'gbp' },
    { orgId: OTHER, currency: 'eur' },
  ];
  db.versions = [
    { id: 'v1', number: 3 },
    { id: 'v2', number: 4 },
  ];

  mockPrisma.billingUsageReport.findMany.mockImplementation(
    (args: { where: Where; take: number }) => {
      const rows = (db.reports as ReportFixture[])
        .filter((r) => reportMatches(r, args.where))
        .sort(
          (a, b) =>
            a.periodStart.getTime() - b.periodStart.getTime() ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        );
      return Promise.resolve(rows.slice(0, args.take));
    }
  );

  // Called as a tagged template: the first value is `chargedWithin` (org id,
  // then the window's start), the entry page also carries the keyset and size.
  mockPrisma.$queryRaw.mockImplementation((...args: Call) => {
    const [strings, ...values] = args;
    const where = values[0] as Prisma.Sql;
    const [orgId, from] = where.values as [string, Date];
    const key = (db.reports as ReportFixture[]).find(
      (r) => r.orgId === orgId && r.periodStart.getTime() === from.getTime()
    )?.id;
    const all = ((key && db.entries.get(key)) ?? []) as EntryFixture[];
    if (strings.join('?').includes('SUM(')) {
      if (all.length === 0) return Promise.resolve([{ total: null }]);
      const sum = all.reduce((total, e) => total + e.amountMicros, 0n);
      return Promise.resolve([{ total: (-sum).toString() }]);
    }
    const after = values[1] as Prisma.Sql;
    const size = values[2] as number;
    const sorted = [...all].sort(
      (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || (a.id < b.id ? -1 : 1)
    );
    const [cursorAt, cursorId] = after.values as [Date, string] | [];
    const page = sorted.filter(
      (e) =>
        cursorAt === undefined ||
        e.occurredAt.getTime() > cursorAt.getTime() ||
        (e.occurredAt.getTime() === cursorAt.getTime() && e.id > (cursorId as string))
    );
    return Promise.resolve(page.slice(0, size));
  });
  mockPrisma.org.findUnique.mockImplementation((args: { where: { id: string } }) =>
    Promise.resolve(db.orgs.find((o) => o.id === args.where.id) ?? null)
  );
  mockPrisma.orgBillingAccount.findUnique.mockImplementation((args: { where: { orgId: string } }) =>
    Promise.resolve(db.accounts.find((a) => a.orgId === args.where.orgId) ?? null)
  );
  mockPrisma.priceBookVersion.findMany.mockImplementation(
    (args: { where: { id: { in: string[] } } }) =>
      Promise.resolve(db.versions.filter((v) => args.where.id.in.includes(v.id)))
  );
});

const stripBom = (text: string) => (text.startsWith('\uFEFF') ? text.slice(1) : text);

/** Parse the file as a spreadsheet would: quoted cells, CRLF rows. */
function parseCsv(text: string): Record<string, string>[] {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      records.push(row);
      row = [];
      cell = '';
      i += 1;
    } else cell += ch;
  }
  const [header, ...body] = records;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

async function exportCsv(filter: AiChargesExportFilter, entryPage?: number): Promise<string> {
  const stream = csvStream(AI_CHARGES_EXPORT_COLUMNS, aiChargesExportPages(filter, entryPage));
  const bytes = await new Response(stream).arrayBuffer();
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

async function exportRows(filter: AiChargesExportFilter, entryPage?: number) {
  return parseCsv(stripBom(await exportCsv(filter, entryPage)));
}

describe('the columns', () => {
  it('heads the file with every documented column, in order', async () => {
    db.reports = [report({ id: 'r1' })];
    const header = stripBom(await exportCsv({ ...NOVEMBER, orgId: ORG })).split('\r\n')[0];
    const expected = [
      'row_type',
      'org_id',
      'org_name',
      'period_start_utc',
      'period_end_utc',
      'report_id',
      'status',
      'currency',
      'charges_micros',
      'used_minor',
      'allowance_minor',
      'reported_minor',
      'provider_meter',
      'counted_at_utc',
      'sent_at_utc',
      'entry_id',
      'occurred_at_utc',
      'recorded_at_utc',
      'amount_micros',
      'counted_late',
      'price_book_version',
      'rule',
      'tier',
      'markup_bps',
      'used_fallback',
      'own_key',
      'not_charged',
      'late_version',
      'activity',
      'cost_log_id',
    ];
    expect(header.split(',')).toEqual(expected);
    expect(AI_CHARGES_EXPORT_COLUMNS.map((c) => c.header)).toEqual(expected);
  });
});

describe('a report and its entries', () => {
  it('writes the report row, then each entry, with the right cells', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [
      entry({
        id: 'ea',
        occurredAt: d('2026-11-03T12:00:00'),
        createdAt: d('2026-11-03T12:00:01'),
        amountMicros: -123n,
        priceBookVersionId: 'v1',
        activityKey: 'report_draft',
        operation: 'chat',
      }),
      entry({
        id: 'eb',
        occurredAt: d('2026-11-04T00:00:00'),
        amountMicros: -877n,
        operation: 'embed',
        notCharged: 'own_key',
        ownKey: true,
        usedFallback: true,
        lateVersion: true,
      }),
    ]);

    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });

    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      row_type: 'report',
      org_id: ORG,
      org_name: 'Acme Ltd',
      period_start_utc: '2026-11-01T00:00:00.000Z',
      period_end_utc: '2026-12-01T00:00:00.000Z',
      report_id: 'r1',
      status: 'SENT',
      currency: 'gbp',
      // The entries' sum, signed the other way: 123 + 877.
      charges_micros: '1000',
      used_minor: '12',
      allowance_minor: '10',
      reported_minor: '2',
      provider_meter: 'meter_ai',
      counted_at_utc: '2026-12-01T00:05:00.000Z',
      sent_at_utc: '2026-12-01T00:06:00.000Z',
      entry_id: '',
      occurred_at_utc: '',
      recorded_at_utc: '',
      amount_micros: '',
      counted_late: '',
      price_book_version: '',
      rule: '',
      tier: '',
      markup_bps: '',
      used_fallback: '',
      own_key: '',
      not_charged: '',
      late_version: '',
      activity: '',
      cost_log_id: '',
    });
    expect(rows[1]).toEqual({
      row_type: 'entry',
      org_id: ORG,
      org_name: 'Acme Ltd',
      period_start_utc: '2026-11-01T00:00:00.000Z',
      period_end_utc: '2026-12-01T00:00:00.000Z',
      report_id: 'r1',
      status: '',
      currency: '',
      charges_micros: '',
      used_minor: '',
      allowance_minor: '',
      reported_minor: '',
      provider_meter: '',
      counted_at_utc: '',
      sent_at_utc: '',
      entry_id: 'ea',
      occurred_at_utc: '2026-11-03T12:00:00.000Z',
      recorded_at_utc: '2026-11-03T12:00:01.000Z',
      // Signed, and a number: no spreadsheet-safety prefix.
      amount_micros: '-123',
      counted_late: 'false',
      price_book_version: '3',
      rule: 'cost_plus_markup',
      tier: 'standard',
      markup_bps: '3000',
      used_fallback: 'false',
      own_key: 'false',
      not_charged: '',
      late_version: 'false',
      // The activity key wins over the operation.
      activity: 'report_draft',
      cost_log_id: 'cost1',
    });
    expect(rows[2]).toEqual(
      expect.objectContaining({
        row_type: 'entry',
        entry_id: 'eb',
        amount_micros: '-877',
        price_book_version: '',
        // No activity key: the operation.
        activity: 'embed',
        not_charged: 'own_key',
        own_key: 'true',
        used_fallback: 'true',
        late_version: 'true',
      })
    );
  });

  it('keeps the signed amount a number, not prefixed text', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [entry({ occurredAt: d('2026-11-03T00:00:00'), amountMicros: -123n })]);
    const text = await exportCsv({ ...NOVEMBER, orgId: ORG });
    expect(text).toContain(',-123,');
    expect(text).not.toContain("'-123");
  });

  it('writes a report with no entries as its row alone, charges 0, and a missing account as no currency', async () => {
    db.reports = [
      report({ id: 'r1', orgId: OTHER, used: null, quantity: null, countedAt: null, sentAt: null }),
    ];
    db.accounts = [];
    const rows = await exportRows({ ...NOVEMBER, orgId: OTHER });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        row_type: 'report',
        org_name: 'Beta',
        charges_micros: '0',
        currency: '',
        used_minor: '',
        reported_minor: '',
        counted_at_utc: '',
        sent_at_utc: '',
      })
    );
  });

  it('leaves the org name blank when the org is gone', async () => {
    db.reports = [report({ id: 'r1' })];
    db.orgs = [];
    const [row] = await exportRows({ ...NOVEMBER, orgId: ORG });
    expect(row.org_name).toBe('');
    expect(row.currency).toBe('gbp');
  });

  it('reads each report from the meter and its entries in its own period', async () => {
    db.reports = [report({ id: 'r1' })];
    await exportRows({ ...NOVEMBER, orgId: ORG });
    expect(mockPrisma.billingUsageReport.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          meterKey: 'ai_charge_minor',
          periodStart: { gte: NOVEMBER.from, lt: NOVEMBER.to },
          orgId: ORG,
        },
        orderBy: [{ periodStart: 'asc' }, { id: 'asc' }],
        take: AI_CHARGES_REPORT_PAGE,
      })
    );
    const entryCalls = entryQueries();
    const window = entryCalls[0][1] as Prisma.Sql;
    expect(window.values.slice(0, 3)).toEqual([
      ORG,
      d('2026-11-01T00:00:00'),
      d('2026-12-01T00:00:00'),
    ]);
  });

  it('only exports reports whose period starts in [from, to)', async () => {
    db.reports = [
      report({
        id: 'before',
        periodStart: d('2026-10-31T23:59:59'),
        periodEnd: d('2026-11-01T00:00:00'),
      }),
      report({ id: 'first', periodStart: d('2026-11-01T00:00:00') }),
      report({
        id: 'at-to',
        periodStart: d('2026-12-01T00:00:00'),
        periodEnd: d('2027-01-01T00:00:00'),
      }),
    ];
    const rows = await exportRows(NOVEMBER);
    expect(rows.map((r) => r.report_id)).toEqual(['first']);
  });
});

describe('counted_late', () => {
  it('is true for an entry outside the period and false inside it, edges included', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [
      entry({ id: 'before', occurredAt: d('2026-10-31T23:59:59') }),
      entry({ id: 'first', occurredAt: d('2026-11-01T00:00:00') }),
      entry({ id: 'mid', occurredAt: d('2026-11-15T00:00:00') }),
      entry({ id: 'last', occurredAt: d('2026-11-30T23:59:59') }),
      entry({ id: 'at-end', occurredAt: d('2026-12-01T00:00:00') }),
    ]);
    const rows = (await exportRows({ ...NOVEMBER, orgId: ORG })).filter(
      (r) => r.row_type === 'entry'
    );
    expect(rows.map((r) => [r.entry_id, r.counted_late])).toEqual([
      ['before', 'true'],
      ['first', 'false'],
      ['mid', 'false'],
      ['last', 'false'],
      ['at-end', 'true'],
    ]);
  });
});

describe('price book versions', () => {
  it('resolves the version number, and looks each distinct id up once', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [
      entry({ id: 'a', occurredAt: d('2026-11-02T00:00:00'), priceBookVersionId: 'v1' }),
      entry({ id: 'b', occurredAt: d('2026-11-03T00:00:00'), priceBookVersionId: 'v2' }),
      entry({ id: 'c', occurredAt: d('2026-11-04T00:00:00'), priceBookVersionId: 'v1' }),
      entry({ id: 'd', occurredAt: d('2026-11-05T00:00:00'), priceBookVersionId: 'v1' }),
    ]);
    // A page of two: v1 and v2 on the first, v1 again on the second.
    const rows = (await exportRows({ ...NOVEMBER, orgId: ORG }, 2)).filter(
      (r) => r.row_type === 'entry'
    );
    expect(rows.map((r) => r.price_book_version)).toEqual(['3', '4', '3', '3']);
    const lookups = (
      mockPrisma.priceBookVersion.findMany.mock.calls as [{ where: { id: { in: string[] } } }][]
    ).map(([args]) => args.where.id.in);
    expect(lookups).toEqual([['v1', 'v2']]);
  });

  it('writes no version for one that cannot be found', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [
      entry({ occurredAt: d('2026-11-02T00:00:00'), priceBookVersionId: 'gone' }),
    ]);
    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });
    expect(rows[1].price_book_version).toBe('');
  });

  it('does not look up versions for entries with none', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [entry({ occurredAt: d('2026-11-02T00:00:00') })]);
    await exportRows({ ...NOVEMBER, orgId: ORG });
    expect(mockPrisma.priceBookVersion.findMany).not.toHaveBeenCalled();
  });
});

describe('paging', () => {
  const entryCalls = entryQueries;

  it('continues while an entry page is full and stops on a short one, losing and repeating nothing', async () => {
    db.reports = [report({ id: 'r1' })];
    const list = Array.from({ length: 5 }, (_, i) =>
      entry({ id: `p${i}`, occurredAt: d('2026-11-02T00:00:00') })
    );
    db.entries.set('r1', list);

    const rows = (await exportRows({ ...NOVEMBER, orgId: ORG }, 2)).filter(
      (r) => r.row_type === 'entry'
    );

    // Entries sharing an instant are told apart by id.
    expect(rows.map((r) => r.entry_id)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    const calls = entryCalls();
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c[3])).toEqual([2, 2, 2]);
    // The first page has no keyset; the next two follow the last row of the page before.
    expect((calls[0][2] as Prisma.Sql).values).toEqual([]);
    expect((calls[1][2] as Prisma.Sql).values).toEqual([d('2026-11-02T00:00:00'), 'p1']);
    expect((calls[2][2] as Prisma.Sql).values).toEqual([d('2026-11-02T00:00:00'), 'p3']);
  });

  it('reads one more page when the entries are an exact multiple of the page', async () => {
    db.reports = [report({ id: 'r1' })];
    db.entries.set(
      'r1',
      Array.from({ length: 4 }, (_, i) =>
        entry({ id: `q${i}`, occurredAt: d(`2026-11-0${i + 1}T00:00:00`) })
      )
    );
    const rows = (await exportRows({ ...NOVEMBER, orgId: ORG }, 2)).filter(
      (r) => r.row_type === 'entry'
    );
    expect(rows).toHaveLength(4);
    expect(entryCalls()).toHaveLength(3);
  });

  it('pages the reports by (periodStart, id) after a full page', async () => {
    const count = AI_CHARGES_REPORT_PAGE * 2 + 5;
    // Several reports share each start, so the id has to break the tie.
    db.reports = Array.from({ length: count }, (_, i) =>
      report({
        id: `r${String(i).padStart(4, '0')}`,
        periodStart: d(`2026-11-${String(Math.floor(i / 20) + 1).padStart(2, '0')}T00:00:00`),
        periodEnd: d('2026-12-01T00:00:00'),
      })
    );

    const rows = await exportRows(NOVEMBER);

    expect(rows.map((r) => r.report_id)).toEqual((db.reports as ReportFixture[]).map((r) => r.id));
    const calls = mockPrisma.billingUsageReport.findMany.mock.calls as [{ where: Where }][];
    expect(calls).toHaveLength(3);
    expect(calls[0][0].where).not.toHaveProperty('OR');
    const lastOfFirst = (db.reports as ReportFixture[])[AI_CHARGES_REPORT_PAGE - 1];
    expect(calls[1][0].where.OR).toEqual([
      { periodStart: { gt: lastOfFirst.periodStart } },
      { periodStart: lastOfFirst.periodStart, id: { gt: lastOfFirst.id } },
    ]);
  });

  it('stops after a short page of reports without asking again', async () => {
    db.reports = [report({ id: 'r1' }), report({ id: 'r2' })];
    await exportRows(NOVEMBER);
    expect(mockPrisma.billingUsageReport.findMany).toHaveBeenCalledTimes(1);
  });

  it('stops on an empty first page', async () => {
    expect(await exportRows(NOVEMBER)).toEqual([]);
    expect(mockPrisma.billingUsageReport.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('one org or all', () => {
  beforeEach(() => {
    db.reports = [report({ id: 'r1' }), report({ id: 'r2', orgId: OTHER })];
  });

  it('reads one org as that org, with its id in the where, and only its reports', async () => {
    const rows = await exportRows({ ...NOVEMBER, orgId: OTHER });
    expect(rows.map((r) => r.report_id)).toEqual(['r2']);
    expect(rows[0].currency).toBe('eur');
    expect(mockTenancy.runAsOrg).toHaveBeenCalledWith(OTHER, expect.any(Function));
    expect(mockTenancy.runAsSystem).not.toHaveBeenCalled();
    expect(mockPrisma.billingUsageReport.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: OTHER }) })
    );
  });

  it('reads every org under the system scope at multi, with no org in the where', async () => {
    const rows = await exportRows(NOVEMBER);
    expect(rows.map((r) => r.report_id)).toEqual(['r1', 'r2']);
    expect(mockTenancy.runAsSystem).toHaveBeenCalledWith(
      expect.stringContaining('AI charges export'),
      expect.any(Function)
    );
    expect(mockTenancy.runAsOrg).not.toHaveBeenCalled();
    const where = mockPrisma.billingUsageReport.findMany.mock.calls[0][0].where as Where;
    expect(where).not.toHaveProperty('orgId');
  });

  it('reads every org with no scope at single tenancy', async () => {
    mockTenancy.multi = false;
    const rows = await exportRows(NOVEMBER);
    expect(rows.map((r) => r.report_id)).toEqual(['r1', 'r2']);
    expect(mockTenancy.runAsSystem).not.toHaveBeenCalled();
    expect(mockTenancy.runAsOrg).not.toHaveBeenCalled();
  });

  it('runs the version lookup in the scope too', async () => {
    db.entries.set('r1', [
      entry({ occurredAt: d('2026-11-02T00:00:00'), priceBookVersionId: 'v1' }),
    ]);
    await exportRows({ ...NOVEMBER, orgId: ORG });
    // Reports, the context, the entries and the versions each ran as the org.
    const runs = mockTenancy.runAsOrg.mock.calls.length;
    expect(runs).toBeGreaterThanOrEqual(4);
    expect(mockPrisma.priceBookVersion.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('spreadsheet safety', () => {
  it('neutralises typed text, leaving numbers alone', async () => {
    db.orgs = [{ id: ORG, name: '=EVIL()' }];
    db.reports = [report({ id: 'r1' })];
    db.entries.set('r1', [
      entry({ occurredAt: d('2026-11-02T00:00:00'), activityKey: '@sum', amountMicros: -500n }),
    ]);
    const text = await exportCsv({ ...NOVEMBER, orgId: ORG });
    expect(text).toContain(",'=EVIL(),");
    expect(text).not.toMatch(/,=EVIL\(\)/);
    expect(text).toContain(",'@sum,");
    expect(text).toContain(',-500,');
  });
});

describe('aiChargesExportFilename', () => {
  it('names the scope and the UTC dates', () => {
    expect(aiChargesExportFilename(NOVEMBER)).toBe(
      'ai-charges-all-orgs-2026-11-01-to-2026-12-01-utc.csv'
    );
    expect(aiChargesExportFilename({ ...NOVEMBER, orgId: ORG })).toBe(
      `ai-charges-${ORG}-2026-11-01-to-2026-12-01-utc.csv`
    );
  });
});
