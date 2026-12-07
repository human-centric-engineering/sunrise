/**
 * Request schemas for the prepaid balance routes (§144 t-1216). Amounts
 * travel as decimal strings: a JSON number loses precision past 2^53.
 */

import { z } from 'zod';

import { MAX_MOVEMENT_MICROS } from '@/lib/billing/balance/debit';
import { CURRENCY_CODE_PATTERN, isCurrencyCode } from '@/lib/billing/currency';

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
