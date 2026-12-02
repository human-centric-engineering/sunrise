/**
 * One of an org's pending invitations, for the people who administer it (t-1172)
 *
 * DELETE /api/v1/orgs/[id]/invitations/[email] — withdraw this org's
 *        invitation for that address. The link in it stops working, and
 *        the seat it held is free again.
 *
 * Admission is the policy's, through the same org `resource` as the sibling
 * `../route.ts` (see `members/route.ts` for who the org arm admits). The
 * rules are `withdrawInvitation` in `lib/tenancy/lifecycle.ts`: only this
 * org's own invitation goes, never another org's for the same address and
 * never a platform invitation into this org (those are revoked from Users,
 * and read here as not found); and withdrawing an OWNER invitation needs
 * owner standing. Nothing here decides who may call it.
 *
 * The audit row names the org and the role the invitation granted, not the
 * address: the invitee is not the actor, and an audit row is kept after
 * erasure, so their address is not written into it. The structured log
 * line carries it, as the platform's revoke does.
 *
 * A browser session only, as on the other invitation and members routes.
 */

import { withAuth } from '@/lib/auth/guards';
import { isApiKeySession } from '@/lib/auth/api-keys';
import { successResponse } from '@/lib/api/responses';
import { ForbiddenError, ValidationError } from '@/lib/api/errors';
import { validatePathParam, validateQueryParams } from '@/lib/api/validation';
import { emailSchema } from '@/lib/validations/auth';
import { orgIdParamSchema } from '@/lib/validations/tenancy';
import { membershipActorOf, resolveOrgResource, withdrawInvitation } from '@/lib/tenancy/lifecycle';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { getRouteLogger } from '@/lib/api/context';

type Params = { id: string; email: string };

const RESOURCE = {
  resource: async (_request: unknown, context?: { params: Promise<Params> }) =>
    resolveOrgResource(await context?.params),
  ownership: {
    decidedBy: 'resource',
    because:
      'The policy admitted the caller to the org the URL names; only that resolved org’s own invitation for the address is deleted, and any other org’s, or a platform invitation, is left.',
  },
} as const;

export const DELETE = withAuth<Params>(async (request, session, { params }) => {
  const log = await getRouteLogger(request, {
    endpoint: '/api/v1/orgs/[id]/invitations/[email]',
  });

  if (isApiKeySession(session)) {
    log.warn('Rejected API-key attempt to withdraw an org invitation', {
      userId: session.user.id,
    });
    throw new ForbiddenError('Withdrawing invitations requires a browser session');
  }

  const { id, email } = await params;
  const { id: orgId } = validateQueryParams(new URLSearchParams({ id }), orgIdParamSchema);

  // Next has decoded the segment once; a second decode keeps a client that
  // double-encodes working, and a stray `%` is a bad address (#954).
  let decoded: string;
  try {
    decoded = decodeURIComponent(email);
  } catch {
    throw new ValidationError('Invalid email address', {
      email: ['The address contains a malformed percent-escape'],
    });
  }
  // The schema every invitation is created through, so the trimmed,
  // lowercased address matches the one stored.
  const address = validatePathParam(decoded, emailSchema, {
    label: 'email address',
    field: 'email',
  });

  const { withdrawn, orgRole } = await withdrawInvitation(
    orgId,
    address,
    membershipActorOf(session)
  );

  logAdminAction({
    userId: session.user.id,
    action: 'invitation.withdraw',
    entityType: 'invitation',
    actingOrgId: orgId,
    metadata: { orgId, orgRole },
    clientIp: getClientIP(request),
  });

  log.info('Org invitation withdrawn', {
    orgId,
    email: address,
    orgRole,
    withdrawn,
    actorUserId: session.user.id,
  });

  return successResponse({ orgId, email: address, withdrawn: true });
}, RESOURCE);
