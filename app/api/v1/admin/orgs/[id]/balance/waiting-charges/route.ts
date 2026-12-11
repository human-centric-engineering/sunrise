/**
 * Write off an org's AI charges that failed and wait (§144 t-1233,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`)
 *
 * POST /api/v1/admin/orgs/[id]/balance/waiting-charges —
 *      `{ costLogIds, reason }`: one waiting charge or several, named by their
 *      cost rows as the staff balance read (`GET …/balance`, `waitingCharges`)
 *      listed them, at most 100. Each gets a USAGE entry of zero whose
 *      `notCharged` is `written_off`, with the reason, so it is never retried
 *      and the ledger's CSV shows it. Answers 201 `{ lotId: null, entryIds,
 *      balanceAfterMicros, writtenOff }`; 400 when any of them is no longer
 *      waiting (charged or written off since), writing off none.
 *
 * Platform admin only, from the install org; audited
 * (`org.balance.charges_written_off`). 409 `ai_charging_off`. Under every
 * way to charge, postpaid included.
 */

import { writeOffWaitingCharges } from '@/lib/billing/balance/staff';
import { staffBalanceRoute } from '@/lib/billing/balance/staff-route';
import { writeOffWaitingChargesSchema } from '@/lib/validations/balance';

export const POST = staffBalanceRoute({
  action: 'org.balance.charges_written_off',
  logLine: 'Org waiting AI charges written off',
  schema: writeOffWaitingChargesSchema,
  act: (orgId, body) => writeOffWaitingCharges(orgId, body),
  audit: (body) => ({ costLogIds: body.costLogIds, reason: body.reason }),
});
