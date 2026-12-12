/**
 * Decide what a refund or lost dispute does to an org's credits (§144 t-1239,
 * `.context/billing/prepaid-balances.md#refunds-and-disputes`)
 *
 * POST /api/v1/admin/orgs/[id]/balance/refund-decisions — one of:
 *   - `{ recordId, decision: "remove", amountMicros, reach, reason }`: remove
 *     that many credits, cut to what is removable (never credits that
 *     expired, never credits already removed for the payment), from the pack
 *     only (`pack`), then the org's other credits never below zero
 *     (`balance`), or past them (`below_zero`);
 *   - `{ recordId, decision: "keep", reason }`: remove nothing;
 *   - `{ recordId, decision: "settle_failure", giveBackMicros, reason }`: a
 *     refund that failed at the provider after credits were removed for it:
 *     give back up to what was removed ("0" leaves the balance alone).
 *
 * Answers 201 `{ recordId, removedMicros | givenBackMicros, entryIds,
 * balanceAfterMicros }`. 404 for a record not this org's (or, for
 * `settle_failure`, one with no failure waiting); 409 `already_decided` once
 * decided, by anyone; 400 for a refund that failed before it was decided.
 *
 * Platform admin only, from the install org. The decision is audited in its
 * own transaction (`org.balance.refund_decided`,
 * `org.balance.refund_failure_settled`), by `decideRefund()` and
 * `settleFailedRefund()`, the same action a fork's own code calls.
 * 409 `ai_charging_off`.
 */

import { getRouteLogger } from '@/lib/api/context';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { BalanceError } from '@/lib/billing/balance/debit';
import { decideRefund, settleFailedRefund } from '@/lib/billing/balance/refund-decisions';
import { toWire } from '@/lib/billing/balance/wire';
import {
  PRICE_BOOK_PLATFORM_ONLY,
  refuseChargingWriteOutsideInstallOrg,
} from '@/lib/billing/price-book-routes';
import { balanceErrorResponse } from '@/lib/billing/route-errors';
import { getClientIP } from '@/lib/security/ip';
import { refundDecisionSchema } from '@/lib/validations/balance';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

export const POST = withAdminAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  refuseChargingWriteOutsideInstallOrg(session.principal.credential);
  const body = await validateRequestBody(request, refundDecisionSchema);
  const actor = { kind: 'staff' as const, userId: session.user.id, clientIp: getClientIP(request) };
  try {
    const result =
      body.decision === 'settle_failure'
        ? await settleFailedRefund(id, body.recordId, {
            giveBackMicros: body.giveBackMicros,
            reason: body.reason,
            actor,
          })
        : await decideRefund(id, body.recordId, {
            decision:
              body.decision === 'remove'
                ? { action: 'remove', micros: body.amountMicros, reach: body.reach }
                : { action: 'keep' },
            reason: body.reason,
            actor,
          });
    log.info('Org refund decided', {
      orgId: id,
      recordId: body.recordId,
      decision: body.decision,
      actorUserId: session.user.id,
    });
    return successResponse(toWire(result), undefined, { status: 201 });
  } catch (error) {
    if (error instanceof BalanceError) return balanceErrorResponse(error);
    throw error;
  }
}, PRICE_BOOK_PLATFORM_ONLY);
