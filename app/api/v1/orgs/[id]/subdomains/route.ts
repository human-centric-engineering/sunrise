/**
 * An org's subdomains (§140 t-1136)
 *
 * GET  /api/v1/orgs/[id]/subdomains — the org's names (primary first), the
 *      names it holds after releasing them, and its `subdomains` limit.
 * POST /api/v1/orgs/[id]/subdomains — claim a name: `{ name }`. Claiming a
 *      name the org released inside its 90-day hold takes it back
 *      (`reclaimed: true`). A name the app's check sends to review is created
 *      `HELD_FOR_REVIEW` and does not resolve until platform staff approve it.
 *
 * A refused claim is a 409 with `details.reason` `not_allowed`, `taken` or
 * `not_available_yet`, never which list matched. An org at its limit is a
 * 403 with `details.reason` `meter_limit_reached`. Claims are capped at 10
 * an hour per org on top of the section's rate limit.
 *
 * Admission: the policy, about `{ kind: 'org.subdomains' }` (by default the
 * org's OWNER and ADMIN), and the caller must be acting in this org with a
 * browser session (`lib/tenancy/subdomain-access.ts`). The rules are
 * `lib/tenancy/subdomains.ts`; the spec is `.context/tenancy/domains.md`.
 */

import { withAuth } from '@/lib/auth/guards';
import { getRouteLogger } from '@/lib/api/context';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { createRateLimitResponse, subdomainClaimLimiter } from '@/lib/security/rate-limit';
import { assertActsForOrgSubdomains, subdomainsGuard } from '@/lib/tenancy/subdomain-access';
import { claimSubdomain, listOrgSubdomains } from '@/lib/tenancy/subdomains';
import { claimSubdomainSchema, orgIdParamSchema } from '@/lib/validations/tenancy';

const RESOURCE = subdomainsGuard<{ id: string }>(
  'The policy admitted the caller to the subdomains of the org the URL names; the handler reads and claims names for that org only, in its own scope.'
);

export const GET = withAuth<{ id: string }>(async (_request, session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  assertActsForOrgSubdomains(session, id);
  return successResponse({ orgId: id, ...(await listOrgSubdomains(id)) });
}, RESOURCE);

export const POST = withAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  assertActsForOrgSubdomains(session, id);
  const { name } = await validateRequestBody(request, claimSubdomainSchema);

  const limit = subdomainClaimLimiter.check(`subdomain-claim:org:${id}`);
  if (!limit.success) {
    log.warn('Subdomain claim rate-limited', { orgId: id, userId: session.user.id });
    return createRateLimitResponse(limit);
  }

  const { subdomain, reclaimed } = await claimSubdomain(id, name, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: reclaimed ? 'subdomain.reclaim' : 'subdomain.claim',
    entityType: 'subdomain',
    entityId: subdomain.id,
    entityName: subdomain.name,
    actingOrgId: id,
    metadata: { orgId: id, status: subdomain.status, primary: subdomain.primary },
    clientIp: getClientIP(request),
  });

  return successResponse({ subdomain, reclaimed }, undefined, { status: 201 });
}, RESOURCE);
