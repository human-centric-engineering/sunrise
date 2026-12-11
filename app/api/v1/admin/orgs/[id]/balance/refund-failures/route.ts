/**
 * Settle a pack's failed refund another way (§144 t-1232,
 * `.context/billing/prepaid-balances.md#refunds-and-disputes`)
 *
 * POST /api/v1/admin/orgs/[id]/balance/refund-failures —
 *      `{ paymentId, refundFailureMicros, reason }` (the mark as staff saw it:
 *      400 when it has changed since). The operator paid the customer by other
 *      means, so the credits the refund took stay taken: the payment's mark
 *      clears, with no ledger entry. Answers 201 `{ lotId: null, entryIds: [],
 *      balanceAfterMicros, refundFailure: { paymentId, micros } }`; 404 when
 *      the org's payment carries no mark. Giving the credits back instead is
 *      an adjustment naming the payment (`…/balance/adjustments`).
 *
 * Platform admin only, from the install org; audited
 * (`org.balance.refund_failure_settled`). 409 `ai_charging_off` / `not_prepaid`.
 */

import { settleRefundFailure } from '@/lib/billing/balance/staff';
import { staffBalanceRoute } from '@/lib/billing/balance/staff-route';
import { settleRefundFailureSchema } from '@/lib/validations/balance';

export const POST = staffBalanceRoute({
  action: 'org.balance.refund_failure_settled',
  logLine: 'Org pack refund failure settled another way',
  schema: settleRefundFailureSchema,
  act: (orgId, body) => settleRefundFailure(orgId, body),
  audit: (body) => ({
    paymentId: body.paymentId,
    refundFailureMicros: body.refundFailureMicros,
    reason: body.reason,
  }),
});
