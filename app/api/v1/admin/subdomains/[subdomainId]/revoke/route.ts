/**
 * POST /api/v1/admin/subdomains/[subdomainId]/revoke — take a name from its org
 * (§140 t-1136). A live name is held for 90 days as revoked, so the org
 * cannot reclaim it; a name awaiting review is freed. Revoking the primary
 * makes the org's oldest remaining live name primary, and its owners are
 * emailed.
 *
 * Platform-only, and only from the install organisation
 * (`assertStaffMayChangeSubdomains`). Audited as `subdomain.revoke`. The rules are
 * `lib/tenancy/subdomains.ts`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import {
  assertStaffMayChangeSubdomains,
  STAFF_SUBDOMAINS_OWNERSHIP,
} from '@/lib/tenancy/subdomain-access';
import { revokeSubdomain } from '@/lib/tenancy/subdomains';
import { subdomainIdParamSchema } from '@/lib/validations/tenancy';

export const POST = withAdminAuth<{ subdomainId: string }>(async (request, session, { params }) => {
  assertStaffMayChangeSubdomains(session);
  const { subdomainId } = validateQueryParams(
    new URLSearchParams(await params),
    subdomainIdParamSchema
  );

  const result = await revokeSubdomain(subdomainId, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain.revoke',
    entityType: 'subdomain',
    entityId: subdomainId,
    entityName: result.name,
    actingOrgId: result.orgId,
    metadata: {
      orgId: result.orgId,
      wasLive: result.wasLive,
      wasPrimary: result.wasPrimary,
      newPrimary: result.newPrimary,
    },
    clientIp: getClientIP(request),
  });

  return successResponse({ revoked: result });
}, STAFF_SUBDOMAINS_OWNERSHIP);
