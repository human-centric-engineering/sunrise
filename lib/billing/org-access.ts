/**
 * Who may commit an org to paying (§139 t-1094, t-1225): start a checkout,
 * open the billing portal, take up the signup plan, buy a pack, or set
 * automatic top-up. By default its OWNER, acting in it, in a browser session;
 * an app may answer otherwise (`setWhoMayBuy()`).
 *
 * The authorization policy decides first, as its own resource kind
 * ({@link BILLING_RESOURCE_KIND}): the routes hand the guard
 * `{ kind: 'org.billing', id, orgId }`, which Sunrise's default policy admits
 * for the org's OWNER and ADMIN while they act in it (the ADMIN may view
 * billing, t-1095) and for a platform admin. A fork with a billing role of its
 * own answers that kind in its policy.
 *
 * Then {@link assertMayChangeBilling} narrows it. Four floors come first, and
 * no policy or app answer lifts them:
 *
 * - **Acting in the org**, in a **browser session**, and **not a support
 *   session**: the vendor's staff do not buy for a customer.
 * - **Not the install org**, which is the vendor's own and is never billed.
 *
 * Then **who may buy** (t-1225): the app's answer from `setWhoMayBuy()`
 * (`lib/billing/buyers.ts`, set in `initAppBilling()`), or, with none, the
 * org's **OWNER**. Buying or cancelling commits the org to paying, so by
 * default an ADMIN is refused, and so is a platform admin. Staff put an org on
 * a plan by hand from `/admin/orgs/[id]` instead. An answer that throws
 * refuses.
 *
 * @see .context/billing/billing.md#who-may-do-what
 */

import { ConflictError, ForbiddenError } from '@/lib/api/errors';
import { isApiKeySession } from '@/lib/auth/api-keys';
import type { AuthenticatedSession } from '@/lib/auth/guards';
import { billingBuyerSlot, mayBuyForOrg } from '@/lib/billing/buyers';
// Loaded for its wiring: it hands `lib/billing/buyers.ts` the billing init
// gate, so the app's answer is registered before it is read.
import '@/lib/billing/plans';
import { isSupportEntry } from '@/lib/auth/support-principal';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { getTenantContext } from '@/lib/tenancy/context';
import { resolveOrgResource } from '@/lib/tenancy/lifecycle';

/** The resource kind the policy is asked about for an org's billing. */
export const BILLING_RESOURCE_KIND = 'org.billing';

/** The resource the billing routes hand the guard: the org the URL names. */
export async function resolveBillingResource(
  params: unknown
): Promise<{ kind: typeof BILLING_RESOURCE_KIND; id: string; orgId: string } | null> {
  const org = await resolveOrgResource(params);
  return org ? { kind: BILLING_RESOURCE_KIND, id: org.id, orgId: org.orgId } : null;
}

/** What {@link billingGuard} returns: `withAuth`'s `resource` and `ownership` options. */
export interface BillingGuard<TParams> {
  resource: (
    request: unknown,
    context?: { params: Promise<TParams> }
  ) => ReturnType<typeof resolveBillingResource>;
  ownership: { decidedBy: 'resource'; because: string };
}

/** `withAuth`'s `resource` and `ownership` options for a billing route. */
export function billingGuard<TParams>(because: string): BillingGuard<TParams> {
  return {
    resource: async (_request: unknown, context?: { params: Promise<TParams> }) =>
      resolveBillingResource(await context?.params),
    ownership: { decidedBy: 'resource' as const, because },
  };
}

/**
 * Refuse anyone who may not commit the org to paying: the four floors, then
 * who may buy (the app's answer, or the org's OWNER).
 */
export function assertMayChangeBilling(session: AuthenticatedSession, orgId: string): void {
  if (isApiKeySession(session)) {
    throw new ForbiddenError("Changing an organisation's billing requires a browser session");
  }
  if (isSupportEntry(getTenantContext())) {
    throw new ForbiddenError("Support staff cannot change an organisation's billing");
  }
  if (session.principal.orgId !== orgId) {
    throw new ForbiddenError('Switch to this organisation to change its billing');
  }
  if (orgId === INSTALL_ORG_ID) {
    throw new ConflictError('The install organisation is not billed', { reason: 'install_org' });
  }
  const { userId, orgRole } = session.principal;
  if (!mayBuyForOrg({ userId, orgId, orgRole: orgRole ?? null })) {
    // Sunrise's rule names itself; an app's own answer is the app's to explain.
    throw new ForbiddenError(
      billingBuyerSlot().answer === null
        ? 'Only an owner of this organisation can change its billing'
        : "You may not change this organisation's billing"
    );
  }
}
