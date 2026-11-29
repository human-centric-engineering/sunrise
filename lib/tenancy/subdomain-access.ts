/**
 * Who may manage an org's subdomains over `/api/v1/orgs/[id]/subdomains`
 * (§140 t-1136).
 *
 * The authorization policy decides, as its own resource kind
 * ({@link SUBDOMAINS_RESOURCE_KIND}): every route hands the guard
 * `{ kind: 'org.subdomains', id, orgId }`, and Sunrise's default policy
 * admits the org's OWNER and ADMIN while they act in it, as it does for the
 * members routes. A fork with roles of its own answers that kind in its
 * policy, and these routes follow without being touched.
 *
 * Two rules sit on top of the policy, because no policy should be able to
 * widen them:
 *
 * - **Acting in the org.** The default policy admits a platform admin to
 *   every org; here that admits them to their own org's names only. Staff
 *   act on any org's names through `/api/v1/admin/subdomains`, or enter the
 *   org through a support session.
 * - **A browser session.** No API-key scope means "manage the org's names".
 *
 * Platform staff's routes (`/api/v1/admin/subdomains`) take
 * {@link assertStaffMayChangeSubdomains} on every write.
 *
 * @see lib/tenancy/subdomains.ts — the rules each route applies
 */

import { APIError, ErrorCodes, ForbiddenError } from '@/lib/api/errors';
import { isApiKeySession } from '@/lib/auth/api-keys';
import type { AuthenticatedSession } from '@/lib/auth/guards';
import { resolveOrgResource } from '@/lib/tenancy/lifecycle';
import {
  mayChangeOrgCommercialSettings,
  SHARED_SETTINGS_REFUSAL_CODE,
} from '@/lib/tenancy/shared-settings';

/** The resource kind the policy is asked about for every route over an org's subdomains. */
export const SUBDOMAINS_RESOURCE_KIND = 'org.subdomains';

/** The resource the routes hand the guard: the org the URL names, as its subdomains. */
export async function resolveSubdomainsResource(
  params: unknown
): Promise<{ kind: typeof SUBDOMAINS_RESOURCE_KIND; id: string; orgId: string } | null> {
  const org = await resolveOrgResource(params);
  return org ? { kind: SUBDOMAINS_RESOURCE_KIND, id: org.id, orgId: org.orgId } : null;
}

/** `withAuth`'s `resource` and `ownership` options for these routes, with the route's own reason. */
export function subdomainsGuard<TParams>(because: string): {
  resource: (
    request: unknown,
    context?: { params: Promise<TParams> }
  ) => ReturnType<typeof resolveSubdomainsResource>;
  ownership: { decidedBy: 'resource'; because: string };
} {
  return {
    resource: async (_request, context) => resolveSubdomainsResource(await context?.params),
    ownership: { decidedBy: 'resource', because },
  };
}

/**
 * Refuse a caller the policy admitted who may still not manage this org's
 * names: an API key, or someone not acting in the org. See the module header.
 */
export function assertActsForOrgSubdomains(session: AuthenticatedSession, orgId: string): void {
  if (isApiKeySession(session)) {
    throw new ForbiddenError('Managing an organisation’s subdomains requires a browser session');
  }
  if (session.principal.orgId !== orgId) {
    throw new ForbiddenError('Switch to this organisation to manage its subdomains');
  }
}

/** The words a platform admin sees when a customer org's context tries a staff change. */
const STAFF_REFUSAL =
  'Subdomain reviews, revocations and blocked names can only be changed from the install organisation. Switch to the install organisation to make this change.';

/**
 * Refuse a staff change to subdomains made from inside a customer's org, as
 * meter limits are refused (`mayChangeOrgCommercialSettings`): whoever
 * administers that org could otherwise approve its own held name or free a
 * name it was refused. Reads are allowed from anywhere `withAdminAuth` admits.
 */
export function assertStaffMayChangeSubdomains(session: AuthenticatedSession): void {
  if (mayChangeOrgCommercialSettings(session.principal.credential)) return;
  throw new APIError(STAFF_REFUSAL, ErrorCodes.FORBIDDEN, 403, {
    reason: SHARED_SETTINGS_REFUSAL_CODE,
  });
}

/** `withAdminAuth`'s ownership option for the staff routes. */
export const STAFF_SUBDOMAINS_OWNERSHIP = {
  // Ownership: no ownership decision — a vendor surface, platform admin only. See RouteOwnership in lib/auth/guards.ts.
  ownership: {
    decidedBy: 'nothing',
    because:
      'Platform staff managing the install’s namespace of org subdomains: a name is an org’s, not any user’s, and the guard already limits this to platform admins.',
  },
} as const;
