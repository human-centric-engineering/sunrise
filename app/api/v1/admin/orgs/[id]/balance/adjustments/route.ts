/**
 * Correct an org's balance (§144 t-1216)
 *
 * POST /api/v1/admin/orgs/[id]/balance/adjustments —
 *      `{ amountMicros: "-2000000" | "2000000", reason }`. Up makes a lot with
 *      no money value; down draws from lots in debit order and is refused
 *      (400) past what the org can spend. Answers 201 `{ lotId, entryIds,
 *      balanceAfterMicros }`.
 *      With `refundFailurePaymentId` and `refundFailureMicros` (the mark as
 *      staff saw it; 400 when it has changed since) (t-1232), an adjustment up that gives
 *      back the credits a pack's failed refund took, clearing that payment's
 *      mark in the same transaction; 404 when it carries none.
 *
 * Platform admin only, from the install org; audited (`org.balance.adjust`).
 * 409 `ai_charging_off` / `not_prepaid`.
 */

import { adjustBalance } from '@/lib/billing/balance/staff';
import { staffBalanceRoute } from '@/lib/billing/balance/staff-route';
import { adjustBalanceSchema } from '@/lib/validations/balance';

export const POST = staffBalanceRoute({
  action: 'org.balance.adjust',
  logLine: 'Org balance adjusted',
  schema: adjustBalanceSchema,
  act: (orgId, body) => adjustBalance(orgId, body),
  audit: (body) => ({
    amountMicros: body.amountMicros,
    reason: body.reason,
    ...(body.refundFailurePaymentId
      ? {
          refundFailurePaymentId: body.refundFailurePaymentId,
          refundFailureMicros: body.refundFailureMicros,
        }
      : {}),
  }),
});
