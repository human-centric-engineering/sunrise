/**
 * POST /api/v1/admin/subdomains/[subdomainId]/approve — approve a name the app's
 * name check held for review (§140 t-1136). It goes live, and becomes the
 * org's primary when the org has none.
 *
 * Platform-only, and only from the install organisation
 * (`assertStaffMayChangeSubdomains`). Audited as `subdomain.approve`. The rules are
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
import { approveSubdomain } from '@/lib/tenancy/subdomains';
import { subdomainIdParamSchema } from '@/lib/validations/tenancy';

export const POST = withAdminAuth<{ subdomainId: string }>(async (request, session, { params }) => {
  assertStaffMayChangeSubdomains(session);
  const { subdomainId } = validateQueryParams(
    new URLSearchParams(await params),
    subdomainIdParamSchema
  );

  const result = await approveSubdomain(subdomainId, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain.approve',
    entityType: 'subdomain',
    entityId: subdomainId,
    entityName: result.name,
    actingOrgId: result.org.id,
    metadata: { orgId: result.org.id, primary: result.primary },
    clientIp: getClientIP(request),
  });

  return successResponse({ subdomain: result });
}, STAFF_SUBDOMAINS_OWNERSHIP);
