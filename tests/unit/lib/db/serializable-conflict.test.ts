/**
 * isSerializableConflict (t-1168, #1268).
 *
 * Prisma maps a SERIALIZABLE clash on a query to P2034, but an interactive
 * `$transaction` on the pg driver adapter can throw the adapter's own
 * `DriverAdapterError` unmapped (seen at commit in a fork on 0.19.0). Both
 * forms must read as a conflict, so callers answer 409 or retry.
 */
import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { DriverAdapterError } from '@prisma/driver-adapter-utils';
import { isSerializableConflict } from '@/lib/db/serializable-conflict';

function knownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: '7.10.1' });
}

describe('isSerializableConflict', () => {
  it('recognises the client-mapped P2034 form', () => {
    expect(isSerializableConflict(knownError('P2034'))).toBe(true);
  });

  it("recognises the pg driver adapter's unmapped TransactionWriteConflict", () => {
    // The real class the adapter throws, so a change to its shape breaks this test.
    const error = new DriverAdapterError({ kind: 'TransactionWriteConflict' });

    expect(error.name).toBe('DriverAdapterError');
    expect(isSerializableConflict(error)).toBe(true);
  });

  it('recognises the adapter form by shape, without the class', () => {
    const error = new Error('TransactionWriteConflict', {
      cause: { kind: 'TransactionWriteConflict' },
    });
    error.name = 'DriverAdapterError';

    expect(isSerializableConflict(error)).toBe(true);
  });

  it('rejects another known request error', () => {
    expect(isSerializableConflict(knownError('P2025'))).toBe(false);
  });

  it('rejects a DriverAdapterError of another kind', () => {
    const error = new DriverAdapterError({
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
