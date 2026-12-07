/**
 * The HTTP answer for a refused checkout or portal (§139 t-1094), shared by
 * the two routes so a client branches on one set of reasons; and for a
 * refused price book or pricing terms operation (§144 t-1215); and for a
 * refused automatic top-up setting (§144 t-1218).
 */

import { errorResponse } from '@/lib/api/responses';
import type { BalanceError, BalanceErrorCode } from '@/lib/billing/balance/debit';
import type { PackCheckoutError, PackCheckoutErrorCode } from '@/lib/billing/balance/packs';
import type { BillingCheckoutError, BillingCheckoutErrorCode } from '@/lib/billing/checkout';
import { aiCharging } from '@/lib/billing/plans';
import type { PriceBookError, PriceBookErrorCode } from '@/lib/billing/price-book';
import type { TopUpError, TopUpErrorCode } from '@/lib/billing/balance/top-up';

const ANSWER: Record<BillingCheckoutErrorCode, { code: string; status: number }> = {
  BILLING_OFF: { code: 'CONFLICT', status: 409 },
  UNKNOWN_PLAN: { code: 'VALIDATION_ERROR', status: 400 },
  NOT_PURCHASABLE: { code: 'CONFLICT', status: 409 },
  PRICE_MISSING: { code: 'CONFLICT', status: 409 },
  ALREADY_SUBSCRIBED: { code: 'CONFLICT', status: 409 },
  NO_CUSTOMER: { code: 'CONFLICT', status: 409 },
  ORG_NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  // details.reason: `tax_unsupported` (t-1210).
  TAX_UNSUPPORTED: { code: 'CONFLICT', status: 409 },
};

export function billingErrorResponse(error: BillingCheckoutError): Response {
  const { code, status } = ANSWER[error.code];
  if (error.code === 'UNKNOWN_PLAN') {
    // A VALIDATION_ERROR's details are fields (lib/api/errors.ts).
    return errorResponse(error.message, {
      code,
      status,
      details: { errors: [{ path: 'planKey', message: error.message }] },
    });
  }
  return errorResponse(error.message, {
    code,
    status,
    details: { reason: error.code.toLowerCase() },
  });
}

const PRICE_BOOK_ANSWER: Record<PriceBookErrorCode, { code: string; status: number }> = {
  AI_CHARGING_OFF: { code: 'CONFLICT', status: 409 },
  NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  ORG_NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  DRAFT_EXISTS: { code: 'CONFLICT', status: 409 },
  NOT_A_DRAFT: { code: 'CONFLICT', status: 409 },
  CONFLICT: { code: 'CONFLICT', status: 409 },
  INVALID: { code: 'VALIDATION_ERROR', status: 400 },
};

/**
 * The HTTP answer for a refused price book or pricing terms operation (§144
 * t-1215), shared by those routes. A refusal that is about the request names
 * its fields; any other says why in `details.reason` (`ai_charging_off`,
 * `draft_exists`, `not_a_draft`, `conflict`).
 */
export function priceBookErrorResponse(error: PriceBookError): Response {
  const { code, status } = PRICE_BOOK_ANSWER[error.code];
  if (error.code === 'INVALID') {
    // A VALIDATION_ERROR's details are fields (lib/api/errors.ts).
    return errorResponse(error.message, {
      code,
      status,
      details: { errors: error.issues.map((issue) => ({ ...issue })) },
    });
  }
  if (error.code === 'NOT_FOUND' || error.code === 'ORG_NOT_FOUND') {
    return errorResponse(error.message, { code, status });
  }
  return errorResponse(error.message, {
    code,
    status,
    details: { reason: error.code.toLowerCase() },
  });
}

const BALANCE_ANSWER: Record<BalanceErrorCode, { code: string; status: number }> = {
  NOT_PREPAID: { code: 'CONFLICT', status: 409 },
  INVALID: { code: 'VALIDATION_ERROR', status: 400 },
  NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  ORG_NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
};

/**
 * The HTTP answer for a refused balance operation (§144 t-1216). With no way
 * to charge chosen it is 409 `ai_charging_off`, as every price book route
 * answers; under postpaid, 409 `not_prepaid`, since there is no balance.
 */
export function balanceErrorResponse(error: BalanceError): Response {
  const { code, status } = BALANCE_ANSWER[error.code];
  if (error.code === 'INVALID') {
    const [path, ...rest] = error.message.split(': ');
    return errorResponse(error.message, {
      code,
      status,
      details: {
        errors: [
          rest.length > 0 ? { path, message: rest.join(': ') } : { path: '', message: path },
        ],
      },
    });
  }
  if (error.code === 'NOT_PREPAID') {
    return errorResponse(error.message, {
      code,
      status,
      details: { reason: aiCharging() ? 'not_prepaid' : 'ai_charging_off' },
    });
  }
  return errorResponse(error.message, { code, status });
}

const PACK_ANSWER: Record<PackCheckoutErrorCode, { code: string; status: number }> = {
  BILLING_OFF: { code: 'CONFLICT', status: 409 },
  AI_CHARGING_OFF: { code: 'CONFLICT', status: 409 },
  NOT_PREPAID: { code: 'CONFLICT', status: 409 },
  PROVIDER_CANNOT: { code: 'CONFLICT', status: 409 },
  ORG_NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  UNKNOWN_PACK: { code: 'VALIDATION_ERROR', status: 400 },
  NOT_PURCHASABLE: { code: 'CONFLICT', status: 409 },
  PRICE_MISSING: { code: 'CONFLICT', status: 409 },
  TAX_UNSUPPORTED: { code: 'CONFLICT', status: 409 },
  CHECKOUT_OPEN: { code: 'CONFLICT', status: 409 },
};

/**
 * The HTTP answer for a refused pack checkout (§144 t-1217). An unknown pack
 * names the `packKey` field; any other refusal says why in `details.reason`
 * (`billing_off`, `ai_charging_off`, `not_prepaid`, `provider_cannot`,
 * `not_purchasable`, `price_missing`, `tax_unsupported`, `checkout_open`),
 * with a sentence the owner can act on.
 */
export function packCheckoutErrorResponse(error: PackCheckoutError): Response {
  const { code, status } = PACK_ANSWER[error.code];
  if (error.code === 'UNKNOWN_PACK') {
    return errorResponse(error.message, {
      code,
      status,
      details: { errors: [{ path: 'packKey', message: error.message }] },
    });
  }
  if (error.code === 'ORG_NOT_FOUND') return errorResponse(error.message, { code, status });
  return errorResponse(error.message, {
    code,
    status,
    details: { reason: error.code.toLowerCase() },
  });
}

const TOP_UP_ANSWER: Record<TopUpErrorCode, { code: string; status: number }> = {
  BILLING_OFF: { code: 'CONFLICT', status: 409 },
  AI_CHARGING_OFF: { code: 'CONFLICT', status: 409 },
  NOT_PREPAID: { code: 'CONFLICT', status: 409 },
  PROVIDER_CANNOT: { code: 'CONFLICT', status: 409 },
  ORG_NOT_FOUND: { code: 'NOT_FOUND', status: 404 },
  UNKNOWN_PACK: { code: 'VALIDATION_ERROR', status: 400 },
  NOT_PURCHASABLE: { code: 'CONFLICT', status: 409 },
  INVALID: { code: 'VALIDATION_ERROR', status: 400 },
  TERMS_CHANGED: { code: 'CONFLICT', status: 409 },
};

/**
 * The HTTP answer for a refused automatic top-up setting (§144 t-1218). A
 * refusal about a field names it (`packKey`, `thresholdMicros`,
 * `monthlyMaximumMinor`); any other says why in `details.reason`
 * (`billing_off`, `ai_charging_off`, `not_prepaid`, `provider_cannot`,
 * `not_purchasable`, `terms_changed`), with a sentence the owner can act on.
 */
export function topUpErrorResponse(error: TopUpError): Response {
  const { code, status } = TOP_UP_ANSWER[error.code];
  if (error.code === 'UNKNOWN_PACK' || error.code === 'INVALID') {
    return errorResponse(error.message, {
      code,
      status,
      details: { errors: [{ path: error.field ?? '', message: error.message }] },
    });
  }
  if (error.code === 'ORG_NOT_FOUND') return errorResponse(error.message, { code, status });
  return errorResponse(error.message, {
    code,
    status,
    details: { reason: error.code.toLowerCase() },
  });
}
