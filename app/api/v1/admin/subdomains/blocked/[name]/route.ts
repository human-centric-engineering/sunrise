/**
 * DELETE /api/v1/admin/subdomains/blocked/[name] — unblock a name (§140
 * t-1136). It is then claimable, subject to every other rule, a hold
 * included.
 *
 * Platform-only, and only from the install organisation. Audited as
 * `subdomain_name.unblock`.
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
import { unblockSubdomainName } from '@/lib/tenancy/subdomains';
import { subdomainNameParamSchema } from '@/lib/validations/tenancy';

export const DELETE = withAdminAuth<{ name: string }>(async (request, session, { params }) => {
  assertStaffMayChangeSubdomains(session);
  const { name } = validateQueryParams(new URLSearchParams(await params), subdomainNameParamSchema);

  const unblocked = await unblockSubdomainName(name, { userId: session.user.id });

  logAdminAction({
    userId: session.user.id,
    action: 'subdomain_name.unblock',
    entityType: 'subdomain_blocked_name',
    entityName: unblocked.name,
    clientIp: getClientIP(request),
  });

  return successResponse({ unblocked });
}, STAFF_SUBDOMAINS_OWNERSHIP);
