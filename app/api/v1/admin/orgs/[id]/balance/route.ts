/**
 * One org's prepaid balance, for platform staff (§144 t-1216,
 * `.context/billing/prepaid-balances.md#grants-adjustments-and-offline-purchases`)
 *
 * GET /api/v1/admin/orgs/[id]/balance?limit=&cursor= — the account (currency,
 *     balance, the sweep's watermark), every lot, and a page of ledger
 *     entries newest first, each with how it was priced; and whether this
 *     caller may grant, adjust or record a purchase. Amounts are decimal
 *     strings of micros.
 *
 * Platform admin only. 409 `ai_charging_off` until the app chooses a way to
 * charge, and `not_prepaid` under postpaid, where there is no balance.
 */

import { successResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { BalanceError } from '@/lib/billing/balance/debit';
import { staffBalanceView } from '@/lib/billing/balance/staff';
import { toWire } from '@/lib/billing/balance/wire';
import { PRICE_BOOK_PLATFORM_ONLY } from '@/lib/billing/price-book-routes';
import { balanceErrorResponse } from '@/lib/billing/route-errors';
import { mayChangeOrgCommercialSettings } from '@/lib/tenancy/shared-settings';
import { balancePageQuerySchema } from '@/lib/validations/balance';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

export const GET = withAdminAuth<{ id: string }>(async (request, session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  const page = validateQueryParams(new URL(request.url).searchParams, balancePageQuerySchema);
  try {
    const view = await staffBalanceView(id, page);
    return successResponse({
      orgId: id,
      ...toWire(view),
      mayChange: mayChangeOrgCommercialSettings(session.principal.credential),
    });
  } catch (error) {
    if (error instanceof BalanceError) return balanceErrorResponse(error);
    throw error;
  }
}, PRICE_BOOK_PLATFORM_ONLY);
