/**
 * Every org's subdomains, for platform staff (§140 t-1136)
 *
 * GET /api/v1/admin/subdomains?status=HELD_FOR_REVIEW|LIVE&orgId&page&limit —
 *     the names in one status across every org (or the one `orgId` names),
 *     oldest first, each with its org. The review queue by default; its
 *     `meta.total` is the sidebar's count.
 *
 * Platform-only. The changes are `[subdomainId]/approve`, `/refuse` and
 * `/revoke`, `blocked/` and `holds/[name]`; the rules are
 * `lib/tenancy/subdomains.ts`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { paginatedResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { STAFF_SUBDOMAINS_OWNERSHIP } from '@/lib/tenancy/subdomain-access';
import { listSubdomainsForStaff } from '@/lib/tenancy/subdomains';
import { listStaffSubdomainsQuerySchema } from '@/lib/validations/tenancy';

export const GET = withAdminAuth(async (request) => {
  const query = validateQueryParams(
    new URL(request.url).searchParams,
    listStaffSubdomainsQuerySchema
  );
  const { subdomains, total } = await listSubdomainsForStaff(query);
  return paginatedResponse(subdomains, { page: query.page, limit: query.limit, total });
}, STAFF_SUBDOMAINS_OWNERSHIP);
