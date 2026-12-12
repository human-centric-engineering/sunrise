/**
 * Unit Tests: the prepaid ledger as a CSV (§144 t-1222)
 *
 * The export runs against an in-memory ledger: a fake Prisma whose
 * `findMany` applies the `where` the export builds (the range on
 * `occurredAt`, the org, the keyset), so the range's edges, one org against
 * all and the paging are tested as the database would answer them. The CSV
 * writer is real.
 *
 * **The guide's method.** The fixture is a ledger as `withAccountLock` writes
 * it: a purchase, a grant, a call drawn across two lots, an offline purchase
 * that lapses, a shortfall and the purchase that settles it. The spec's
 * guide ("Reading the ledger export") is applied to the parsed file, step by
 * step, and each of its three figures is checked against one worked out by
 * hand below. Paid in: 900 + 300 + 900 = 2,100 pence; out: 1,065 used, 225
 * lapsed, 810 still owed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Where = Record<string, unknown>;

interface EntryFixture {
  id: string;
  kind: string;
  amountMicros: bigint;
  balanceAfterMicros: bigint;
  settledMicros: bigint | null;
  movementId: string;
  part: number;
  lotId: string | null;
  costLogId: string | null;
  activityKey: string | null;
  operation: string | null;
  reason: string | null;
  reversesEntryId: string | null;
  priceBookVersionId: string | null;
  ruleKey: string | null;
  tierKey: string | null;
  markupBps: number | null;
  usedFallback: boolean;
  lateVersion: boolean;
  ownKey: boolean;
  notCharged: string | null;
  occurredAt: Date;
  orgId: string | null;
  createdAt: Date;
}

const db = vi.hoisted(() => ({
  entries: [] as EntryFixture[],
  lots: [] as Record<string, unknown>[],
  versions: [] as { id: string; number: number }[],
  orgs: [] as { id: string; name: string }[],
  accounts: [] as { orgId: string; currency: string | null }[],
}));

/** A `where` on one entry, as Postgres would read the export's. */
function matches(entry: Record<string, unknown>, where: Where): boolean {
  for (const [key, condition] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(condition as Where[]).some((branch) => matches(entry, branch))) return false;
      continue;
    }
    const value = entry[key];
    if (condition instanceof Date || typeof condition !== 'object' || condition === null) {
      const same =
        condition instanceof Date && value instanceof Date
          ? value.getTime() === condition.getTime()
          : value === condition;
      if (!same) return false;
      continue;
    }
    const ops = condition as Record<string, unknown>;
    const cmp = (a: unknown, b: unknown) =>
      a instanceof Date && b instanceof Date
        ? a.getTime() - b.getTime()
        : String(a) < String(b)
          ? -1
          : String(a) > String(b)
            ? 1
            : 0;
    if ('gte' in ops && cmp(value, ops.gte) < 0) return false;
    if ('gt' in ops && cmp(value, ops.gt) <= 0) return false;
    if ('lt' in ops && cmp(value, ops.lt) >= 0) return false;
    if ('in' in ops && !(ops.in as unknown[]).includes(value)) return false;
  }
  return true;
}

const mockPrisma = vi.hoisted(() => ({
  billingLedgerEntry: { findMany: vi.fn() },
  billingLot: { findMany: vi.fn() },
  priceBookVersion: { findMany: vi.fn() },
  org: { findMany: vi.fn() },
  orgBillingAccount: { findMany: vi.fn() },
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
  LEDGER_EXPORT_COLUMNS,
  ledgerExportFilename,
  ledgerExportPages,
  type LedgerExportFilter,
} from '@/lib/billing/balance/ledger-export';
import type { AiCharging } from '@/lib/billing/ai-charging';

const CREDITS: AiCharging = {
  way: 'prepaid_unit',
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp'],
  rule: 'cost_plus_markup',
  reserveMicros: 0n,
  ownKeyFee: false,
  refundRule: 'claw_back',
  topUpMaximumIncludesTax: true,
  exempt: () => false,
};

const ORG = 'cmorg00000000000000000acme';
const OTHER = 'cmorg00000000000000000beta';
const d = (iso: string) => new Date(`${iso}Z`);

let seq = 0;
function entry(
  fields: Partial<EntryFixture> &
    Pick<EntryFixture, 'kind' | 'amountMicros' | 'balanceAfterMicros' | 'occurredAt'>
): EntryFixture {
  seq += 1;
  return {
    id: `e${String(seq).padStart(3, '0')}`,
    settledMicros: null,
    movementId: `m${seq}`,
    part: 0,
    lotId: null,
    costLogId: null,
    activityKey: null,
    operation: null,
    reason: null,
    reversesEntryId: null,
    priceBookVersionId: null,
    ruleKey: null,
    tierKey: null,
    markupBps: null,
    usedFallback: false,
    lateVersion: false,
    ownKey: false,
    notCharged: null,
    orgId: ORG,
    createdAt: fields.occurredAt,
    ...fields,
  };
}

const usage = {
  kind: 'USAGE',
  costLogId: 'cost',
  operation: 'chat',
  priceBookVersionId: 'v1',
  ruleKey: 'cost_plus_markup',
  tierKey: 'standard',
  markupBps: 3000,
};

/**
 * Lots: P1 a pack (1,000 credits for 900p, never lapses); G1 a grant (500
 * credits, lapses 20 Nov); P2 an offline purchase (200 credits for 300p,
 * lapses 15 Nov); P3 a pack (1,000 credits for 900p) that settles a shortfall.
 */
function seed(): void {
  seq = 0;
  db.lots = [
    {
      id: 'P1',
      kind: 'PURCHASE',
      amountMicros: 1_000_000_000n,
      moneyValueMinor: 900n,
      currency: 'gbp',
      expiresAt: null,
      reference: null,
    },
    {
      id: 'G1',
      kind: 'GRANT',
      amountMicros: 500_000_000n,
      moneyValueMinor: 0n,
      currency: null,
      expiresAt: d('2026-11-20T00:00:00'),
      reference: null,
    },
    {
      id: 'P2',
      kind: 'OFFLINE_PURCHASE',
      amountMicros: 200_000_000n,
      moneyValueMinor: 300n,
      currency: 'gbp',
      expiresAt: d('2026-11-15T00:00:00'),
      reference: '=HYPERLINK("http://evil")',
    },
    {
      id: 'P3',
      kind: 'PURCHASE',
      amountMicros: 1_000_000_000n,
      moneyValueMinor: 900n,
      currency: 'gbp',
      expiresAt: null,
      reference: null,
    },
    {
      id: 'GX',
      kind: 'GRANT',
      amountMicros: 7_000_000n,
      moneyValueMinor: 0n,
      currency: null,
      expiresAt: null,
      reference: null,
    },
  ];
  db.versions = [{ id: 'v1', number: 3 }];
  db.orgs = [
    { id: ORG, name: '+Acme Ltd' },
    { id: OTHER, name: 'Beta' },
  ];
  db.accounts = [{ orgId: ORG, currency: 'gbp' }];
  db.entries = [
    // 1 Nov: a pack bought.
    entry({
      kind: 'PURCHASE',
      amountMicros: 1_000_000_000n,
      balanceAfterMicros: 1_000_000_000n,
      lotId: 'P1',
      occurredAt: d('2026-11-01T00:00:00'),
    }),
    // 2 Nov: staff grant 500 credits.
    entry({
      kind: 'GRANT',
      amountMicros: 500_000_000n,
      balanceAfterMicros: 1_500_000_000n,
      lotId: 'G1',
      reason: '@goodwill',
      occurredAt: d('2026-11-02T09:00:00'),
    }),
    // 3 Nov: a call of 600 credits, across two lots: the grant (lapses sooner) then P1.
    entry({
      ...usage,
      amountMicros: -500_000_000n,
      balanceAfterMicros: 1_000_000_000n,
      lotId: 'G1',
      movementId: 'm-call1',
      part: 0,
      activityKey: '-report_draft',
      occurredAt: d('2026-11-03T12:00:00'),
    }),
    entry({
      ...usage,
      amountMicros: -100_000_000n,
      balanceAfterMicros: 900_000_000n,
      lotId: 'P1',
      movementId: 'm-call1',
      part: 1,
      occurredAt: d('2026-11-03T12:00:00'),
    }),
    // 4 Nov: an offline purchase of 200 credits for 300p, lapsing 15 Nov.
    entry({
      kind: 'OFFLINE_PURCHASE',
      amountMicros: 200_000_000n,
      balanceAfterMicros: 1_100_000_000n,
      lotId: 'P2',
      occurredAt: d('2026-11-04T00:00:00'),
    }),
    // 10 Nov: a call of 50 credits from P2 (lapses before P1), charged late by the sweep.
    entry({
      ...usage,
      amountMicros: -50_000_000n,
      balanceAfterMicros: 1_050_000_000n,
      lotId: 'P2',
      occurredAt: d('2026-11-10T00:00:00'),
      createdAt: d('2026-11-10T00:30:00'),
    }),
    // 15 Nov: what is left of P2 lapses.
    entry({
      kind: 'EXPIRY',
      amountMicros: -150_000_000n,
      balanceAfterMicros: 900_000_000n,
      lotId: 'P2',
      occurredAt: d('2026-11-15T00:00:00'),
    }),
    // 20 Nov: a call of 1,000 credits: the 900 left of P1, then 100 past the last lot.
    entry({
      ...usage,
      amountMicros: -900_000_000n,
      balanceAfterMicros: 0n,
      lotId: 'P1',
      movementId: 'm-call3',
      part: 0,
      occurredAt: d('2026-11-20T12:00:00'),
    }),
    entry({
      ...usage,
      amountMicros: -100_000_000n,
      balanceAfterMicros: -100_000_000n,
      lotId: null,
      movementId: 'm-call3',
      part: 1,
      occurredAt: d('2026-11-20T12:00:00'),
    }),
    // 25 Nov: a pack bought; 100 credits of it settle the shortfall.
    entry({
      kind: 'PURCHASE',
      amountMicros: 1_000_000_000n,
      balanceAfterMicros: 900_000_000n,
      lotId: 'P3',
      movementId: 'm-p3',
      part: 0,
      occurredAt: d('2026-11-25T00:00:00'),
    }),
    entry({
      kind: 'SHORTFALL_SETTLED',
      amountMicros: 0n,
      balanceAfterMicros: 900_000_000n,
      settledMicros: 100_000_000n,
      lotId: 'P3',
      movementId: 'm-p3',
      part: 1,
      occurredAt: d('2026-11-25T00:00:00'),
    }),
    // 1 Dec, the first instant of the next period: a call of 100 credits from P3.
    entry({
      ...usage,
      amountMicros: -100_000_000n,
      balanceAfterMicros: 800_000_000n,
      lotId: 'P3',
      occurredAt: d('2026-12-01T00:00:00'),
    }),
    // Another org's grant, and an erased org's (its orgId nulled by erasure).
    entry({
      kind: 'GRANT',
      amountMicros: 7_000_000n,
      balanceAfterMicros: 7_000_000n,
      lotId: 'GX',
      orgId: OTHER,
      occurredAt: d('2026-11-05T00:00:00'),
    }),
    entry({
      kind: 'GRANT',
      amountMicros: 7_000_000n,
      balanceAfterMicros: 7_000_000n,
      lotId: 'GX',
      orgId: null,
      reason: '=cmd|calc',
      occurredAt: d('2026-11-06T00:00:00'),
    }),
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTenancy.multi = true;
  seed();
  mockPrisma.billingLedgerEntry.findMany.mockImplementation(
    (args: { where: Where; take: number }) => {
      const rows = db.entries
        .filter((e) => matches(e as unknown as Record<string, unknown>, args.where))
        .sort(
          (a, b) =>
            a.occurredAt.getTime() - b.occurredAt.getTime() ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        );
      return Promise.resolve(rows.slice(0, args.take));
    }
  );
  const byIn =
    <T extends Record<string, unknown>>(rows: T[], key: string) =>
    (args: { where: Where }) =>
      Promise.resolve(
        rows.filter((row) => matches(row, { [key]: (args.where as Record<string, unknown>)[key] }))
      );
  mockPrisma.billingLot.findMany.mockImplementation(byIn(db.lots, 'id'));
  mockPrisma.priceBookVersion.findMany.mockImplementation(byIn(db.versions, 'id'));
  mockPrisma.org.findMany.mockImplementation(byIn(db.orgs, 'id'));
  mockPrisma.orgBillingAccount.findMany.mockImplementation(byIn(db.accounts, 'orgId'));
});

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

async function exportCsv(filter: LedgerExportFilter, size?: number): Promise<string> {
  const stream = csvStream(LEDGER_EXPORT_COLUMNS, ledgerExportPages(filter, CREDITS, size));
  const bytes = await new Response(stream).arrayBuffer();
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

async function exportRows(filter: LedgerExportFilter, size?: number) {
  return parseCsv((await exportCsv(filter, size)).replace(/^\uFEFF/, ''));
}

// ---- The guide's method, step by step, as the spec words it ---------------

/** Exact value: numerator over a common denominator, summed, then rounded half up once. */
class Fraction {
  constructor(
    readonly num: bigint = 0n,
    readonly den: bigint = 1n
  ) {}
  add(num: bigint, den: bigint): Fraction {
    return new Fraction(this.num * den + num * this.den, this.den * den);
  }
  roundHalfUp(): bigint {
    return (2n * this.num + this.den) / (2n * this.den);
  }
}

const n = (cell: string) => BigInt(cell);

/** `micros × lot_money_value_minor ÷ lot_amount_micros`, added to `total`. */
function valued(total: Fraction, micros: bigint, row: Record<string, string>): Fraction {
  return total.add(micros * n(row.lot_money_value_minor), n(row.lot_amount_micros));
}

/** 1. Value used in a period. */
function valueUsed(rows: Record<string, string>[]): bigint {
  let total = new Fraction();
  for (const row of rows) {
    if (['USAGE', 'ACTIVITY', 'ACTIVITY_REVERSED'].includes(row.kind) && row.lot_id !== '') {
      total = valued(total, -n(row.amount_micros), row);
    } else if (row.kind === 'SHORTFALL_SETTLED') {
      total = valued(total, n(row.settled_micros), row);
    }
  }
  return total.roundHalfUp();
}

/** 2. Value lapsed in a period. */
function valueLapsed(rows: Record<string, string>[]): bigint {
  let total = new Fraction();
  for (const row of rows)
    if (row.kind === 'EXPIRY') total = valued(total, -n(row.amount_micros), row);
  return total.roundHalfUp();
}

/** 3. Amount still owed at `at`: from an export up to `at`, rows recorded before it. */
function amountOwed(rows: Record<string, string>[], at: Date): bigint {
  const left = new Map<string, { micros: bigint; row: Record<string, string> }>();
  for (const row of rows) {
    if (row.lot_id === '' || new Date(row.recorded_at_utc).getTime() >= at.getTime()) continue;
    const lot = left.get(row.lot_id) ?? { micros: 0n, row };
    lot.micros += n(row.amount_micros) - (row.settled_micros === '' ? 0n : n(row.settled_micros));
    left.set(row.lot_id, lot);
  }
  let total = new Fraction();
  for (const { micros, row } of left.values()) total = valued(total, micros, row);
  return total.roundHalfUp();
}

const NOVEMBER = { from: d('2026-11-01T00:00:00'), to: d('2026-12-01T00:00:00') };

describe('the guide reproduces hand-computed figures', () => {
  it('value used in November: 90 + 75 + 810 + 90 = 1,065 pence', async () => {
    // 3 Nov: 500 from the grant (worth 0) and 100 of P1 (100/1000 × 900 = 90);
    // 10 Nov: 50 of P2 (50/200 × 300 = 75); 20 Nov: 900 of P1 (810), and 100
    // past the last lot, worth nothing until 25 Nov, when P3 settles it (90).
    expect(valueUsed(await exportRows({ ...NOVEMBER, orgId: ORG }))).toBe(1065n);
  });

  it('value lapsed in November: 150 of P2 at 300/200 = 225 pence', async () => {
    expect(valueLapsed(await exportRows({ ...NOVEMBER, orgId: ORG }))).toBe(225n);
  });

  it('amount owed at 1 Dec: P3 less the 100 it settled, 900 × 900/1000 = 810 pence', async () => {
    const from = d('2026-01-01T00:00:00');
    const at = NOVEMBER.to;
    expect(amountOwed(await exportRows({ from, to: at, orgId: ORG }), at)).toBe(810n);
  });

  it('amount owed at 12 Nov: 900 of P1 (810) and 150 of P2 (225) = 1,035 pence', async () => {
    const at = d('2026-11-12T00:00:00');
    expect(
      amountOwed(await exportRows({ from: d('2026-01-01T00:00:00'), to: at, orgId: ORG }), at)
    ).toBe(1035n);
  });

  it('reconciles: paid in 2,100 = used 1,065 + lapsed 225 + owed 810', async () => {
    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });
    const paid = rows
      .filter((r) => ['PURCHASE', 'OFFLINE_PURCHASE'].includes(r.kind))
      .reduce((sum, r) => sum + n(r.lot_money_value_minor), 0n);
    expect(paid).toBe(2100n);
    expect(valueUsed(rows) + valueLapsed(rows) + amountOwed(rows, NOVEMBER.to)).toBe(paid);
  });
});

describe('the columns', () => {
  it('heads the file with every documented column, in order', async () => {
    const header = (await exportCsv({ ...NOVEMBER, orgId: ORG }))
      .replace(/^\uFEFF/, '')
      .split('\r\n')[0];
    expect(header.split(',')).toEqual([
      'occurred_at_utc',
      'recorded_at_utc',
      'entry_id',
      'org_id',
      'org_name',
      'kind',
      'unit',
      'amount_micros',
      'balance_after_micros',
      'settled_micros',
      'lot_id',
      'lot_kind',
      'lot_amount_micros',
      'lot_money_value_minor',
      'lot_currency',
      'lot_expires_at_utc',
      'payment_reference',
      'price_book_version',
      'rule',
      'tier',
      'markup_bps',
      'used_fallback',
      'own_key',
      'not_charged',
      'late_version',
      'activity',
      'reason',
      'cost_log_id',
      'reverses_entry_id',
      'movement_id',
      'part',
    ]);
  });

  it('writes a usage entry with its lot, the version number and how it was priced', async () => {
    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });
    const part1 = rows.find((r) => r.movement_id === 'm-call1' && r.part === '1');
    expect(part1).toEqual(
      expect.objectContaining({
        occurred_at_utc: '2026-11-03T12:00:00.000Z',
        org_id: ORG,
        kind: 'USAGE',
        unit: 'credits',
        amount_micros: '-100000000',
        balance_after_micros: '900000000',
        lot_id: 'P1',
        lot_kind: 'PURCHASE',
        lot_amount_micros: '1000000000',
        lot_money_value_minor: '900',
        lot_currency: 'gbp',
        lot_expires_at_utc: '',
        price_book_version: '3',
        rule: 'cost_plus_markup',
        tier: 'standard',
        markup_bps: '3000',
        used_fallback: 'false',
        own_key: 'false',
        activity: 'chat',
        cost_log_id: 'cost',
      })
    );
  });

  it('shows the lot reference, the settled amount and a late charge as recorded', async () => {
    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });
    expect(rows.find((r) => r.kind === 'OFFLINE_PURCHASE')?.lot_expires_at_utc).toBe(
      '2026-11-15T00:00:00.000Z'
    );
    expect(rows.find((r) => r.kind === 'SHORTFALL_SETTLED')?.settled_micros).toBe('100000000');
    const late = rows.find((r) => r.occurred_at_utc === '2026-11-10T00:00:00.000Z');
    expect(late?.recorded_at_utc).toBe('2026-11-10T00:30:00.000Z');
    expect(rows.find((r) => r.amount_micros === '-100000000' && r.lot_id === '')).toBeDefined();
  });

  it('makes typed text safe for a spreadsheet, and leaves signed amounts as numbers', async () => {
    const text = await exportCsv(NOVEMBER);
    // An org's name, a lot's reference, an activity and a reason.
    expect(text).toContain(",'+Acme Ltd,");
    expect(text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(text).toContain(",'-report_draft,");
    expect(text).toContain(",'@goodwill,");
    expect(text).toContain(",'=cmd|calc,");
    // The amount stays a number a spreadsheet sums.
    expect(text).toContain(',-500000000,');
    expect(text).not.toContain("'-500000000");
  });
});

describe('the range', () => {
  it('includes an entry at from and leaves out one at to', async () => {
    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });
    const times = rows.map((r) => r.occurred_at_utc);
    expect(times).toContain('2026-11-01T00:00:00.000Z');
    expect(times).not.toContain('2026-12-01T00:00:00.000Z');
    expect(times.every((t) => t >= '2026-11-01' && t < '2026-12-01')).toBe(true);
  });

  it('takes the entry at to into the next range', async () => {
    const rows = await exportRows({ from: NOVEMBER.to, to: d('2027-01-01T00:00:00'), orgId: ORG });
    expect(rows.map((r) => r.occurred_at_utc)).toEqual(['2026-12-01T00:00:00.000Z']);
  });

  it('pages by key without losing or repeating a row, entries sharing a time included', async () => {
    const whole = await exportRows(NOVEMBER);
    const paged = await exportRows(NOVEMBER, 2);
    expect(paged.map((r) => r.entry_id)).toEqual(whole.map((r) => r.entry_id));
    expect(new Set(paged.map((r) => r.entry_id)).size).toBe(whole.length);
    expect(mockPrisma.billingLedgerEntry.findMany.mock.calls.length).toBeGreaterThan(5);
  });
});

describe('one org or all', () => {
  it('reads one org as that org, and only its entries', async () => {
    const rows = await exportRows({ ...NOVEMBER, orgId: ORG });
    expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([ORG]));
    expect(mockTenancy.runAsOrg).toHaveBeenCalledWith(ORG, expect.any(Function));
    expect(mockTenancy.runAsSystem).not.toHaveBeenCalled();
  });

  it('reads every org under the system scope at multi, an erased org included, its id and name blank', async () => {
    const rows = await exportRows(NOVEMBER);
    expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([ORG, OTHER, '']));
    const erased = rows.find((r) => r.org_id === '');
    expect(erased).toEqual(
      expect.objectContaining({ org_name: '', kind: 'GRANT', amount_micros: '7000000' })
    );
    expect(rows.find((r) => r.org_id === OTHER)?.org_name).toBe('Beta');
    expect(mockTenancy.runAsSystem).toHaveBeenCalledWith(
      expect.stringContaining('ledger export'),
      expect.any(Function)
    );
  });

  it('reads every org with no scope at single tenancy', async () => {
    mockTenancy.multi = false;
    expect((await exportRows(NOVEMBER)).length).toBeGreaterThan(0);
    expect(mockTenancy.runAsSystem).not.toHaveBeenCalled();
  });
});

describe('the unit', () => {
  it('is the app’s unit key on every row, whatever currency the org’s account or lots are in', async () => {
    const tokens: AiCharging = {
      ...CREDITS,
      unit: { key: 'tokens', singular: 'token', plural: 'tokens' },
      currencies: ['eur'],
    };
    const stream = csvStream(LEDGER_EXPORT_COLUMNS, ledgerExportPages(NOVEMBER, tokens));
    const rows = parseCsv((await new Response(stream).text()).replace(/^\uFEFF/, ''));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.find((r) => r.org_id === ORG)?.unit).toBe('tokens');
    expect(rows.find((r) => r.org_id === OTHER)?.unit).toBe('tokens');
    expect(rows.every((r) => r.unit === 'tokens')).toBe(true);
    // The unit is the app's: no org's account is read for it.
    expect(mockPrisma.orgBillingAccount.findMany).not.toHaveBeenCalled();
  });
});

describe('ledgerExportFilename', () => {
  it('names the scope and the UTC dates', () => {
    expect(ledgerExportFilename(NOVEMBER)).toBe('ledger-all-orgs-2026-11-01-to-2026-12-01-utc.csv');
    expect(ledgerExportFilename({ ...NOVEMBER, orgId: ORG })).toBe(
      `ledger-${ORG}-2026-11-01-to-2026-12-01-utc.csv`
    );
  });
});
