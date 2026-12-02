/**
 * isSerializableConflict (t-1168, #1268).
 *
 * Prisma maps a SERIALIZABLE clash on a query to P2034, but an interactive
 * `$transaction` on the pg driver adapter can throw the adapter's own
 * `DriverAdapterError` unmapped (seen at commit in a fork on 0.19.0). Both
 * forms must read as a conflict, so callers answer 409 or retry.
 */
import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  isSerializableConflict,
  retryingSerializableConflicts,
  SERIALIZABLE_CONFLICT_ATTEMPTS,
} from '@/lib/db/serializable-conflict';

/**
 * The pg adapter's error as @prisma/driver-adapter-utils 7.10.1 builds it
 * (`class DriverAdapterError extends Error { name = 'DriverAdapterError' }`,
 * the mapped error as `cause`). Built by shape: the package is not one this
 * repo declares, only one @prisma/adapter-pg brings.
 */
function driverAdapterError(cause: unknown): Error {
  const error = new Error('TransactionWriteConflict', { cause });
  error.name = 'DriverAdapterError';
  return error;
}

function knownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: '7.10.1' });
}

describe('isSerializableConflict', () => {
  it('recognises the client-mapped P2034 form', () => {
    expect(isSerializableConflict(knownError('P2034'))).toBe(true);
  });

  it("recognises the pg driver adapter's unmapped TransactionWriteConflict", () => {
    expect(isSerializableConflict(driverAdapterError({ kind: 'TransactionWriteConflict' }))).toBe(
      true
    );
  });

  it('rejects another known request error', () => {
    expect(isSerializableConflict(knownError('P2025'))).toBe(false);
  });

  it('rejects a DriverAdapterError of another kind', () => {
    const error = driverAdapterError({
      kind: 'UniqueConstraintViolation',
      constraint: { fields: ['slug'] },
    });

    expect(isSerializableConflict(error)).toBe(false);
  });

  it('rejects a DriverAdapterError-named error with no cause', () => {
    const error = new Error('TransactionWriteConflict');
    error.name = 'DriverAdapterError';

    expect(isSerializableConflict(error)).toBe(false);
  });

  it('rejects a plain Error and non-errors', () => {
    expect(isSerializableConflict(new Error('TransactionWriteConflict'))).toBe(false);
    expect(
      isSerializableConflict({
        name: 'DriverAdapterError',
        cause: { kind: 'TransactionWriteConflict' },
      })
    ).toBe(false);
    expect(isSerializableConflict(null)).toBe(false);
    expect(isSerializableConflict(undefined)).toBe(false);
  });
});

describe('retryingSerializableConflicts', () => {
  it('re-runs after a clash and returns what the run that commits returns', async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(knownError('P2034'))
      .mockRejectedValueOnce(driverAdapterError({ kind: 'TransactionWriteConflict' }))
      .mockResolvedValue('committed');

    await expect(retryingSerializableConflicts(run)).resolves.toBe('committed');
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('throws the clash once every attempt has clashed', async () => {
    const clash = knownError('P2034');
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(clash);

    await expect(retryingSerializableConflicts(run)).rejects.toBe(clash);
    expect(run).toHaveBeenCalledTimes(SERIALIZABLE_CONFLICT_ATTEMPTS);
  });

  it('honours a caller-given number of attempts', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(knownError('P2034'));

    await expect(retryingSerializableConflicts(run, 5)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(5);
  });

  it('throws any other error at once, without retrying', async () => {
    const other = knownError('P2002');
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(other);

    await expect(retryingSerializableConflicts(run)).rejects.toBe(other);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
