/**
 * An org's problem log (sunrise#1560, t-1269)
 *
 * GET /api/v1/orgs/[id]/problems?page&limit&area&code&userId&reference&from&to —
 *     what failed in the org, newest first: the reference the person was
 *     shown, the area, a plain message, when, who, and the record it was
 *     about. Every filter only narrows. Never the request id: that leads to
 *     the server's log, and only `GET /api/v1/admin/problems` gives it.
 *
 * Admission: the policy, about `{ kind: 'org.problems' }` (by default the org's
 * OWNER and ADMIN), so a fork with roles of its own can answer it. On top, the
 * caller must be acting in this org, with a browser session: every row names a
 * person, and platform staff read another org's log by entering it.
 */

import { ForbiddenError } from '@/lib/api/errors';
import { paginatedResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { isApiKeySession } from '@/lib/auth/api-keys';
import { withAuth } from '@/lib/auth/guards';
import { listProblems } from '@/lib/problem-log/read';
import { resolveOrgResource } from '@/lib/tenancy/lifecycle';
import { listOrgProblemsQuerySchema, orgIdParamSchema } from '@/lib/validations/tenancy';

export const GET = withAuth<{ id: string }>(
  async (request, session, { params }) => {
    if (isApiKeySession(session)) {
      throw new ForbiddenError('Reading the problem log requires a browser session');
    }
    const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
    if (session.principal.orgId !== id) {
      throw new ForbiddenError('Switch to this organisation to read its problem log');
    }
    const query = validateQueryParams(
      new URL(request.url).searchParams,
      listOrgProblemsQuerySchema
    );

    const { problems, total } = await listProblems(query);
    return paginatedResponse(problems, { page: query.page, limit: query.limit, total });
  },
  {
    resource: async (_request: unknown, context?: { params: Promise<{ id: string }> }) => {
      const org = await resolveOrgResource(await context?.params);
      return org ? { ...org, kind: 'org.problems' } : null;
    },
    ownership: {
      decidedBy: 'resource',
      because:
        'The policy admitted the caller to the problem log of the org the URL names, which is the org they are acting in; the read is bounded to it.',
    },
  }
);
