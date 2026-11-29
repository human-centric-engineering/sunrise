/**
 * One of an org's subdomains (§140 t-1136)
 *
 * PATCH  /api/v1/orgs/[id]/subdomains/[subdomainId] — `{ primary: true }`:
 *        make this live name the org's primary, the host its links use.
 * DELETE /api/v1/orgs/[id]/subdomains/[subdomainId] — release it. A live
 *        name is held for 90 days, and the org may take it back by claiming
 *        it again; a name awaiting review is freed at once. The primary
 *        cannot be released while the org holds another live name, and a
 *        release that would leave the org more released names than its
 *        `subdomains` limit is refused.
 *
 * Admission as on `../route.ts`. An id that is not this org's is a 404.
 */

import { withAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { assertActsForOrgSubdomains, subdomainsGuard } from '@/lib/tenancy/subdomain-access';
import { releaseSubdomain, setPrimarySubdomain } from '@/lib/tenancy/subdomains';
import { orgSubdomainParamsSchema, updateSubdomainSchema } from '@/lib/validations/tenancy';

type Params = { id: string; subdomainId: string };

const RESOURCE = subdomainsGuard<Params>(
  'The policy admitted the caller to the subdomains of the org the URL names; the handler changes a name only when it is that org’s, in its own scope.'
);

export const PATCH = withAuth<Params>(async (request, session, { params }) => {
  const { id, subdomainId } = validateQueryParams(
    new URLSearchParams(await params),
    orgSubdomainParamsSchema
  );
  assertActsForOrgSubdomains(session, id);
  await validateRequestBody(request, updateSubdomainSchema);

  const subdomain = await setPrimarySubdomain(id, subdomainId, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain.set_primary',
    entityType: 'subdomain',
    entityId: subdomain.id,
    entityName: subdomain.name,
    actingOrgId: id,
    metadata: { orgId: id },
    clientIp: getClientIP(request),
  });

  return successResponse({ subdomain });
}, RESOURCE);

export const DELETE = withAuth<Params>(async (request, session, { params }) => {
  const { id, subdomainId } = validateQueryParams(
    new URLSearchParams(await params),
    orgSubdomainParamsSchema
  );
  assertActsForOrgSubdomains(session, id);

  const released = await releaseSubdomain(id, subdomainId, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain.release',
    entityType: 'subdomain',
    entityId: subdomainId,
    entityName: released.name,
    actingOrgId: id,
    metadata: { orgId: id, heldUntil: released.heldUntil?.toISOString() ?? null },
    clientIp: getClientIP(request),
  });

  return successResponse({ released });
}, RESOURCE);
