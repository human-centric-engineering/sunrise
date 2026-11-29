/**
 * Subdomain names platform staff have blocked from every org (§140 t-1136)
 *
 * GET  /api/v1/admin/subdomains/blocked — every blocked name, with who blocked
 *      it and why.
 * POST /api/v1/admin/subdomains/blocked — block a name: `{ name, reason }`.
 *      Exact names only; patterns are the app's name check's job. An org that
 *      holds the name has it taken away in the same change, as a revocation
 *      does (`takenAway` says which org, and what became its primary).
 *
 * Platform-only; the block from the install organisation only
 * (`assertStaffMayChangeSubdomains`). Audited as `subdomain_name.block`, and
 * the taking away as `subdomain.revoke`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateRequestBody } from '@/lib/api/validation';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import {
  assertStaffMayChangeSubdomains,
  STAFF_SUBDOMAINS_OWNERSHIP,
} from '@/lib/tenancy/subdomain-access';
import { blockSubdomainName, listBlockedSubdomainNames } from '@/lib/tenancy/subdomains';
import { blockSubdomainNameSchema } from '@/lib/validations/tenancy';

export const GET = withAdminAuth(async () => {
  return successResponse({ blocked: await listBlockedSubdomainNames() });
}, STAFF_SUBDOMAINS_OWNERSHIP);

export const POST = withAdminAuth(async (request, session) => {
  assertStaffMayChangeSubdomains(session);
  const { name, reason } = await validateRequestBody(request, blockSubdomainNameSchema);

  const { blocked, takenAway } = await blockSubdomainName(name, reason, {
    userId: session.user.id,
  });

  const clientIp = getClientIP(request);
  logAdminAction({
    userId: session.user.id,
    action: 'subdomain_name.block',
    entityType: 'subdomain_blocked_name',
    entityId: blocked.id,
    entityName: blocked.name,
    metadata: { reason: blocked.reason },
    clientIp,
  });
  if (takenAway) {
    logAdminAction({
      userId: session.user.id,
      action: 'subdomain.revoke',
      entityType: 'subdomain',
      entityId: takenAway.subdomainId,
      entityName: takenAway.name,
      actingOrgId: takenAway.orgId,
      metadata: {
        orgId: takenAway.orgId,
        blocked: true,
        wasLive: takenAway.wasLive,
        wasPrimary: takenAway.wasPrimary,
        newPrimary: takenAway.newPrimary,
      },
      clientIp,
    });
  }

  return successResponse({ blocked, takenAway }, undefined, { status: 201 });
}, STAFF_SUBDOMAINS_OWNERSHIP);
