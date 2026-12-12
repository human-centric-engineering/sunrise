/**
 * Try an org's waiting AI charges again, now (§144 t-1237,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`)
 *
 * POST /api/v1/admin/orgs/[id]/balance/waiting-charges/retry —
 *      `{ costLogIds }`: one waiting charge or several, named by their cost
 *      rows as the staff balance read (`GET …/balance`, `waitingCharges`)
 *      listed them, at most 100. Each is charged at once, whatever the org's
 *      status now (the use was made while it was charged). Answers 201
 *      `{ lotId: null, entryIds, balanceAfterMicros, retried }`, where each of
 *      `retried` is `{ costLogId, outcome }`: `charged` (with `amountMicros`),
 *      `already_charged`, `written_off` (staff wrote it off meanwhile),
 *      `not_charged`, or `failed` (with `code`, the
 *      error's class or code, never its message). 400 when any of them is no
 *      longer waiting, or its cost row is gone (`cost_row_missing`): none is
 *      tried.
 *
 * Platform admin only, from the install org; audited
 * (`org.balance.charges_retried`). 409 `ai_charging_off`. Under every way to
 * charge, postpaid included.
 */

import { retryWaitingCharges } from '@/lib/billing/balance/staff';
import { staffBalanceRoute } from '@/lib/billing/balance/staff-route';
import { retryWaitingChargesSchema } from '@/lib/validations/balance';

export const POST = staffBalanceRoute({
  action: 'org.balance.charges_retried',
  logLine: 'Org waiting AI charges retried',
  schema: retryWaitingChargesSchema,
  act: (orgId, body) => retryWaitingCharges(orgId, body),
  audit: (body) => ({ costLogIds: body.costLogIds }),
});
