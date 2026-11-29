/**
 * POST /api/v1/admin/subdomains/[subdomainId]/refuse — refuse a name held for
 * review (§140 t-1136). It was never live, so it is freed with no hold. The
 * body is `{ reason }`, kept on the audit entry (t-1137): the row itself is
 * deleted, so the audit log is the only record of why.
 *
 * Platform-only, and only from the install organisation
 * (`assertStaffMayChangeSubdomains`). Audited as `subdomain.refuse`. The rules are
 * `lib/tenancy/subdomains.ts`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import {
  assertStaffMayChangeSubdomains,
  STAFF_SUBDOMAINS_OWNERSHIP,
} from '@/lib/tenancy/subdomain-access';
import { refuseSubdomain } from '@/lib/tenancy/subdomains';
import { refuseSubdomainSchema, subdomainIdParamSchema } from '@/lib/validations/tenancy';

export const POST = withAdminAuth<{ subdomainId: string }>(async (request, session, { params }) => {
  assertStaffMayChangeSubdomains(session);
  const { subdomainId } = validateQueryParams(
    new URLSearchParams(await params),
    subdomainIdParamSchema
  );
  const { reason } = await validateRequestBody(request, refuseSubdomainSchema);

  const result = await refuseSubdomain(subdomainId, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain.refuse',
    entityType: 'subdomain',
    entityId: subdomainId,
    entityName: result.name,
    actingOrgId: result.orgId,
    metadata: { orgId: result.orgId, reason },
    clientIp: getClientIP(request),
  });

  return successResponse({ refused: result });
}, STAFF_SUBDOMAINS_OWNERSHIP);
