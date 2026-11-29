/**
 * The question `withAdminAuth` asks the authorization policy, askable away
 * from a request (t-1132).
 *
 * The guard builds a route's scope with {@link tierScope} and asks
 * `canAdminister` inside the org it entered. {@link adminRouteAdmits} asks the
 * same question with the same builder, so a caller that must re-check an
 * admission later gets the route's own answer, not a copy that drifts from it.
 * The one caller today is the MCP transport: a key runs every call as its
 * creator, so it works only while the creator could still mint it.
 *
 * Platform-agnostic: no Next.js imports, so `lib/orchestration/mcp/auth.ts`
 * can use it.
 */

import { effectiveRouteTier, type DeclaredAdminTier } from '@/lib/auth/admin-tier';
import {
  canAdminister,
  type AuthorizationPrincipal,
  type AuthorizationScope,
} from '@/lib/auth/authorization';
import { closedCoreOrgTierSections } from '@/lib/auth/org-tier-admin-pages';
import { runAsOrg } from '@/lib/tenancy/context';
import type { OrgEntry } from '@/lib/tenancy/entry';

/**
 * The `tier` a route passes the policy: what it declared, unless the fork
 * closed the core section the route is in (t-929,
 * `closeCoreOrgTierSection()`), when it is the platform's like any undeclared
 * route. Read from the same registration as the pages and the nav, so the
 * three agree. With nothing closed it is the declaration, unchanged.
 */
export function tierScope(
  declared: DeclaredAdminTier | undefined,
  requires: string | undefined,
  pathname: string | undefined
): { tier?: DeclaredAdminTier; requires?: string } {
  // An undeclared route is the platform's whatever is closed: no need to run
  // the fork's init to learn that.
  if (!declared) return {};
  const tier = effectiveRouteTier(declared, pathname, closedCoreOrgTierSections());
  if (!tier) return {};
  // A requirement narrows the tier, so it goes where the tier goes: a route
  // that is the platform's (undeclared, or in a closed section) carries none.
  return requires === undefined ? { tier } : { tier, requires };
}

/**
 * Would `withAdminAuth` admit `principal`, entered in `entry`, to a route that
 * declares `route` and names no resource? Asked inside the org, as the guard
 * asks it, because the policy may read the org's own state (its entitlements,
 * a member's tier grant). The context carries `entry.source` (for the MCP
 * transport, `'mcp-key'`), so a policy that reads `getTenantContext()`
 * sees which credential is asking; one that decides from `principal` and
 * `scope` alone, as the default does, answers as it does for the route.
 *
 * Build `principal` as the guard would for that person's own session: their
 * platform role through `presentedRole` for the entered org, the org facts
 * from `entry`, `credential: 'session'`. The question is whether the person
 * could do it, not the credential asking.
 */
export async function adminRouteAdmits(
  principal: AuthorizationPrincipal,
  entry: OrgEntry,
  route: { tier?: DeclaredAdminTier; requires?: string; pathname: string }
): Promise<boolean> {
  const scope: AuthorizationScope = {
    org: entry.orgId,
    ...tierScope(route.tier, route.requires, route.pathname),
  };
  return runAsOrg(entry.orgId, () => canAdminister(principal, null, scope), {
    source: entry.source,
    role: entry.role,
    ...(entry.support ? { support: entry.support } : {}),
  });
}
