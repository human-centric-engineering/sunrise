/**
 * Start a checkout for a prepaid pack (§144 t-1217)
 *
 * POST /api/v1/orgs/[id]/billing/packs/checkout — `{ packKey }`: a hosted
 * checkout at the payment provider for one pack from the org's price list,
 * in the org's billing currency, paid once. Answers `{ url, paymentId,
 * currency, priceMinor }` (`priceMinor` a decimal string); the browser goes
 * to `url`, and the provider sends it back to the org-admin console's
 * billing page. The balance gains the pack's lot from the webhook, once the
 * provider says it is paid, never from this route.
 *
 * Only whoever may buy for the org (its OWNER, unless the app says otherwise
 * with `setWhoMayBuy()`), acting in it, in a browser session, and never in a
 * support session or the install org (`lib/billing/org-access.ts`), as a
 * subscription checkout. Refused with 409 and a sentence: billing off
 * (`billing_off`), no way to charge for AI chosen (`ai_charging_off`), AI
 * billed after the period (`not_prepaid`), a provider that cannot take a
 * one-off payment (`provider_cannot`), no price list or no price in the
 * org's currency (`not_purchasable`), a price not set up at the provider
 * (`price_missing`), a tax the provider cannot honour (`tax_unsupported`),
 * and a pack checkout of the org's still open (`checkout_open`, for 35
 * minutes: its page at the provider expires 31 minutes after it is made). An unknown pack is 400 on `packKey`. Every checkout started is
 * audited (`org.billing.pack_checkout`).
 */

import { z } from 'zod';

import { withAuth } from '@/lib/auth/guards';
import { getRouteLogger } from '@/lib/api/context';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import {
  PackCheckoutError,
  startPackCheckout,
  type PackCheckout,
} from '@/lib/billing/balance/packs';
import { assertMayChangeBilling, billingGuard } from '@/lib/billing/org-access';
import { packCheckoutErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { ENTITLEMENT_KEY_PATTERN, orgIdParamSchema } from '@/lib/validations/tenancy';

const RESOURCE = billingGuard<{ id: string }>(
  'The policy admitted the caller to the billing of the org the URL names, the handler narrows that to whoever may buy for it acting in it, and it starts a pack checkout for that org only.'
);

/** The body: the pack's key in the org's price list version. */
const packCheckoutInputSchema = z
  .object({
    packKey: z
      .string()
      .regex(
        ENTITLEMENT_KEY_PATTERN,
        'A pack key is lower-case letters, digits and underscores, starting with a letter'
      ),
  })
  .strict();

export const POST = withAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  assertMayChangeBilling(session, id);
  const { packKey } = await validateRequestBody(request, packCheckoutInputSchema);

  let checkout: PackCheckout;
  try {
    checkout = await startPackCheckout(id, packKey);
  } catch (error) {
    if (error instanceof PackCheckoutError) return packCheckoutErrorResponse(error);
    throw error;
  }

  logAdminAction({
    userId: session.user.id,
    action: 'org.billing.pack_checkout',
    entityType: 'org',
    entityId: id,
    actingOrgId: id,
    metadata: {
      pack: packKey,
      paymentId: checkout.paymentId,
      currency: checkout.currency,
      priceMinor: checkout.priceMinor.toString(),
    },
    clientIp: getClientIP(request),
  });
  log.info('Pack checkout started', {
    orgId: id,
    packKey,
    paymentId: checkout.paymentId,
    userId: session.user.id,
  });
  return successResponse({
    url: checkout.url,
    paymentId: checkout.paymentId,
    currency: checkout.currency,
    priceMinor: checkout.priceMinor.toString(),
  });
}, RESOURCE);
