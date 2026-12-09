/**
 * An org's prepaid balance, as its own admins see it (§144 t-1216)
 *
 * GET /api/v1/orgs/[id]/billing/balance?limit=&cursor= — how the app charges
 *     (`prepaid_unit` with its unit's names, or `prepaid_money` with the
 *     currency), the balance, the reserve new work needs, the lots with
 *     something left, and a page of entries newest first, each with its
 *     kind, amount, the balance after it, a label and when. Amounts are
 *     decimal strings of micros. Also (t-1219): `lowBalanceMicros` (below
 *     it the org is told its balance is low; null for never), `sections`
 *     (what the app's billing page shows), `worth` (the balance in money at
 *     the price list's display value, left out entirely when the app turns
 *     it off), `packs` (on sale in the org's currency), each entry's
 *     `source` (the lot it made or drew from), a grant's `reason` unless the
 *     app turns that off, and `mayChange`: whether this viewer may buy packs
 *     and set automatic top-up (`assertMayChangeBilling()`'s answer), so the
 *     page shows those controls without testing a role.
 *
 * **Never carries vendor cost, a markup, a tier's rate or `microsPerUsd`**
 * (owner ruling, 2026-12-06): an entry's pricing stays on the staff read.
 *
 * Admission is the policy's, as for the org's billing (`org.billing`): its
 * OWNER and ADMIN while acting in it, and a platform admin. 409
 * `ai_charging_off` until the app chooses a way to charge, `not_prepaid`
 * under postpaid; 404 for an org that does not exist.
 */

import { withAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { BalanceError } from '@/lib/billing/balance/debit';
import { orgBalanceView } from '@/lib/billing/balance/staff';
import { viewerMayChangeBilling } from '@/lib/billing/balance/viewer';
import { toWire } from '@/lib/billing/balance/wire';
import { billingGuard } from '@/lib/billing/org-access';
import { balanceErrorResponse } from '@/lib/billing/route-errors';
import { balancePageQuerySchema } from '@/lib/validations/balance';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

const RESOURCE = billingGuard<{ id: string }>(
  'The policy admitted the caller to the billing of the org the URL names, and the handler reads that org’s balance only.'
);

export const GET = withAuth<{ id: string }>(async (request, session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  const page = validateQueryParams(new URL(request.url).searchParams, balancePageQuerySchema);
  try {
    const view = await orgBalanceView(id, { limit: page.limit, cursor: page.cursor });
    return successResponse({ ...toWire(view), mayChange: viewerMayChangeBilling(session, id) });
  } catch (error) {
    if (error instanceof BalanceError) return balanceErrorResponse(error);
    throw error;
  }
}, RESOURCE);
