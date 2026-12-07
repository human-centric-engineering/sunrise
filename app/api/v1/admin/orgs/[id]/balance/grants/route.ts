/**
 * Give an org balance (§144 t-1216)
 *
 * POST /api/v1/admin/orgs/[id]/balance/grants —
 *      `{ amountMicros: "5000000", reason, expiresAt?: ISO date | null }`.
 *      Makes a lot with no money value and a GRANT entry; a negative balance
 *      is settled from it first. Answers 201 `{ lotId, entryIds,
 *      balanceAfterMicros }`.
 *
 * Platform admin only, from the install org; audited (`org.balance.grant`).
 * 409 `ai_charging_off` / `not_prepaid`.
 */

import { grantBalance } from '@/lib/billing/balance/staff';
import { staffBalanceRoute } from '@/lib/billing/balance/staff-route';
import { grantBalanceSchema } from '@/lib/validations/balance';

export const POST = staffBalanceRoute({
  action: 'org.balance.grant',
  logLine: 'Org balance granted',
  schema: grantBalanceSchema,
  act: (orgId, body) => grantBalance(orgId, body),
  audit: (body) => ({
    amountMicros: body.amountMicros,
    reason: body.reason,
    expiresAt: body.expiresAt?.toISOString() ?? null,
  }),
});
