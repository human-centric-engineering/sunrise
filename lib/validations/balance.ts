/**
 * Request schemas for the prepaid balance routes (§144 t-1216). Amounts
 * travel as decimal strings: a JSON number loses precision past 2^53.
 */

import { z } from 'zod';

import { MAX_MOVEMENT_MICROS } from '@/lib/billing/balance/debit';
import { CURRENCY_CODE_PATTERN, isCurrencyCode } from '@/lib/billing/currency';
import { orgIdSchema } from '@/lib/validations/tenancy';

/** A whole number as a decimal string, at most 18 digits so it fits a Postgres `bigint`. */
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,17})$/;

const maxText = `at most ${MAX_MOVEMENT_MICROS.toString()} micros`;

/** Micros above zero, up to the sanity limit. */
const positiveMicros = z
  .string()
  .regex(AMOUNT_PATTERN, 'Must be a whole number above zero, as a decimal string')
  .transform((value) => BigInt(value))
  .refine((value) => value > 0n, 'Must be above zero')
  .refine((value) => value <= MAX_MOVEMENT_MICROS, `Must be ${maxText}`);

/** Micros either way, never zero: an adjustment. */
const signedMicros = z
  .string()
  .regex(/^-?(0|[1-9]\d{0,17})$/, 'Must be a whole number, as a decimal string')
  .transform((value) => BigInt(value))
  .refine((value) => value !== 0n, 'Must not be zero')
  .refine(
    (value) => value <= MAX_MOVEMENT_MICROS && value >= -MAX_MOVEMENT_MICROS,
    `Must be ${maxText} either way`
  );

const reason = z.string().trim().min(1).max(500);

/** A date in the future, or null for never. */
const expiresAt = z.coerce
  .date()
  .refine((date) => date.getTime() > Date.now(), 'Must be in the future')
  .nullable()
  .optional();

/** `POST /api/v1/admin/orgs/[id]/balance/grants`. */
export const grantBalanceSchema = z
  .object({ amountMicros: positiveMicros, reason, expiresAt })
  .strict();

/** `POST /api/v1/admin/orgs/[id]/balance/adjustments`: up (a lot) or down (drawn in debit order). */
export const adjustBalanceSchema = z.object({ amountMicros: signedMicros, reason }).strict();

/** Micros of zero or more, up to the sanity limit. */
const micros = z
  .string()
  .regex(AMOUNT_PATTERN, 'Must be a whole number of zero or more, as a decimal string')
  .transform((value) => BigInt(value))
  .refine((value) => value <= MAX_MOVEMENT_MICROS, `Must be ${maxText}`);

const recordId = z.string().trim().min(1).max(64);

/**
 * `POST /api/v1/admin/orgs/[id]/balance/refund-decisions` (t-1239): decide
 * what a refund or lost dispute does to credits (`remove`, reaching as far
 * as `reach` says, or `keep`), or settle a refund that failed after credits
 * were removed for it (`settle_failure`, giving back zero or more).
 */
export const refundDecisionSchema = z.discriminatedUnion('decision', [
  z
    .object({
      recordId,
      decision: z.literal('remove'),
      amountMicros: positiveMicros,
      reach: z.enum(['pack', 'balance', 'below_zero']),
      reason,
    })
    .strict(),
  z.object({ recordId, decision: z.literal('keep'), reason }).strict(),
  z
    .object({ recordId, decision: z.literal('settle_failure'), giveBackMicros: micros, reason })
    .strict(),
]);

/**
 * `POST /api/v1/admin/orgs/[id]/balance/waiting-charges`: write off AI charges
 * that failed and wait (t-1233), named by their cost rows as staff saw them.
 */
export const writeOffWaitingChargesSchema = z
  .object({
    costLogIds: z.array(z.string().trim().min(1).max(64)).min(1).max(100),
    reason,
  })
  .strict();

/**
 * `POST /api/v1/admin/orgs/[id]/balance/waiting-charges/retry`: try waiting AI
 * charges again now (t-1237), named by their cost rows as staff saw them.
 */
export const retryWaitingChargesSchema = z
  .object({
    costLogIds: z.array(z.string().trim().min(1).max(64)).min(1).max(100),
  })
  .strict();

/** `POST /api/v1/admin/orgs/[id]/balance/offline-purchases`. */
export const offlinePurchaseSchema = z
  .object({
    amountMicros: positiveMicros,
    /** What was paid, before tax, in minor units of `currency`. */
    moneyValueMinor: z
      .string()
      .regex(AMOUNT_PATTERN, 'Must be a whole number of zero or more, as a decimal string')
      .transform((value) => BigInt(value)),
    currency: z
      .string()
      .regex(CURRENCY_CODE_PATTERN, 'Must be a lower-case ISO 4217 currency code, such as gbp')
      .refine(isCurrencyCode, 'Not an ISO 4217 currency code'),
    /** The operator's own reference: an invoice number, a bank transfer's. */
    reference: z.string().trim().min(1).max(200),
    reason: reason.nullable().optional(),
    expiresAt,
  })
  .strict();

/** `GET …/balance`: a page of entries, newest first. */
export const balancePageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(64).optional(),
});

/**
 * An instant for an export's range: a date (`2026-12-01`, midnight UTC) or a
 * date and time with its zone. A bare local time is refused, since the file
 * is in UTC and a guess at the zone would move the range.
 */
const exportInstant = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/,
    'Must be a date (2026-12-01) or a date and time with its zone (2026-12-01T00:00:00Z)'
  )
  // A date that is not on the calendar (2026-02-30) would roll over into
  // March and move the range: refused, as is an unparseable one.
  .refine((value) => {
    const [year, month, day] = value.slice(0, 10).split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  }, 'Not a date on the calendar')
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()), 'Not a date');

function isDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * `GET /api/v1/admin/billing/ledger/export`: the range, `from` inclusive and `to` exclusive, and one org or every org.
 */
export const billingExportQuerySchema = z
  .object({
    from: exportInstant,
    to: exportInstant,
    orgId: orgIdSchema.optional(),
  })
  // Zod runs this even when a field failed: a bad date is reported as its
  // own field's issue, not thrown from here.
  .refine((query) => !isDate(query.from) || !isDate(query.to) || query.to > query.from, {
    message: 'Must be after from',
    path: ['to'],
  });
