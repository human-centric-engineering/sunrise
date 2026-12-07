/**
 * The billing exports' streamed CSV writer (§144 t-1222, shared by t-1221's
 * AI charges export).
 *
 * **Streamed, never built in memory.** The body is a `ReadableStream` that
 * asks for the next page only when the reader has taken the last one, so a
 * ledger of millions of rows costs one page of memory. Pages come from an
 * async iterator the caller writes, paging by key.
 *
 * **What a cell is decides how it is written.** A column is one of:
 *
 * - `text`: anything a person may have typed (an org's name, a reason, an
 *   activity label, a reference) and every id or key. It goes through
 *   `csvEscape()`, which neutralises a leading `=`, `+`, `-`, `@`, tab or CR
 *   so a spreadsheet does not run it as a formula, and quotes it as RFC 4180
 *   asks.
 * - `number`: a whole number (a signed amount in micros, money in minor
 *   units). Written as its digits with its sign, never prefixed: `-5473000`
 *   is an amount, and a quote mark in front would turn it into text an
 *   accountant cannot sum. A value that is not a whole number throws, so text
 *   can never reach a spreadsheet through a number column.
 * - `date`: ISO 8601 in UTC (`2026-12-07T10:00:00.000Z`).
 * - `bool`: `true` or `false`.
 *
 * A null cell is empty in every kind.
 *
 * **A failure part-way** errors the stream, so the client sees a broken
 * transfer (curl exits non-zero) rather than a short file that looks whole.
 * The status and headers are already sent by then; a page that fails before
 * anything is written still errors the body.
 */

import { csvEscape } from '@/lib/api/csv';
import { logger } from '@/lib/logging';

/** How a column's cells are written. */
export type CsvKind = 'text' | 'number' | 'date' | 'bool';

/** One column: its header, how its cells are written, and how a row gives its cell. */
export interface CsvColumn<T> {
  header: string;
  kind: CsvKind;
  cell: (row: T) => string | bigint | number | boolean | Date | null;
}

/** A UTF-8 byte order mark, so a spreadsheet reads names in any script right. */
export const CSV_BOM = '﻿';

const WHOLE_NUMBER = /^-?\d+$/;

/** Write one cell as its column's kind says. */
export function csvCell(kind: CsvKind, value: ReturnType<CsvColumn<unknown>['cell']>): string {
  if (value === null) return '';
  switch (kind) {
    case 'number': {
      const text =
        typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value))
          ? value.toString()
          : null;
      if (text === null || !WHOLE_NUMBER.test(text)) {
        throw new Error(`A number column was given ${JSON.stringify(String(value))}`);
      }
      return text;
    }
    case 'date':
      if (!(value instanceof Date)) throw new Error('A date column was given something else');
      return value.toISOString();
    case 'bool':
      if (typeof value !== 'boolean') throw new Error('A bool column was given something else');
      return value ? 'true' : 'false';
    case 'text':
      return csvEscape(String(value));
  }
}

/** One row of cells, joined. */
export function csvRow<T>(columns: readonly CsvColumn<T>[], row: T): string {
  return columns.map((column) => csvCell(column.kind, column.cell(row))).join(',');
}

/** The header row. Headers are the platform's own words, escaped all the same. */
export function csvHeader<T>(columns: readonly CsvColumn<T>[]): string {
  return columns.map((column) => csvEscape(column.header)).join(',');
}

/**
 * A streamed CSV body: the byte order mark and header first, then each page's
 * rows as the reader asks for them. `onDone` hears how many rows were
 * written, once the last page has gone, or the error that stopped it.
 */
export function csvStream<T>(
  columns: readonly CsvColumn<T>[],
  pages: AsyncIterable<readonly T[]>,
  onDone?: (outcome: { rows: number; error: unknown }) => void
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = pages[Symbol.asyncIterator]();
  let rows = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${CSV_BOM}${csvHeader(columns)}\r\n`));
    },
    async pull(controller) {
      try {
        // An empty page enqueues nothing, and a pull that enqueues nothing is
        // not called again: read on until there is a row or the end.
        for (;;) {
          const next = await iterator.next();
          if (next.done) {
            controller.close();
            onDone?.({ rows, error: null });
            return;
          }
          if (next.value.length === 0) continue;
          const text = next.value.map((row) => `${csvRow(columns, row)}\r\n`).join('');
          rows += next.value.length;
          controller.enqueue(encoder.encode(text));
          return;
        }
      } catch (error) {
        logger.error('billing: a CSV export failed part-way; the download is broken off', {
          rows,
          error: error instanceof Error ? error.message : String(error),
        });
        controller.error(error);
        onDone?.({ rows, error });
      }
    },
    async cancel() {
      // The reader went away: stop paging, and say how far it got.
      logger.info('billing: a CSV export was cancelled by the client', { rows });
      await iterator.return?.();
    },
  });
}

/** The response for a streamed CSV download, never cached. */
export function csvResponse(body: ReadableStream<Uint8Array>, filename: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}
