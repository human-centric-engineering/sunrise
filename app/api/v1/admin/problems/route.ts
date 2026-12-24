/**
 * Find a failure by its reference, in every org (sunrise#1560, t-1269)
 *
 * GET /api/v1/admin/problems?reference=K7QM-3XTP&page&limit — each entry under
 *     that reference, newest first, with its org, its time and its request id,
 *     which finds the server's log lines. Usually one; a page that fails the
 *     same way again repeats its reference, so it is a list.
 *
 * Platform staff only: it crosses orgs, and the request id is for whoever runs
 * the install. The reference is required, so this is a lookup and not a way to
 * browse every org's log.
 */

import { getRouteLogger } from '@/lib/api/context';
import { paginatedResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { findProblemsByReference } from '@/lib/problem-log/read';
import { findProblemsQuerySchema } from '@/lib/validations/tenancy';

export const GET = withAdminAuth(
  async (request, session) => {
    const query = validateQueryParams(new URL(request.url).searchParams, findProblemsQuerySchema);
    const { problems, total } = await findProblemsByReference(query);
    // `reference` is this line's subject, not its own failure's.
    const log = await getRouteLogger(request);
    log.info('Problem reference looked up in every org', {
      userId: session.user.id,
      lookedUp: query.reference,
      found: total,
    });
    return paginatedResponse(problems, { page: query.page, limit: query.limit, total });
  },
  {
    // Ownership: no ownership decision — a vendor surface, platform admin only. See RouteOwnership in lib/auth/guards.ts.
    ownership: {
      decidedBy: 'nothing',
      because:
        'Platform staff finding a failure by the reference someone gave them: an entry is an org’s, not any user’s, and the guard already limits this to platform admins.',
    },
  }
);
