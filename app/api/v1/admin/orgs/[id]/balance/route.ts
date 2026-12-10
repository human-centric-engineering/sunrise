/**
 * One org's prepaid balance, for platform staff (§144 t-1216,
 * `.context/billing/prepaid-balances.md#grants-adjustments-and-offline-purchases`)
 *
 * GET /api/v1/admin/orgs/[id]/balance?limit=&cursor= — the account (currency,
 *     balance, the sweep's watermark), every lot, and a page of ledger
 *     entries newest first, each with how it was priced; and whether this
 *     caller may grant, adjust or record a purchase. Amounts are decimal
 *     strings of micros. Also (t-1219): `way` and `unit`, the reserve, what
 *     the balance is worth at the price list's display value, each lot's
 *     pack payment (paid, tax, refunded, disputed), each entry's `costUsd`
 *     from its cost row, and `group=` to list one kind of movement only
 *     (`ai_use`, `purchases`, `grants_adjustments`, `expiry`,
 *     `refunds_disputes`).
 *
 * Platform admin only. 409 `ai_charging_off` until the app chooses a way to
 * charge. Under postpaid there is no balance: the account and the entries
 * are answered, with no lots (t-1219; it answered `not_prepaid` before).
 */

import { z } from 'zod';

import { successResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { BalanceError } from '@/lib/billing/balance/debit';
import { staffBalanceView } from '@/lib/billing/balance/staff';
import { toWire } from '@/lib/billing/balance/wire';
import { PRICE_BOOK_PLATFORM_ONLY } from '@/lib/billing/price-book-routes';
import { balanceErrorResponse } from '@/lib/billing/route-errors';
import { mayChangeOrgCommercialSettings } from '@/lib/tenancy/shared-settings';
import { ENTRY_GROUPS, isEntryGroup } from '@/lib/billing/balance/entry-groups';
import { balancePageQuerySchema } from '@/lib/validations/balance';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

const groupQuerySchema = z.object({
  group: z
    .string()
    .refine(isEntryGroup, `Must be one of ${Object.keys(ENTRY_GROUPS).join(', ')}`)
    .optional(),
});

export const GET = withAdminAuth<{ id: string }>(async (request, session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  const query = new URL(request.url).searchParams;
  const page = validateQueryParams(query, balancePageQuerySchema);
  const { group } = validateQueryParams(query, groupQuerySchema);
  try {
    const view = await staffBalanceView(id, {
      ...page,
      ...(group && isEntryGroup(group) ? { kinds: ENTRY_GROUPS[group] } : {}),
    });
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
