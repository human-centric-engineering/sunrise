/**
 * Unit Tests: the billing exports' streamed CSV writer (§144 t-1222)
 *
 * Real `csvEscape`; the logger is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLogger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

import {
  CSV_BOM,
  csvCell,
  csvHeader,
  csvResponse,
  csvRow,
  csvStream,
  type CsvColumn,
} from '@/lib/billing/balance/csv';

interface Row {
  name: string | null;
  amount: bigint;
  at: Date;
  flag: boolean;
}

const COLUMNS: CsvColumn<Row>[] = [
  { header: 'name', kind: 'text', cell: (r) => r.name },
  { header: 'amount_micros', kind: 'number', cell: (r) => r.amount },
  { header: 'at_utc', kind: 'date', cell: (r) => r.at },
  { header: 'flag', kind: 'bool', cell: (r) => r.flag },
];

const AT = new Date('2026-11-01T10:00:00.000Z');

async function* pagesOf<T>(...pages: T[][]): AsyncGenerator<T[]> {
  for (const page of pages) yield page;
}

/** The body as written: `Response.text()` would drop the byte order mark. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const bytes = await new Response(stream).arrayBuffer();
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

beforeEach(() => vi.clearAllMocks());

describe('csvCell', () => {
  it.each(['=HYPERLINK("http://x")', '+1', '-2+3', '@SUM(A1)'])(
    'neutralises text that starts like a formula: %s',
    (value) => {
      expect(csvCell('text', value).replace(/^"/, '').startsWith("'")).toBe(true);
    }
  );

  it('quotes text with a comma, a quote or a line break', () => {
    expect(csvCell('text', 'a,b')).toBe('"a,b"');
    expect(csvCell('text', 'say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('text', 'two\nlines')).toBe('"two\nlines"');
  });

  it('writes a signed number as its digits, never prefixed', () => {
    expect(csvCell('number', -5_473_000n)).toBe('-5473000');
    expect(csvCell('number', 9_007_199_254_740_993n)).toBe('9007199254740993');
    expect(csvCell('number', -12)).toBe('-12');
  });

  it('refuses a number column given text or a fraction, so text never reaches one', () => {
    expect(() => csvCell('number', '=1+1')).toThrow(/number column/);
    expect(() => csvCell('number', 1.5)).toThrow(/number column/);
  });

  it('writes a date in UTC, a bool as a word, and null as empty in every kind', () => {
    expect(csvCell('date', AT)).toBe('2026-11-01T10:00:00.000Z');
    expect(csvCell('bool', true)).toBe('true');
    expect(csvCell('bool', false)).toBe('false');
    for (const kind of ['text', 'number', 'date', 'bool'] as const) {
      expect(csvCell(kind, null)).toBe('');
    }
  });

  it('refuses a date or bool column given something else', () => {
    expect(() => csvCell('date', '2026-11-01')).toThrow(/date column/);
    expect(() => csvCell('bool', 'yes')).toThrow(/bool column/);
  });
});

describe('csvRow and csvHeader', () => {
  it('joins cells in column order', () => {
    expect(csvHeader(COLUMNS)).toBe('name,amount_micros,at_utc,flag');
    expect(csvRow(COLUMNS, { name: '-Acme', amount: -1n, at: AT, flag: false })).toBe(
      "'-Acme,-1,2026-11-01T10:00:00.000Z,false"
    );
  });
});

describe('csvStream', () => {
  it('writes the BOM and header, then every page, skipping empty pages, and reports the rows', async () => {
    const onDone = vi.fn();
    const body = await readAll(
      csvStream(
        COLUMNS,
        pagesOf<Row>(
          [{ name: 'a', amount: 1n, at: AT, flag: true }],
          [],
          [{ name: null, amount: -2n, at: AT, flag: false }]
        ),
        onDone
      )
    );
    expect(body).toBe(
      `${CSV_BOM}name,amount_micros,at_utc,flag\r\n` +
        'a,1,2026-11-01T10:00:00.000Z,true\r\n' +
        ',-2,2026-11-01T10:00:00.000Z,false\r\n'
    );
    expect(onDone).toHaveBeenCalledWith({ rows: 2, error: null });
  });

  it('writes the header alone for no rows', async () => {
    expect(await readAll(csvStream(COLUMNS, pagesOf<Row>()))).toBe(
      `${CSV_BOM}name,amount_micros,at_utc,flag\r\n`
    );
  });

  it('breaks the download off when a page fails, so a short file never looks whole', async () => {
    async function* failing(): AsyncGenerator<Row[]> {
      yield [{ name: 'a', amount: 1n, at: AT, flag: true }];
      throw new Error('database gone');
    }
    const onDone = vi.fn();
    await expect(readAll(csvStream(COLUMNS, failing(), onDone))).rejects.toThrow('database gone');
    expect(onDone).toHaveBeenCalledWith({ rows: 1, error: expect.any(Error) });
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('failed part-way'),
      expect.objectContaining({ rows: 1, error: 'database gone' })
    );
  });

  it('stops paging when the reader goes away', async () => {
    let finished = false;
    async function* endless(): AsyncGenerator<Row[]> {
      try {
        for (;;) yield [{ name: 'a', amount: 1n, at: AT, flag: true }];
      } finally {
        finished = true;
      }
    }
    const reader = csvStream(COLUMNS, endless()).getReader();
    await reader.read(); // the header
    await reader.read(); // the first page
    await reader.cancel();
    expect(finished).toBe(true);
  });
});

describe('csvResponse', () => {
  it('is a CSV attachment, never cached', () => {
    const res = csvResponse(csvStream(COLUMNS, pagesOf<Row>()), 'ledger.csv');
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="ledger.csv"');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});
