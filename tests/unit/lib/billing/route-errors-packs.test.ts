/**
 * Unit Tests: packCheckoutErrorResponse in lib/billing/route-errors.ts (§144 t-1217)
 *
 * Real `errorResponse` and `PackCheckoutError`; one row per code.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/billing/plans', () => ({ aiCharging: vi.fn() }));

import { PackCheckoutError, type PackCheckoutErrorCode } from '@/lib/billing/balance/packs';
import { packCheckoutErrorResponse } from '@/lib/billing/route-errors';

interface Body {
  success: boolean;
  error: {
    code: string;
    message: string;
    details?: { reason?: string; errors?: { path: string; message: string }[] };
  };
}

async function answer(code: PackCheckoutErrorCode) {
  const res = packCheckoutErrorResponse(new PackCheckoutError(code, `sentence for ${code}`));
  return { status: res.status, body: JSON.parse(await res.text()) as Body };
}

describe('packCheckoutErrorResponse', () => {
  it.each([
    'BILLING_OFF',
    'AI_CHARGING_OFF',
    'NOT_PREPAID',
    'PROVIDER_CANNOT',
    'NOT_PURCHASABLE',
    'PRICE_MISSING',
    'TAX_UNSUPPORTED',
    'CHECKOUT_OPEN',
  ] as const)(
    'answers %s with 409 CONFLICT and its lower-cased code as the reason',
    async (code) => {
      const { status, body } = await answer(code);

      expect(status).toBe(409);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('CONFLICT');
      expect(body.error.message).toBe(`sentence for ${code}`);
      expect(body.error.details).toEqual({ reason: code.toLowerCase() });
    }
  );

  it('answers UNKNOWN_PACK with 400 VALIDATION_ERROR naming the packKey field', async () => {
    const { status, body } = await answer('UNKNOWN_PACK');

    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toEqual({
      errors: [{ path: 'packKey', message: 'sentence for UNKNOWN_PACK' }],
    });
  });

  it('answers ORG_NOT_FOUND with 404 NOT_FOUND and no details', async () => {
    const { status, body } = await answer('ORG_NOT_FOUND');

    expect(status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error).not.toHaveProperty('details');
  });
});
