/**
 * Whether a Prisma error is a SERIALIZABLE transaction's clash with a
 * concurrent one.
 *
 * Postgres fails the later of two transactions whose reads and writes cannot
 * be ordered as if they ran one after the other. Nothing it wrote is kept, so
 * a route answers 409 and the caller may retry.
 *
 * The clash reaches us in one of two forms, depending on where it surfaces:
 *
 * - `PrismaClientKnownRequestError` with code `P2034`, which the client raises
 *   for a clash it maps itself.
 * - The pg driver adapter's `DriverAdapterError`, whose `cause.kind` is
 *   `TransactionWriteConflict` (Postgres SQLSTATE 40001, and 40P01: the
 *   adapter maps a deadlock to the same kind, so one reads as a clash here
 *   too, which is as safe to retry). An interactive
 *   `$transaction(async (tx) => …, { isolationLevel: 'Serializable' })` on
 *   `@prisma/adapter-pg` throws this one unmapped (#1268).
 *
 * The adapter form is matched by shape, not `instanceof`, so this module needs
 * no import of `@prisma/driver-adapter-utils`.
 */

import { Prisma } from '@prisma/client';
import { isRecord } from '@/lib/utils';

export function isSerializableConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code === 'P2034';
  if (!(error instanceof Error) || error.name !== 'DriverAdapterError') return false;
  const cause: unknown = error.cause;
  return isRecord(cause) && cause.kind === 'TransactionWriteConflict';
}

/** How many times {@link retryingSerializableConflicts} tries a transaction. */
export const SERIALIZABLE_CONFLICT_ATTEMPTS = 3;

/**
 * `run`, re-run from the top when SERIALIZABLE fails it, up to `attempts`
 * times in all; then the clash is thrown. Any other error is thrown at once.
 *
 * `run` must start the whole transaction, and must reset anything it writes
 * outside it: a failed attempt kept nothing in the database, but it may have
 * filled a variable the caller reads.
 */
export async function retryingSerializableConflicts<T>(
  run: () => Promise<T>,
  attempts: number = SERIALIZABLE_CONFLICT_ATTEMPTS
): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await run();
    } catch (error) {
      if (!isSerializableConflict(error) || tries >= attempts) throw error;
    }
  }
}
