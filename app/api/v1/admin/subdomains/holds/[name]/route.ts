/**
 * DELETE /api/v1/admin/subdomains/holds/[name] — clear a name's 90-day hold
 * (§140 t-1136), so it is free at once: staff returning a name they revoked,
 * or freeing an org's released name so it may release another.
 *
 * Platform-only, and only from the install organisation. Audited as
 * `subdomain_hold.clear`, with the org the hold was for.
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
import { clearSubdomainHold } from '@/lib/tenancy/subdomains';
import { subdomainNameParamSchema } from '@/lib/validations/tenancy';

export const DELETE = withAdminAuth<{ name: string }>(async (request, session, { params }) => {
  assertStaffMayChangeSubdomains(session);
  const { name } = validateQueryParams(new URLSearchParams(await params), subdomainNameParamSchema);

  const cleared = await clearSubdomainHold(name, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain_hold.clear',
    entityType: 'subdomain_hold',
    entityName: cleared.name,
    actingOrgId: cleared.orgId,
    metadata: { orgId: cleared.orgId, revoked: cleared.revoked },
    clientIp: getClientIP(request),
  });

  return successResponse({ cleared });
}, STAFF_SUBDOMAINS_OWNERSHIP);
