/**
 * Record a payment an org made outside the provider (§144 t-1216)
 *
 * POST /api/v1/admin/orgs/[id]/balance/offline-purchases —
 *      `{ amountMicros, moneyValueMinor, currency, reference, reason?,
 *      expiresAt? }`. Makes a lot carrying its money value and an
 *      OFFLINE_PURCHASE entry. The currency must be the org's billing
 *      currency; an account with none yet takes this one. Answers 201
 *      `{ lotId, entryIds, balanceAfterMicros }`.
 *
 * Platform admin only, from the install org; audited
 * (`org.balance.offline_purchase`). 409 `ai_charging_off` / `not_prepaid`.
 */

import { recordOfflinePurchase } from '@/lib/billing/balance/staff';
import { staffBalanceRoute } from '@/lib/billing/balance/staff-route';
import { offlinePurchaseSchema } from '@/lib/validations/balance';

export const POST = staffBalanceRoute({
  action: 'org.balance.offline_purchase',
  logLine: 'Org offline purchase recorded',
  schema: offlinePurchaseSchema,
  act: (orgId, body) => recordOfflinePurchase(orgId, body),
  audit: (body) => ({
    amountMicros: body.amountMicros,
    moneyValueMinor: body.moneyValueMinor,
    currency: body.currency,
    reference: body.reference,
    reason: body.reason ?? null,
    expiresAt: body.expiresAt?.toISOString() ?? null,
  }),
});
