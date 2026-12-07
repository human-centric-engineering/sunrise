/**
 * Unit Tests: balanceErrorResponse in lib/billing/route-errors.ts (§144 t-1216)
 *
 * Real `errorResponse` and `BalanceError`; only the app's charging choice is
 * mocked, since it decides which reason a NOT_PREPAID refusal names.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', () => ({ aiCharging: mockAiCharging }));

import { BalanceError, type BalanceErrorCode } from '@/lib/billing/balance/debit';
import { balanceErrorResponse } from '@/lib/billing/route-errors';

interface Body {
  success: boolean;
  error: {
    code: string;
    message: string;
    details?: { reason?: string; errors?: { path: string; message: string }[] };
  };
}

async function answer(code: BalanceErrorCode, message: string) {
  const res = balanceErrorResponse(new BalanceError(code, message));
  return { status: res.status, body: JSON.parse(await res.text()) as Body };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('balanceErrorResponse', () => {
  it('answers NOT_PREPAID with 409 CONFLICT and reason ai_charging_off when the app chose no way', async () => {
    mockAiCharging.mockReturnValue(null);

    const { status, body } = await answer('NOT_PREPAID', 'AI charging is off');

    expect(status).toBe(409);
    expect(body).toMatchObject({
      success: false,
      error: {
        code: 'CONFLICT',
        message: 'AI charging is off',
        details: { reason: 'ai_charging_off' },
      },
    });
  });

  it('answers NOT_PREPAID with reason not_prepaid under postpaid', async () => {
    mockAiCharging.mockReturnValue({ way: 'postpaid' });

    const { status, body } = await answer('NOT_PREPAID', 'postpaid');

    expect(status).toBe(409);
    expect(body.error.details).toEqual({ reason: 'not_prepaid' });
  });

  it('splits an INVALID message "field: text" into a path and a message', async () => {
    const { status, body } = await answer('INVALID', 'currency: the app does not bill in "jpy"');

    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toEqual({
      errors: [{ path: 'currency', message: 'the app does not bill in "jpy"' }],
    });
  });

  it('keeps later ": " in the message of an INVALID refusal', async () => {
    const { body } = await answer('INVALID', 'amount: must be: positive');

    expect(body.error.details?.errors).toEqual([{ path: 'amount', message: 'must be: positive' }]);
  });

  it('gives an INVALID message with no field an empty path', async () => {
    const { body } = await answer('INVALID', 'An adjustment down may take at most the balance');

    expect(body.error.details?.errors).toEqual([
      { path: '', message: 'An adjustment down may take at most the balance' },
    ]);
  });

  it.each<[BalanceErrorCode, string]>([
    ['ORG_NOT_FOUND', 'NOT_FOUND'],
    ['NOT_FOUND', 'NOT_FOUND'],
  ])('answers %s with 404 and no details', async (code, errorCode) => {
    const { status, body } = await answer(code, 'gone');

    expect(status).toBe(404);
    expect(body.error.code).toBe(errorCode);
    expect(body.error.details).toBeUndefined();
  });
});
