/**
 * Invite someone into an org, for the people who administer it (§111 t-813)
 *
 * POST /api/v1/orgs/[id]/invitations — `{ name, email, orgRole?, tiers? }`.
 * The invitee joins this org on acceptance, as a platform USER. `tiers` are
 * named admin tiers (t-1123) a MEMBER invitation grants: acceptance writes
 * them as the membership's grant, with the membership.
 * POST /api/v1/orgs/[id]/invitations?resend=true — re-send this org's pending
 * invitation to that email, with a new token.
 * GET /api/v1/orgs/[id]/invitations — this org's pending, unexpired
 * invitations, newest first (t-1172): email, name, org role, named tiers,
 * who sent it and when, and when it expires. A platform invitation into the
 * org is the platform's (Users) and is left out, as is a row whose metadata
 * cannot be read. Withdraw one at `./[email]` (DELETE).
 *
 * The org's own counterpart to `POST /api/v1/users/invite`, which stays the
 * platform's: that one sets a platform role and can name any org, so it is
 * not something an org admin may call. This one cannot do either. Admission
 * is the policy's, through the same org `resource` the members routes hand
 * the guard (see `members/route.ts` for who the org arm admits); the rules
 * on what may be invited are `checkInvitationInto` in
 * `lib/tenancy/lifecycle.ts`. Nothing here decides who may call it.
 *
 * **An address that already has an account is invited like any other**
 * (#1199). The invitation is stored and sent; the email asks them to sign in
 * and accept rather than set a password, and acceptance then needs a session
 * signed in as that verified address (`POST /api/v1/invitations/accept`). The
 * answer here is the same whether or not the account exists, so an org admin
 * learns nothing about accounts outside their roster. The one exception is
 * someone already a member of this org, who is on the roster the caller can
 * read anyway: that is a 409 `ALREADY_MEMBER`.
 *
 * Pending invitations are kept one per (email, org), so an address may hold
 * invitations into several orgs at once, and this route reads and replaces
 * only this org's. Two pending invitations it does not own still refuse it
 * with a 409 that names neither, leaving them as they were: one carrying a
 * platform role or naming no org (the platform's, from Users), and one whose
 * metadata cannot be read (its org is unknown, so it may be this one). A
 * platform invitation creates an account with a platform role, and an
 * existing account cannot redeem one; letting this invitation be accepted
 * first would strand it.
 *
 * **The invitation link is never returned.** The platform route returns it so
 * a platform admin can hand it over when email is down. Here the inviter is a
 * tenant's admin, and the token is all `accept-invite` asks for before it
 * creates a verified account with a password the caller picks. So the link
 * reaches the invitee by email only. If email is not configured, the
 * invitation is stored, and a platform admin re-sends it from Users.
 *
 * **Seats** (§135 t-1035): a pending invitation holds one of the org's seats,
 * so a new one from the org's own admin is refused at its seats limit (403,
 * `details.reason: 'meter_limit_reached'`). A resend is not, and a platform
 * admin never is.
 *
 * A browser session only, as the members routes require: the roster's shape
 * is not something a key's scopes cover.
 */

import { withAuth } from '@/lib/auth/guards';
import { isApiKeySession } from '@/lib/auth/api-keys';
import { DEFAULT_USER_ROLE } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/client';
import { successResponse, errorResponse } from '@/lib/api/responses';
import { ErrorCodes, ForbiddenError } from '@/lib/api/errors';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { orgIdParamSchema, inviteOrgMemberSchema } from '@/lib/validations/tenancy';
import {
  checkGrantableTiers,
  checkInvitationInto,
  OrgLifecycleError,
  resolveOrgResource,
  membershipActorOf,
} from '@/lib/tenancy/lifecycle';
import {
  isPlatformInvitation,
  listOrgInvitations,
  pendingInvitationsFor,
} from '@/lib/utils/invitation-token';
import { DEFAULT_ORG_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { grantableTiersAmong } from '@/lib/tenancy/tier-grants';
import { deliverInvitation } from '@/lib/auth/invitation-delivery';
import { inviteLimiter, createRateLimitResponse } from '@/lib/security/rate-limit';
import { getClientIP } from '@/lib/security/ip';
import { getRouteLogger } from '@/lib/api/context';
import { refuseOverSeatsLimit } from '@/lib/tenancy/meters';
import { isPlatformStaff } from '@/lib/tenancy/membership';

const RESOURCE = {
  resource: async (_request: unknown, context?: { params: Promise<{ id: string }> }) =>
    resolveOrgResource(await context?.params),
  // Ownership: the policy decided about the org the resolver named, and the
  // invitation written is keyed on that resolved id.
  ownership: {
    decidedBy: 'resource',
    because:
      'The policy admitted the caller to the org the URL names; the invitation is written for that resolved org id, and a pending invitation into any other org is refused rather than touched.',
  },
} as const;

export const GET = withAuth<{ id: string }>(async (request, session, { params }) => {
  if (isApiKeySession(session)) {
    const log = await getRouteLogger(request);
    log.warn('Rejected API-key attempt to read org invitations', { userId: session.user.id });
    throw new ForbiddenError('Reading invitations requires a browser session');
  }

  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);

  return successResponse({ orgId: id, invitations: await listOrgInvitations(id) });
}, RESOURCE);

export const POST = withAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);

  if (isApiKeySession(session)) {
    log.warn('Rejected API-key attempt to invite an org member', { userId: session.user.id });
    throw new ForbiddenError('Inviting members requires a browser session');
  }

  // Prevents email bombing, as on the platform's invite route.
  const clientIP = getClientIP(request);
  const rateLimitResult = inviteLimiter.check(clientIP);
  if (!rateLimitResult.success) {
    log.warn('Invite rate limit exceeded', { ip: clientIP, userId: session.user.id });
    return createRateLimitResponse(rateLimitResult);
  }

  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  const body = await validateRequestBody(request, inviteOrgMemberSchema);
  const resend = new URL(request.url).searchParams.get('resend') === 'true';

  const actor = membershipActorOf(session);
  const org = await checkInvitationInto(id, body.orgRole, actor);

  // An existing account is invited like a new one (#1199); whether it exists
  // changes only the email the invitee gets. A member of this org is already
  // on the caller's roster, so saying so discloses nothing.
  const existingUser = await prisma.user.findUnique({
    where: { email: body.email },
    select: {
      id: true,
      role: true,
      accountType: true,
      orgMemberships: { where: { orgId: id }, select: { id: true } },
    },
  });
  if (existingUser && existingUser.orgMemberships.length > 0) {
    throw new OrgLifecycleError('ALREADY_MEMBER', 'That person is already a member');
  }

  // Invitations are one per (email, org): this org's is the only one this
  // route may replace. A platform invitation (a platform role, or no org) and
  // one it cannot read (its org is unknown) are not its to touch, and refuse
  // it. `pendingInvitationsFor` throws on a failed read rather than answering
  // "none", which here would let a new token sit beside one this route
  // cannot see.
  const pending = await pendingInvitationsFor(body.email);
  const notOurs =
    pending.unreadable > 0 || pending.readable.some((inv) => isPlatformInvitation(inv.metadata));
  if (notOurs) {
    log.info('Invitation refused: a platform invitation is pending for this email', {
      orgId: id,
      userId: session.user.id,
    });
    return errorResponse('An invitation is already pending for this email address.', {
      code: ErrorCodes.CONFLICT,
      status: 409,
    });
  }
  const existingInvitation = pending.readable.find((inv) => inv.metadata.orgId === id) ?? null;

  if (existingInvitation && !resend) {
    return successResponse({
      message: 'Invitation already pending. Use ?resend=true to send a new invitation email.',
      invitation: {
        email: body.email,
        name: existingInvitation.metadata.name,
        orgId: id,
        orgRole: existingInvitation.metadata.orgRole ?? null,
        tiers: existingInvitation.metadata.tiers ?? [],
        invitedAt: existingInvitation.metadata.invitedAt,
        expiresAt: existingInvitation.expiresAt.toISOString(),
      },
      emailStatus: 'pending' as const,
    });
  }

  // A new invitation takes a seat as soon as it is pending, so an org's own
  // admin is refused one at the seats limit (§135 t-1035). A resend replaces
  // one that already holds its seat, platform staff are not refused, and an
  // invitee who is already staff will take none.
  if (!existingInvitation && !(existingUser && isPlatformStaff(existingUser))) {
    await refuseOverSeatsLimit(id, actor);
  }

  // A resend re-issues the pending invitation, so it keeps the pending role
  // unless the body names one (as the platform route keeps the pending org).
  // And it is a change to that invitation: replacing an OWNER invitation
  // needs owner standing whatever the new role is, as changing an OWNER's
  // role does on the members routes.
  const orgRole = body.orgRole ?? existingInvitation?.metadata.orgRole;
  if (existingInvitation?.metadata.orgRole === ORG_OWNER_ROLE) {
    await checkInvitationInto(id, ORG_OWNER_ROLE, actor);
  }

  // Named tiers (t-1123) widen a MEMBER, so an invitation at another role
  // carries none: asking for them there is refused, and a resend that moves
  // a pending MEMBER invitation to another role drops them. Tiers the caller
  // names are checked, and refused by name; a resend that names none keeps
  // the pending invitation's that are still grantable.
  const asMember = (orgRole ?? DEFAULT_ORG_ROLE) === DEFAULT_ORG_ROLE;
  if (body.tiers && body.tiers.length > 0 && !asMember) {
    throw new OrgLifecycleError(
      'GRANT_NEEDS_MEMBER',
      'Only a member invitation can grant tiers; owners and admins already open every one'
    );
  }
  const tiers = !asMember
    ? []
    : body.tiers
      ? await checkGrantableTiers(body.tiers)
      : grantableTiersAmong(existingInvitation?.metadata.tiers ?? []);

  const invitedAt = new Date().toISOString();
  const delivered = await deliverInvitation({
    email: body.email,
    name: body.name,
    metadata: {
      name: body.name,
      role: DEFAULT_USER_ROLE,
      invitedBy: session.user.id,
      invitedAt,
      orgId: id,
      ...(orgRole ? { orgRole } : {}),
      ...(tiers.length > 0 ? { tiers } : {}),
    },
    isResend: !!existingInvitation,
    inviterName: session.user.name,
    orgName: org.name,
    hasAccount: !!existingUser,
    log,
  });

  log.info(existingInvitation ? 'Org invitation resent' : 'Org invitation created', {
    orgId: id,
    email: body.email,
    orgRole: orgRole ?? null,
    tiers,
    invitedBy: session.user.id,
  });

  return successResponse(
    {
      message: delivered.message,
      invitation: {
        email: body.email,
        name: body.name,
        orgId: id,
        orgRole: orgRole ?? null,
        tiers,
        invitedAt,
        expiresAt: delivered.expiresAt.toISOString(),
        // No `link`: the token in it is the only proof acceptance asks for,
        // and acceptance verifies the email. Handing it to the inviter would
        // let an org admin open a verified account for an address they do
        // not own, so it goes to the invitee by email and nowhere else.
      },
      emailStatus: delivered.emailStatus,
    },
    undefined,
    { status: 201 }
  );
}, RESOURCE);
