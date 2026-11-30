import { z } from 'zod';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { getOAuthState, APIError, createAuthMiddleware } from 'better-auth/api';
import { prisma } from '@/lib/db/client';
import { BRAND } from '@/lib/brand';
import { SYSTEM_USER_EMAIL, AUTH_BOOTSTRAP_ID } from '@/lib/auth/constants';
import { humanWhere } from '@/lib/auth/account';
import { env } from '@/lib/env';
import { sendEmail } from '@/lib/email/send';
import { validateEmailConfig } from '@/lib/email/client';
import { resolveEmailTemplate } from '@/lib/email/registry';
import { emailLocaleForUser } from '@/lib/email/locale';
import { emailTranslator, type EmailLocale } from '@/lib/email/translate';
import { logger } from '@/lib/logging';
import { SIGNUP_NEXT_PARAM } from '@/lib/billing/routes';
import { signupContinuationForUser } from '@/lib/billing/signup-plan';
import { dispatchUserCreated, type RedeemedInvitation } from '@/lib/auth/user-created-hooks';
import { linkWaitlistEntryToAccount } from '@/lib/waitlist/link';
import type { InvitationMetadata } from '@/lib/validations/admin';
import {
  activeOrgForSession,
  initialMembershipFor,
  membershipsForNewUser,
  membershipsFromSignupRecord,
  signupRecordFor,
  undecidedMembershipsForNewUser,
  writeNewUserMemberships,
  invitedOrgId,
  type NewUserMemberships,
  type SignupRecord,
} from '@/lib/tenancy/membership';
import { ORG_ROLES } from '@/lib/tenancy/roles';
import { asksSignupOrg, signupOrgMemberships } from '@/lib/tenancy/signup-org';
import { completeSignupOrg, completeFoundedSignupOrgs } from '@/lib/tenancy/lifecycle';
import { keepRunningAfterResponse } from '@/lib/api/after-response';
import { requiresEmailVerification } from '@/lib/auth/verification-status';
import { isMultiTenant } from '@/lib/tenancy/context';
import {
  getPendingSignup,
  getRedeemedInvitation,
  setInvitationAccepted,
  setPendingSignup,
  wasInvitationAccepted,
} from '@/lib/auth/pending-signup';
import {
  validateInvitationToken,
  findInvitationByToken,
  consumeInvitation,
} from '@/lib/utils/invitation-token';
import { DEFAULT_USER_PREFERENCES } from '@/lib/validations/user';
import {
  isInviteOnly,
  isInvitedSignup,
  invitedSignupInvitation,
  isFirstHumanBootstrap,
} from '@/lib/auth/signup-mode';
import { parseEmailChangeToken, getVerificationTokenFromRequest } from '@/lib/auth/change-email';
import { revokeUserSessions } from '@/lib/auth/sessions';
import { orgSubdomainAuthOptions } from '@/lib/auth/org-subdomain-session';
import { isPlatformAdmin, PLATFORM_ADMIN_ROLE, DEFAULT_USER_ROLE } from '@/lib/auth/roles';

/**
 * How long an email-verification token (signup, or either leg of an email
 * change) is valid. Drives `emailVerification.expiresIn` below AND the
 * "expires at" copy in the verification/approval emails — one constant so the
 * two can't drift into telling the user a different expiry than better-auth
 * actually enforces.
 */
const EMAIL_VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Zod schema for OAuth invitation state passed via `additionalData`.
 * Validates that `invitationEmail` and `invitationToken` are strings when present.
 */
const oauthInvitationStateSchema = z
  .object({
    invitationEmail: z.string().optional(),
    invitationToken: z.string().optional(),
  })
  .passthrough();

/**
 * User shape passed to `databaseHooks.user.create.{before,after}` by better-auth.
 * Matches better-auth's inferred type (including the `role` additionalField).
 */
export type UserCreateData = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  email: string;
  emailVerified: boolean;
  name: string;
  image?: string | null;
  /**
   * The `role` additionalField. Declared explicitly because the index
   * signature below types it `unknown`, which let `user.role === 'ADMIN'`
   * compile while comparing an untyped value — the docblock above already
   * claimed the field was part of this shape.
   */
  role?: string | null;
} & Record<string, unknown>;

/**
 * Context passed to database hooks. `null` when better-auth invokes the hook
 * outside a request context; optional `path` identifies OAuth callbacks.
 */
export type DatabaseHookContext = { path?: string; body?: unknown } | null;

/**
 * Session shape passed to `databaseHooks.session.create.before` by better-auth
 * — the row it is about to insert, additional fields included.
 */
export type SessionCreateData = {
  id?: string;
  userId: string;
  token: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
  activeOrgId?: string | null;
} & Record<string, unknown>;

/**
 * Which invitation this signup redeemed, for the user-created seam (#1136):
 * what the before hook recorded, which on the Google path held the only copy,
 * else accept-invite's own metadata. Asked only once the signup is known to
 * have redeemed one.
 */
async function redeemedBy(userId: string): Promise<RedeemedInvitation | null> {
  let recorded: RedeemedInvitation | null = null;
  try {
    recorded = await getRedeemedInvitation();
  } catch (error) {
    // Say so, rather than let a fault pass for "the record could not be read".
    logger.error('Failed to read which invitation a new user redeemed', error, { userId });
  }
  if (recorded) return recorded;
  const accepted = invitedSignupInvitation();
  return accepted ? redeemedInvitation(accepted) : null;
}

/** The identity of an invitation a signup redeemed, for the user-created seam (#1136). */
function redeemedInvitation(metadata: InvitationMetadata): RedeemedInvitation {
  return {
    invitedAt: metadata.invitedAt,
    invitedBy: metadata.invitedBy,
    // The same rule the membership is decided by, so the two cannot disagree.
    orgId: invitedOrgId(metadata),
    // Only when present, so every other invitation reads exactly as before.
    ...(metadata.waitlistEntryId ? { waitlistEntryId: metadata.waitlistEntryId } : {}),
  };
}

/**
 * Record the membership this signup will write, so the session hook (which
 * may run first — see `lib/auth/pending-signup.ts`) and the after hook agree
 * on it. `user` is the row as it will be created, `invitation` what admitted
 * it, and `viaInvitation` whether this signup redeemed an invitation token —
 * recorded first, on its own, so the after hook can report it to the
 * user-created seam whatever happens to the membership decision (#688; on the
 * OAuth path the token is already consumed by then). Non-blocking: a failure
 * to decide is logged, and the decision is recorded without the read that
 * failed (`undecidedMembershipsForNewUser`, t-834, t-836), so an invited
 * person still lands in the org that invited them — and, at `single`, in the
 * install org as well.
 *
 * Returns the decision as the {@link SignupRecord} the before hook writes onto
 * the user row (t-838). The request state lasts one request; the record lasts
 * until the membership is written, so a signup whose write failed is healed at
 * its next sign-in into the org this decided, not a default.
 */
async function recordPendingMembership(
  user: UserCreateData,
  invitation: InvitationMetadata | null,
  viaInvitation: boolean,
  signupMethod: 'email' | 'oauth',
  signupPlan: unknown = null
): Promise<SignupRecord> {
  // Three steps, each with its own failure: the fallback below is for a
  // decision that failed, and must not narrow a role when only recording did.
  if (viaInvitation) {
    try {
      // Which invitation, from the same record the membership is decided by.
      await setInvitationAccepted(invitation ? redeemedInvitation(invitation) : null);
    } catch (error) {
      logger.error('Failed to record the invitation acceptance for a new user', error, {
        email: user.email,
      });
    }
  }

  let memberships;
  try {
    // A self-serve signup at `multi` is asked where it lands (§134 t-1062):
    // by default an org of their own. `null` is the decision below, as before.
    const selfServe = asksSignupOrg(user, invitation, viaInvitation)
      ? await signupOrgMemberships(
          user,
          { signupMethod, waitlistEntryId: invitation?.waitlistEntryId ?? null },
          // The plan a signup link chose (§139 t-1096), checked there.
          { plan: signupPlan }
        )
      : null;
    memberships = selfServe ?? (await membershipsForNewUser(user, invitation));
  } catch (error) {
    logger.error('Failed to decide the org membership for a new user', error, {
      email: user.email,
      invitedOrgId: invitation?.orgId ?? null,
    });
    memberships = undecidedMembershipsForNewUser(user, invitation);
  }

  try {
    await setPendingSignup(memberships);
  } catch (error) {
    logger.error('Failed to record the org membership for a new user', error, {
      email: user.email,
      invitedOrgId: invitation?.orgId ?? null,
    });
  }
  return signupRecordFor(memberships);
}

/** The {@link SignupRecord} columns as they come back on the created row. */
const signupRecordSchema = z.object({
  signupOrgId: z.string().min(1).nullish(),
  signupOrgRole: z.enum(ORG_ROLES).nullish(),
  signupOrgTiers: z.array(z.string()).nullish(),
});

/**
 * The memberships the created row's {@link SignupRecord} stands for, or `null`
 * when the row carries none — a row the adapter returned without the columns,
 * or one created by a path that does not run the before hook. Validated rather
 * than cast: the row is the adapter's output, not a type this module owns.
 */
function membershipsFromCreatedRow(user: UserCreateData): NewUserMemberships | null {
  const parsed = signupRecordSchema.safeParse(user);
  if (!parsed.success) return null;
  return membershipsFromSignupRecord(user, {
    signupOrgId: parsed.data.signupOrgId ?? null,
    signupOrgRole: parsed.data.signupOrgRole ?? null,
    signupOrgTiers: parsed.data.signupOrgTiers ?? [],
  });
}

/**
 * The memberships to write for a new user when the before hook's record
 * cannot be read back — the request state threw, or recording it did (t-836).
 *
 * Answers from what this request still knows, without the request state:
 *
 * - **A password signup through an invitation** carries the invitation on its
 *   own async context (`runInvitedSignup`), so the decision is rebuilt without
 *   its database read, exactly as for a decision that failed
 *   (`undecidedMembershipsForNewUser`).
 * - **An OAuth signup** carried its invitation only on the request state, and
 *   the before hook has consumed the token. At `multi` nothing can tell an
 *   invited signup from a public one, and the install org is the vendor's, so
 *   this answers `null`: nothing is written, and the user is refused until a
 *   platform admin adds them to an org. At `single` the install-org default
 *   is safe, as it always was.
 * - **Anything else** is an uninvited signup, whose membership is the
 *   install-org default in either mode.
 */
function membershipsWithoutRecord(
  user: UserCreateData,
  isOAuthSignup: boolean
): NewUserMemberships | null {
  if (isInvitedSignup()) return undecidedMembershipsForNewUser(user, invitedSignupInvitation());
  if (isOAuthSignup && isMultiTenant()) return null;
  return { membership: initialMembershipFor(user) };
}

/** The plan a signup link chose, as the sign-up request carries it. */
const carriedPlanSchema = z.object({ signupPlan: z.string().max(64) });

/**
 * The plan a signup link chose (§139 t-1096), unchecked, or `null`: the email
 * form sends it in the sign-up body, and a Google signup in the OAuth state
 * (`additionalData`). Whether it names a plan is decided where it is used
 * (`signupPlanOf()`). Never throws: a plan never refuses a signup.
 */
async function carriedSignupPlan(
  ctx: DatabaseHookContext,
  isOAuthSignup: boolean
): Promise<string | null> {
  try {
    const source = isOAuthSignup ? await getOAuthState() : ctx?.body;
    const parsed = carriedPlanSchema.safeParse(source);
    return parsed.success ? parsed.data.signupPlan : null;
  } catch (error) {
    logger.warn('Could not read the plan a signup carried; ignored', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Validate OAuth invitation email match BEFORE user creation.
 *
 * For OAuth invitation flow, the user's OAuth email MUST match the invitation
 * email. This prevents users from accepting an invitation sent to one email
 * address using a different OAuth account.
 *
 * Security: If invitation data is present but emails don't match, user creation
 * is rejected with a clear error message.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function userCreateBeforeHook(
  user: UserCreateData,
  ctx: DatabaseHookContext
): Promise<{ data: UserCreateData }> {
  // Reserve the system service-account email — it must only ever be created by
  // the seed (as a SERVICE principal), never via public signup.
  if (user.email === SYSTEM_USER_EMAIL) {
    throw new APIError('BAD_REQUEST', {
      message: 'This email address is reserved.',
    });
  }

  const isOAuthSignup = ctx?.path?.includes('/callback/') ?? false;
  // What a signup-org resolver is told. Wider than `isOAuthSignup`, which
  // reads the OAuth invitation state only a callback carries: better-auth
  // also creates an OAuth account from `POST /sign-in/social` with an
  // `idToken` (see the invite_only gate below).
  const signupMethod =
    isOAuthSignup || (ctx?.path?.includes('/sign-in/social') ?? false) ? 'oauth' : 'email';

  // Set when a valid invitation token authorises this OAuth signup; read by the
  // invite_only gate below.
  let oauthInvitationAccepted = false;

  if (isOAuthSignup) {
    try {
      const oauthState = await getOAuthState();
      const parsed = oauthInvitationStateSchema.safeParse(oauthState);
      const invitationEmail = parsed.success ? parsed.data.invitationEmail : null;
      const invitationToken = parsed.success ? (parsed.data.invitationToken ?? null) : null;

      // If invitation data is present, email MUST match
      if (invitationEmail && user.email !== invitationEmail) {
        logger.warn('OAuth invitation email mismatch - rejecting signup', {
          invitationEmail,
          oauthEmail: user.email,
        });

        throw new APIError('BAD_REQUEST', {
          message: `This invitation was sent to ${invitationEmail}. Please use an account with that email address, or set a password instead.`,
        });
      }

      // Apply role BEFORE user is created so the session gets the correct role immediately.
      // If we applied it in the after hook (via prisma.user.update), the session would
      // already be cached with role="USER" and the user would need to re-login.
      if (invitationToken && invitationEmail && user.email === invitationEmail) {
        const isValidToken = await validateInvitationToken(invitationEmail, invitationToken);

        if (isValidToken) {
          // This token's own row: the address may hold invitations into
          // several orgs (#1199), so neither the newest row nor all of them.
          const found = await findInvitationByToken(invitationEmail, invitationToken);

          // Delete token NOW to prevent race: token must be consumed before user
          // creation, so a concurrent OAuth signup cannot reuse the same single-use token.
          // Only the call that deleted the row is authorised by it: a signup
          // that lost the race is not invited, and the invite_only gate below
          // treats it as such.
          const consumed = found ? await consumeInvitation(found.id) : false;

          // Record the authorisation itself, not just its side effects. A
          // consumed token with no parseable invitation record falls through
          // to the bootstrap below, and the invite_only gate must still treat
          // that account as invited.
          oauthInvitationAccepted = consumed;
          const invitation = consumed && found?.metadata ? { metadata: found.metadata } : null;
          logger.info('OAuth invitation token consumed', {
            email: invitationEmail,
            consumed,
          });

          // When a valid invitation record exists, honour its explicit role
          // (defaulting to USER) and return immediately. This is an invited
          // account, so it must NOT fall through to the first-admin bootstrap
          // below — otherwise a USER invitation that happened to be the first
          // signup would be silently promoted to ADMIN, overriding the inviter's
          // intent. (No record → fall through, so the bootstrap can still apply.)
          if (invitation) {
            const invitedRole = invitation.metadata?.role ?? DEFAULT_USER_ROLE;
            logger.info('Applying invitation role to OAuth user before creation', {
              email: user.email,
              role: invitedRole,
            });

            // The row this hook consumed is the only copy of the org the
            // invitation named; hand it to the hooks that follow now.
            const invited = { ...user, role: invitedRole };
            const record = await recordPendingMembership(
              invited,
              invitation.metadata,
              true,
              'oauth'
            );
            return { data: { ...invited, ...record } };
          }
        }
      }
    } catch (error) {
      // Re-throw APIError (our validation error)
      if (error instanceof APIError) {
        throw error;
      }
      // Log but don't block for other errors (e.g., getOAuthState fails)
      logger.error('Error checking OAuth invitation in before hook', error);
    }
  }

  // invite_only gate — the backstop for every account-creation path.
  //
  // `signupModeBeforeHook` closes `/sign-up/email`, but it cannot see the others:
  // a Google signup arrives here via `/callback/:id`, and better-auth also
  // creates accounts from `POST /sign-in/social` with an `idToken` (a distinct
  // endpoint path, so a `/callback/` test misses it). Plugins a fork enables
  // later — magic-link, email-OTP, passkey — would each add another.
  //
  // So this is deliberately **default-deny and path-independent**: every user
  // insert funnels through this hook, and under invite_only anything that is
  // not explicitly authorised is refused. Enumerating endpoint paths is what
  // let `/sign-in/social` through, and the next one would slip past the same
  // way — silently, which is the exact failure invite_only exists to prevent.
  //
  // The two authorised paths:
  // - `isInvitedSignup()` — accept-invite, already holding a validated token.
  // - `oauthInvitationAccepted` — an OAuth signup that presented a valid token.
  //
  // Only NEW account creation is refused. This hook does not run when an
  // existing user signs in, so established accounts are unaffected.
  if (isInviteOnly() && !isInvitedSignup() && !oauthInvitationAccepted) {
    if (await isFirstHumanBootstrap()) {
      logger.info('invite_only: admitting first-human signup on an empty database', {
        email: user.email,
      });
    } else {
      logger.warn('invite_only: refusing un-invited signup', {
        email: user.email,
        path: ctx?.path,
      });

      throw new APIError('FORBIDDEN', {
        message: 'Sign-up is by invitation only.',
      });
    }
  }

  // First-human-is-admin bootstrap.
  //
  // On a fresh database the first real person to sign up — by email/password OR
  // OAuth — is promoted to ADMIN. This gives self-hosters a working admin
  // bootstrap with zero default credentials (the Ghost/GitLab/Sentry pattern).
  //
  // Fires at most ONCE per instance: gated on the absence of the `AuthBootstrap`
  // singleton, which is written the first time an admin exists. Without that
  // marker, a pure "0 humans → admin" check would re-open after every human is
  // deleted, letting the next signup silently become admin (issue #278).
  //
  // Only real human users are counted (`humanWhere`) — the seeded SERVICE
  // config-owner is excluded (it has role ADMIN but cannot log in and is created
  // via a direct upsert, so this hook never fires for it).
  //
  // Fail-open: any error here (e.g. the auth_bootstrap table not yet migrated,
  // or a transient DB fault) must NEVER block signup — we log and fall through
  // to the default role. The bootstrap is a convenience, not a gate.
  //
  // Concurrency: two simultaneous first-signups could both read a count of 0
  // before the marker is written and both be promoted. This window only exists
  // on a brand-new, operator-controlled database and is benign.
  try {
    const alreadyBootstrapped = await prisma.authBootstrap.findUnique({
      where: { id: AUTH_BOOTSTRAP_ID },
      select: { id: true },
    });

    if (!alreadyBootstrapped) {
      const existingHumanCount = await prisma.user.count({ where: humanWhere });

      if (existingHumanCount === 0) {
        // First real human → promote. The marker is written by the after hook
        // once the user row exists (avoids marking a signup that then fails to
        // insert).
        logger.info('First user on a fresh database — assigning ADMIN role', {
          email: user.email,
        });
        const promoted = { ...user, role: PLATFORM_ADMIN_ROLE };
        // An accept-invite signup can be the first human too. Its invitation
        // still decides the org, so the membership and the invitation reported
        // agree; the role is the promotion's, not the invitation's, or the
        // first admin would not own the install org.
        const accepted = invitedSignupInvitation();
        const record = await recordPendingMembership(
          promoted,
          accepted ? { ...accepted, role: PLATFORM_ADMIN_ROLE } : null,
          oauthInvitationAccepted || isInvitedSignup(),
          signupMethod
        );
        return { data: { ...promoted, ...record } };
      }

      // Humans already exist but the marker is missing — an upgraded database,
      // or a prior after-hook marker write that failed. Backfill the marker so
      // the bootstrap can never re-open, and do NOT promote (an operator already
      // exists). Self-heals the marker on the next signup.
      await prisma.authBootstrap.upsert({
        where: { id: AUTH_BOOTSTRAP_ID },
        update: {},
        create: { id: AUTH_BOOTSTRAP_ID },
      });
    }
  } catch (bootstrapError) {
    // Never block signup on the bootstrap check.
    logger.error('First-admin bootstrap check failed; proceeding as USER', bootstrapError, {
      email: user.email,
    });
  }

  // Every other path lands here: a public signup (no invitation), or the
  // password accept-invite route, whose invitation arrives through
  // `runInvitedSignup`. That route applies the invitation's platform role to
  // the row only after `signUpEmail` returns, which is why the membership is
  // decided from the invitation rather than from `user.role` here.
  const record = await recordPendingMembership(
    user,
    invitedSignupInvitation(),
    oauthInvitationAccepted || isInvitedSignup(),
    signupMethod,
    await carriedSignupPlan(ctx, isOAuthSignup)
  );
  return { data: { ...user, ...record } };
}

/**
 * Handle OAuth invitation acceptance, set default preferences, and send welcome email.
 *
 * Triggered after a new user is created via:
 * - Email/password signup (email + password)
 * - OAuth/social login (Google, etc.) - ONLY for NEW users, not existing logins
 *
 * The hook fires whenever a user record is inserted into the database, regardless
 * of authentication method. For OAuth, it only triggers on first signup, not on
 * subsequent logins by existing users.
 *
 * Welcome-email logic:
 * - OAuth signup (email auto-verified) → send welcome now
 * - Email/password with verification DISABLED → send welcome now
 * - Password invitation acceptance → send welcome now (email verified by accept-invite route)
 * - Email/password with verification ENABLED → skip now; welcome sent after verification
 *
 * Role assignment for OAuth invitation happens in the BEFORE hook so the user
 * is created with the correct role — the session is cached immediately without
 * requiring a logout/login cycle.
 *
 * Error handling: Non-blocking. Preferences-update and welcome-email failures
 * are logged but do not prevent signup.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function userCreateAfterHook(
  user: UserCreateData,
  ctx: DatabaseHookContext
): Promise<void> {
  // Detect signup method for logging purposes
  const isOAuthSignup = ctx?.path?.includes('/callback/') ?? false;
  const signupMethod = isOAuthSignup ? 'OAuth' : 'email/password';

  // Every user belongs to an org (tenancy design, principle 1). First, and
  // non-blocking like everything else here — deliberately. better-auth queues
  // `create.after` hooks and runs them only after the sign-up's transaction
  // has resolved (`@better-auth/core` `runWithTransaction`), so by the time
  // this runs the user, the credential/OAuth account and — for email sign-up
  // — the session are all committed. A throw here would therefore not
  // protect anything: it would turn a fully usable signup into a 500 the
  // person cannot act on (retrying says the address is taken), and the user
  // would still be memberless. So a failure is logged at `error` — the
  // operator's signal — and the signup completes. The invariant is restored
  // on the session path: the before hook also wrote its decision onto the
  // user row (`User.signupOrgId` / `signupOrgRole`, t-838), and
  // `writeNewUserMemberships` clears it only in the transaction that writes
  // the memberships — so a failed write leaves it, and
  // `sessionCreateBeforeHook` heals the user from it at their next sign-in,
  // into the org that invited them, in either mode.
  //
  // WHICH membership was decided by the before hook (`recordPendingMembership`)
  // — it is the one place that knows the role and the org an invitation
  // grants for both the OAuth and the password path — and carried here on the
  // request state, and on the row. When the request state cannot be read, the
  // row's record answers; when neither can, `membershipsWithoutRecord`
  // answers from what this request still knows (t-836).
  //
  // Inline rather than a `registerUserCreatedHook` contributor: that registry
  // is the fork's seam and runs last; this is a core invariant that goes first.
  const pending = await getPendingSignup().catch((stateError: unknown) => {
    logger.error('Failed to read the pending signup for a new user', stateError, {
      userId: user.id,
      signupMethod,
    });
    return null;
  });
  const memberships =
    pending ?? membershipsFromCreatedRow(user) ?? membershipsWithoutRecord(user, isOAuthSignup);
  if (!memberships) {
    logger.error(
      'No org membership written for new user: the signup record is missing and the invitation cannot be told apart; a platform admin must add them to an org',
      { userId: user.id, signupMethod }
    );
  } else {
    // The memberships and the cleared record in one transaction, the install-org
    // floor (#872, at `single`) included: if any write fails none lands and the
    // record stays for the sign-in heal, which only runs for a user with no
    // membership at all — so a floor skipped beside a written primary would
    // never be repaired.
    try {
      const { founded } = await writeNewUserMemberships(user.id, memberships);
      // An org of their own, made by the before hook (§134 t-1062): its app
      // setup and platform agents waited for its founder, who is now in it
      // and can act there (an unverified address keeps it waiting, for the
      // verification hook). After the response: an app's hooks may take
      // seconds, and the signup must not wait on them.
      if (founded) {
        keepRunningAfterResponse(
          () => completeSignupOrg(founded, user.id),
          'Setting up a new signup org',
          { orgId: founded, userId: user.id }
        );
      }
    } catch (membershipError) {
      logger.error('Failed to create org membership for new user', membershipError, {
        userId: user.id,
        signupMethod,
      });
    }
  }

  // Record that the first-user-is-admin bootstrap has completed, the first time
  // a real (non-system) admin exists. Once this singleton row is written, the
  // before hook never auto-promotes again — even if every human is later
  // deleted and the live user count returns to zero (see issue #278). Covers
  // both bootstrap-promoted and invitation-created admins; idempotent upsert.
  // Non-blocking, like the rest of this hook.
  if (isPlatformAdmin(user) && user.accountType !== 'SERVICE') {
    try {
      await prisma.authBootstrap.upsert({
        where: { id: AUTH_BOOTSTRAP_ID },
        update: {},
        create: { id: AUTH_BOOTSTRAP_ID },
      });
    } catch (bootstrapError) {
      // Non-blocking: the before hook self-heals a missed marker on the next
      // signup (it backfills when humans exist but no marker is present).
      logger.error('Failed to record auth bootstrap completion', bootstrapError, {
        userId: user.id,
      });
    }
  }

  // Set default preferences for all new users
  try {
    await prisma.user.update({
      where: { id: user.id },
      data: { preferences: DEFAULT_USER_PREFERENCES },
    });
    logger.info('Default preferences set for new user', {
      userId: user.id,
      signupMethod,
    });
  } catch (prefsError) {
    // Log but don't fail user creation
    logger.error('Failed to set default preferences', prefsError, {
      userId: user.id,
    });
  }

  // Whether this signup redeemed an invitation, from the two signals that
  // prove a token was presented (#1136): the acceptance the before hook
  // recorded (the OAuth path, which consumed the token, and accept-invite),
  // and the accept-invite route's own context, which it enters only after
  // validating the token. NOT "an invitation is pending for this address": a
  // public email/password signup for an invited address presented no token,
  // and reporting it as invited let a fork grant that invitation's roles to
  // whoever claimed the address first.
  const viaInvitation =
    (await wasInvitationAccepted().catch((error: unknown) => {
      // On the Google path this is the only record: say so, rather than
      // report an invited signup as a stranger with nothing to explain why.
      logger.error('Failed to read whether a new user redeemed an invitation', error, {
        userId: user.id,
      });
      return false;
    })) || isInvitedSignup();
  const redeemed = viaInvitation ? await redeemedBy(user.id) : null;
  if (viaInvitation && !isOAuthSignup) {
    logger.info('Detected password invitation acceptance', {
      userId: user.id,
      email: user.email,
    });
  }

  // Determine if welcome email should be sent immediately
  const requiresVerification = requiresEmailVerification();

  const shouldSendWelcomeNow = isOAuthSignup || !requiresVerification || viaInvitation;

  if (shouldSendWelcomeNow) {
    logger.info('Sending welcome email to new user', {
      userId: user.id,
      userEmail: user.email,
      signupMethod,
      isInvitation: viaInvitation,
    });

    await sendWelcomeEmail(user).catch((error) => {
      logger.warn('Failed to send welcome email', {
        userId: user.id,
        userEmail: user.email,
        signupMethod,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  } else {
    logger.info('Skipping welcome email (will send after email verification)', {
      userId: user.id,
      userEmail: user.email,
      signupMethod,
    });
  }

  // The waitlist entry this invitation was sent from (§125 t-978), linked to
  // the account by the id the invitation carried — never by the address — on
  // the password and the OAuth path alike. Core's own work, so it runs before
  // the fork's hooks, and they see the entry linked. Never throws.
  if (redeemed?.waitlistEntryId) {
    await linkWaitlistEntryToAccount({
      entryId: redeemed.waitlistEntryId,
      userId: user.id,
      email: user.email,
    });
  }

  // Fork-owned seam (#464). Dispatched last, so an app hook sees the account in
  // its fully initialised state — preferences set, invitation redeemed, welcome
  // email decided. Never throws: `dispatchUserCreated` logs and swallows a
  // failing hook, because the user row already exists by this point and failing
  // here would report a successful signup to the caller as an error.
  await dispatchUserCreated({
    userId: user.id,
    email: user.email,
    name: user.name,
    signupMethod: isOAuthSignup ? 'oauth' : 'email',
    viaInvitation,
    invitation: redeemed,
  });
}

/** What an email calls a user who gave no name, in their language. */
function fallbackName(where: EmailLocale): string {
  return emailTranslator(where, 'emails.common')('fallbackName');
}

/**
 * The welcome email, in the new user's language (§138 t-1075): their own
 * choice, else their org's default, else English. Sent at signup or after
 * verification; the caller decides which, and handles a failure.
 */
async function sendWelcomeEmail(user: {
  id: string;
  email: string;
  name: string | null;
}): Promise<void> {
  const where = await emailLocaleForUser(user.id);
  await sendEmail({
    to: user.email,
    subject: emailTranslator(where, 'emails.welcome')('subject', { brand: BRAND.name }),
    react: resolveEmailTemplate(
      'welcome',
      {
        userName: user.name || fallbackName(where),
        userEmail: user.email,
        baseUrl: env.BETTER_AUTH_URL,
      },
      where
    ),
  });
}

/**
 * Send password reset email for users with a password account.
 *
 * OAuth-only users (no password row on `account`) are silently skipped with
 * an info log. The frontend always shows a generic "check your email" message,
 * so the response timing and shape do not reveal whether a user exists or how
 * they authenticate.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function sendResetPasswordHook(params: {
  user: { id: string; email: string; name: string | null };
  url: string;
  token: string;
}): Promise<void> {
  const { user, url } = params;

  const passwordAccount = await prisma.account.findFirst({
    where: {
      userId: user.id,
      password: { not: null },
    },
  });

  if (!passwordAccount) {
    logger.info('Password reset requested for OAuth-only user', {
      userId: user.id,
      email: user.email,
    });
    return;
  }

  const where = await emailLocaleForUser(user.id);
  await sendEmail({
    to: user.email,
    subject: emailTranslator(where, 'emails.resetPassword')('subject'),
    react: resolveEmailTemplate(
      'resetPassword',
      {
        userName: user.name || fallbackName(where),
        resetUrl: url,
        expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000),
      },
      where
    ),
  });
}

/**
 * Called after a user verifies their email. Send the welcome email here if
 * it was deferred during signup (see databaseHooks.user.create.after).
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function afterEmailVerificationHook(
  user: {
    id: string;
    email: string;
    name: string | null;
  },
  request?: Request
): Promise<void> {
  logger.info('Email verification completed', {
    userId: user.id,
    email: user.email,
  });

  // better-auth fires this callback at the end of an email CHANGE too, not just
  // a signup verification, and the `user` it passes is already updated — so
  // nothing in it distinguishes the two. The token on the request does; see
  // lib/auth/change-email.ts.
  const emailChange = await parseEmailChangeToken(getVerificationTokenFromRequest(request));

  if (emailChange) {
    // The address has just changed. Two things follow, neither of which applies
    // to a signup.
    //
    // 1. Revoke sessions. This is the point the change actually commits,
    //    and the whole reason #489 is a security issue: without this, a session
    //    stolen before the change survives it. Anything holding a cookie from
    //    before this moment loses it, except the session this click itself
    //    carries. An unverified account never reaches this hook; see
    //    .context/auth/security.md.
    //
    //    Best-effort by design. better-auth does NOT wrap this callback in its
    //    error handling (unlike the send-email callbacks), so a throw here
    //    surfaces as a failed verification click *after* the address has already
    //    been written — the user would see an error for a change that did in
    //    fact succeed. Log and continue instead.
    try {
      // A failed lookup is the same as no session: revoke everything rather
      // than leave a stolen session alive because the check could not run.
      const current = await auth.api
        .getSession({ headers: request?.headers ?? new Headers() })
        .catch((error: unknown) => {
          logger.warn('Could not read the session during an email change', {
            userId: user.id,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        });
      // Spare only a session this request proves it holds. A new-address click
      // from a cookie-less browser or device is the ordinary case: better-auth
      // (since 1.7.16) mints no session for it, so there is nothing to keep, and
      // the newest row could be a stolen one. Every session goes, and the user
      // signs in again at the new address.
      await revokeUserSessions({
        userId: user.id,
        exceptSessionToken: current?.session?.token ?? null,
        reason: 'email_changed',
      });
    } catch (error) {
      logger.error('Failed to revoke sessions after email change', error, {
        userId: user.id,
      });
    }

    // 2. Do not send the welcome email. This is an established user who moved
    //    address, not a new signup; the guard below only asks whether
    //    verification was required at signup, which is true in production and
    //    would therefore greet them all over again.
    logger.info('Skipping welcome email after an email change', {
      userId: user.id,
    });
    return;
  }

  // A signup org whose setup waited for this address to be proven (§134
  // t-1062). After the response, so the verification click does not wait on
  // an app's hooks; never throws.
  if (isMultiTenant()) {
    keepRunningAfterResponse(
      () => completeFoundedSignupOrgs(user.id),
      'Setting up a verified founder’s signup org',
      { userId: user.id }
    );
  }

  // Only send welcome email here if verification was required at signup.
  // When verification is not required, the welcome email is sent immediately
  // on account creation (databaseHooks.user.create.after). If the user later
  // verifies voluntarily from their profile/settings, we must not send it again.
  const requiresVerification = requiresEmailVerification();

  if (!requiresVerification) {
    logger.info('Skipping welcome email after verification (already sent at signup)', {
      userId: user.id,
    });
    return;
  }

  // Send welcome email AFTER verification completes
  await sendWelcomeEmail(user).catch((error) => {
    logger.warn('Failed to send welcome email after verification', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Send verification email to new users (unless they're accepting an invitation).
 *
 * Invitation acceptances skip the verification email because the accept-invite
 * route marks the email as verified immediately. For regular signups, the default
 * callbackURL is rewritten to point at the verification callback page that handles
 * both success and error states.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function sendVerificationEmailHook({
  user,
  url,
  token,
}: {
  user: { id: string; email: string; name: string | null };
  url: string;
  token: string;
}): Promise<void> {
  // Is this the new-address leg of an email CHANGE rather than a signup?
  //
  // better-auth drives both through this one callback, and during a change it
  // hands us `user.email` already set to the NEW address — so every check below
  // that assumes "this address is being verified for the first time by its
  // owner-to-be" is reading a different situation than it thinks.
  //
  // The invitation skip below is about signup only: it reads accept-invite's
  // context, which a change never runs in, so a user moving to a new address
  // always gets a verification email for it. The token is parsed here for the
  // log line that says which kind of verification this is.
  const emailChange = await parseEmailChangeToken(token);

  if (!emailChange) {
    // Skip the verification email for accept-invite, which marks the address
    // verified itself, having validated the token. Its own context says so —
    // not "an invitation is pending for this address": a public signup for an
    // invited address presented no token and must be verified like any other
    // (#1136).
    if (isInvitedSignup()) {
      logger.info('Skipping verification email for invitation acceptance', {
        userId: user.id,
        email: user.email,
      });
      return; // Don't send verification email for invitation acceptance
    }
  } else {
    logger.info('Sending verification email for an email change', {
      userId: user.id,
    });
  }

  // Replace the default callbackURL (/) with our verification callback page
  // This page handles both success (redirect to dashboard) and error states (show resend option)
  // A change is marked, because the page cannot say "verified" or redirect for
  // one: the click may leave the user signed out, and on an unverified account
  // it moves the address without verifying it.
  // A signup that chose a paid plan goes on to its checkout from the link
  // (§139 t-1096), decided here from the org so a resend keeps it.
  const next = emailChange ? null : await signupContinuationForUser(user.id);
  const callbackPath = emailChange
    ? '%2Fverify-email%2Fcallback%3FemailChanged%3D1'
    : next
      ? encodeURIComponent(
          `/verify-email/callback?${SIGNUP_NEXT_PARAM}=${encodeURIComponent(next)}`
        )
      : '%2Fverify-email%2Fcallback';
  // Only the default: a caller's own callback is left alone, not prefixed.
  const verificationUrl = url.replace(/callbackURL=%2F(?=&|$)/, `callbackURL=${callbackPath}`);

  const where = await emailLocaleForUser(user.id);
  await sendEmail({
    to: user.email,
    subject: emailTranslator(where, 'emails.verifyEmail')('subject'),
    react: resolveEmailTemplate(
      'verifyEmail',
      {
        userName: user.name || fallbackName(where),
        verificationUrl,
        expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TOKEN_TTL_MS),
      },
      where
    ),
  });
}

/**
 * Send the approval request to the address currently on the account when a
 * change to a new one is requested (#489).
 *
 * This is the control that makes a stolen session insufficient for account
 * takeover. Nothing is written to the database when `/change-email` is called —
 * better-auth only mints a token — so whoever holds the session can *ask* for
 * the change, but only someone who can read the original inbox can approve it.
 * Approving then triggers a second, separate verification at the new address.
 *
 * Note the asymmetry better-auth imposes: it only calls this hook when the
 * current address is already verified. An account whose address was never
 * verified has no inbox worth asking, so it goes straight to verifying the new
 * one — no approval gate, by design.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function sendChangeEmailConfirmationHook(params: {
  user: { id: string; email: string; name: string | null };
  newEmail: string;
  url: string;
  token: string;
}): Promise<void> {
  const { user, newEmail, url } = params;

  logger.info('Sending email-change approval to the current address', {
    userId: user.id,
  });

  const where = await emailLocaleForUser(user.id);
  await sendEmail({
    to: user.email, // The CURRENT address — never `newEmail`.
    subject: emailTranslator(where, 'emails.changeEmailApproval')('subject'),
    react: resolveEmailTemplate(
      'changeEmailApproval',
      {
        userName: user.name || fallbackName(where),
        currentEmail: user.email,
        newEmail,
        approvalUrl: url,
        expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TOKEN_TTL_MS),
      },
      where
    ),
  });
}

/**
 * Refuse public email/password signup when `SIGNUP_MODE=invite_only`.
 *
 * Runs as better-auth's `hooks.before`, which sees every endpoint — hence the
 * path check. Gating the route rather than the `/signup` page is the part that
 * matters: `POST /api/auth/sign-up/email` is reachable regardless of what the
 * UI renders, so hiding the page alone leaves the door open.
 *
 * Two exemptions, both narrow:
 * - `isInvitedSignup()` — `accept-invite` creating the invited user. better-auth
 *   routes `auth.api.*` through this same hook, so without the exemption
 *   invite_only would refuse its own invitation flow.
 * - `isFirstHumanBootstrap()` — the first account on an empty database, so a
 *   fresh deployment has an admin who can send invitations.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function signupModeBeforeHook(ctx: { path?: string }): Promise<void> {
  if (!isInviteOnly()) return;
  if (ctx.path !== '/sign-up/email') return;
  if (isInvitedSignup()) return;

  if (await isFirstHumanBootstrap()) {
    logger.info('invite_only: admitting first-human signup on an empty database');
    return;
  }

  logger.warn('invite_only: refusing public email/password signup');

  throw new APIError('FORBIDDEN', {
    message: 'Sign-up is by invitation only.',
  });
}

/**
 * Refuse a new session to an account whose deletion has been requested
 * (t-842). From the moment `requestUserErasure()` records the intent until the
 * erasure deletes the row, the account exists but must not be usable. Throws
 * on a read fault too: the caller relies on this failing closed.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function refuseIfErasurePending(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { erasureRequestedAt: true },
  });
  if (user?.erasureRequestedAt) {
    logger.warn('Sign-in refused: the account is being deleted', { userId });
    throw new APIError('FORBIDDEN', {
      message: 'This account is being deleted.',
    });
  }
}

/**
 * Choose the org a new session acts in — `Session.activeOrgId` (§106).
 *
 * Runs for every session better-auth mints: sign-in, OAuth callback, the
 * auto-sign-in after sign-up or email verification, password reset. In order:
 *
 * 1. A signup in flight on this request (`lib/auth/pending-signup.ts`) —
 *    the session is being created inside the sign-up transaction, before the
 *    after hook has written the membership. Start in the org that write is
 *    about to grant, and write nothing here.
 * 2. Otherwise `activeOrgForSession`, over the user's memberships in ACTIVE
 *    orgs (a user whose every org is suspended starts in the most recent of
 *    them and is refused at entry): their only org; else the install org if
 *    they belong to it; else the org they joined most recently; else
 *    — a user with no membership at all — the self-heal: the membership
 *    their signup recorded (t-838), in either mode, else the install-org
 *    default at `single` (t-669's ruling); logged at `error` because it means
 *    the signup path failed upstream. At `multi` with no record, nothing is
 *    written and the session starts with no org (t-836).
 *
 * Non-blocking, for the same reason the after hook is: a fault reading
 * memberships must not refuse a sign-in. The one refusal is an account being
 * deleted (`refuseIfErasurePending`), which fails closed. The session is minted with
 * `activeOrgId` null, which the guard resolves to the install org at `single`
 * and refuses at `multi` (t-671) — the same answer a memberless user gets.
 *
 * Exported so unit tests can call the real implementation directly.
 */
export async function sessionCreateBeforeHook(
  session: SessionCreateData,
  _ctx: DatabaseHookContext
): Promise<{ data: { activeOrgId: string | null } }> {
  // An account whose deletion has been requested gets no new session (t-842).
  // Outside the try below, which fails open: this must fail closed, so a
  // fault reading the row refuses the sign-in rather than letting a deleted
  // account back in. Thrown rather than `return false`, which better-auth
  // turns into a generic "failed to create session" on some paths and a 500
  // on others.
  await refuseIfErasurePending(session.userId);

  try {
    const pending = await getPendingSignup();
    if (pending) {
      // A session minted at signup (OAuth) proves the founder can act, though
      // the after hook, which writes the membership, runs after this hook and
      // may have found no session row yet. After the response, by when it has.
      if (isMultiTenant()) {
        keepRunningAfterResponse(
          () => completeFoundedSignupOrgs(session.userId, { signingIn: true }),
          'Setting up a signing-in founder’s signup org',
          { userId: session.userId }
        );
      }
      return { data: { activeOrgId: pending.membership.orgId } };
    }

    const { orgId, healed, founded } = await activeOrgForSession(session.userId);
    // A signup org whose setup waited for its founder (§134 t-1062): one the
    // heal just gave them, and any they own still marked, which a session
    // proves they can now act in (an accepted invitation, an OAuth address the
    // provider did not verify). After the response, as on the signup itself.
    if (founded) {
      keepRunningAfterResponse(
        () => completeSignupOrg(founded, session.userId),
        'Setting up a healed signup org',
        { orgId: founded, userId: session.userId }
      );
    }
    if (isMultiTenant()) {
      keepRunningAfterResponse(
        () => completeFoundedSignupOrgs(session.userId, { signingIn: true }),
        'Setting up a signing-in founder’s signup org',
        { userId: session.userId }
      );
    }
    if (orgId === null) {
      logger.error(
        'User has no org membership at sign-in and no signup record to heal from; refused at multi until added to an org',
        { userId: session.userId }
      );
    }
    if (healed) {
      logger.error(
        'User had no org membership at sign-in; wrote the membership their signup recorded, or the install-org default',
        {
          userId: session.userId,
          orgId,
        }
      );
    }
    return { data: { activeOrgId: orgId } };
  } catch (error) {
    logger.error('Failed to choose an active org for a new session', error, {
      userId: session.userId,
    });
    return { data: { activeOrgId: null } };
  }
}

/**
 * Better Auth Configuration
 *
 * Provides authentication using email/password and social providers (Google).
 * Uses Prisma ORM for unified database management.
 *
 * Environment Variables Required:
 * - BETTER_AUTH_SECRET: Secret key for JWT signing (min 32 characters)
 * - BETTER_AUTH_URL: Base URL of the application
 * - DATABASE_URL: PostgreSQL connection string (used by Prisma)
 * - GOOGLE_CLIENT_ID: Google OAuth client ID (optional)
 * - GOOGLE_CLIENT_SECRET: Google OAuth client secret (optional)
 *
 * Features:
 * - Email/password authentication
 * - Social OAuth (Google)
 * - Email verification
 * - Password reset
 * - Invitation acceptance via OAuth (custom hook)
 *
 * @see .context/environment/reference.md for complete environment variable reference
 */
// With org subdomains on, one session cookie on the parent domain and the org
// hosts as trusted origins (§140 t-1139); both absent when they are off.
const orgSubdomainOptions = orgSubdomainAuthOptions();

export const auth = betterAuth({
  database: prismaAdapter(prisma, {
    provider: 'postgresql',
  }),

  // Base URL for the application
  baseURL: env.BETTER_AUTH_URL,

  // The org hosts, so a session read or sign-out there passes better-auth's
  // origin check, and a sign-in on the install host may return to one. Sign-in
  // itself is refused on an org host by the proxy (lib/tenancy/host-proxy.ts).
  ...(orgSubdomainOptions.trustedOrigins
    ? { trustedOrigins: orgSubdomainOptions.trustedOrigins }
    : {}),

  // Secret for JWT signing
  secret: env.BETTER_AUTH_SECRET,

  // Enable email and password authentication
  emailAndPassword: {
    enabled: true,
    // Email verification: enabled by default in production, disabled in development
    // Override with REQUIRE_EMAIL_VERIFICATION environment variable
    // Note: Verification email sending is configured in emailVerification block below
    requireEmailVerification: requiresEmailVerification(),
    sendResetPassword: sendResetPasswordHook,
  },

  // Email verification configuration
  emailVerification: {
    // Trigger verification email on signup when required
    sendOnSignUp: requiresEmailVerification(),

    // Automatically sign in user after successful email verification
    autoSignInAfterVerification: true,

    // Token expiration time in seconds, kept equal to EMAIL_VERIFICATION_TOKEN_TTL_MS
    // so the emails' "expires at" copy matches what better-auth actually enforces.
    expiresIn: EMAIL_VERIFICATION_TOKEN_TTL_MS / 1000,

    // Send verification email callback (better-auth calls this).
    // Hook body is defined above as `sendVerificationEmailHook` so unit tests
    // can import and call it directly.
    sendVerificationEmail: sendVerificationEmailHook,

    // Callback after successful email verification
    afterEmailVerification: afterEmailVerificationHook,
  },

  // Social authentication providers
  socialProviders: {
    google: {
      clientId: env.GOOGLE_CLIENT_ID || '',
      clientSecret: env.GOOGLE_CLIENT_SECRET || '',
      enabled: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    },
  },

  // Session configuration
  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days in seconds
    updateAge: 60 * 60 * 24, // Update session every 24 hours
    cookieCache: {
      enabled: true,
      maxAge: 60 * 5, // 5 minutes
    },
    additionalFields: {
      // The org this session acts in (§106). Chosen by `sessionCreateBeforeHook`
      // when the session is minted and changed only by `POST /api/v1/orgs/switch`,
      // which verifies membership first.
      //
      // `input: false` is load-bearing, the same way it is on `user.role`
      // above: better-auth's public `POST /api/auth/update-session` runs every
      // declared session field through the same input parser, so without this
      // line any signed-in user could set `activeOrgId` to any org — and no
      // membership check would run. With it, that endpoint answers 400 for the
      // field, and the switch route is the only writer. The switch therefore
      // does NOT go through `auth.api.updateSession` (the parser refuses the
      // field there too); it updates the row and re-issues the cookie itself.
      // `tests/unit/lib/auth/config-session-field.test.ts` proves both with
      // better-auth's own parser over these options.
      activeOrgId: {
        type: 'string',
        required: false,
        input: false,
      },
    },
  },

  // User model customization
  user: {
    additionalFields: {
      role: {
        type: 'string',
        defaultValue: DEFAULT_USER_ROLE,
        required: false,
        // NEVER client-settable. better-auth's sign-up handler passes every
        // declared additional field through from the request body unless the
        // field says `input: false` — so without this line, an unauthenticated
        // `POST /api/auth/sign-up/email` carrying `"role": "ADMIN"` created a
        // platform admin on any open-signup install (verified live, 2026-09-17).
        // The same parser runs on `POST /api/auth/update-user`, so any signed-in
        // user could also promote themselves — the second path this closes.
        // With `input: false` + a `defaultValue`, a body value is silently
        // replaced by the default on create; on update a truthy value is a
        // 400 FIELD_NOT_ALLOWED (the only client caller, avatar-upload, sends
        // `{ image }` alone).
        //
        // Fork note: better-auth merges a plugin's `schema.user.fields` OVER
        // these `additionalFields` (dist/db/schema.mjs `getFields`). A fork
        // enabling a plugin that declares its own `role` (the `admin` plugin
        // does) replaces this declaration, `input: false` included — re-add it
        // on the plugin's field or the hole reopens. Sunrise ships no plugins.
        //
        // The three legitimate writers are unaffected, because none of them go
        // through the input parser: `userCreateBeforeHook` returns the role as
        // hook DATA (first-human bootstrap, OAuth invitation) — database hooks
        // run after the parse and their return wins; `accept-invite` and the
        // admin `users/[id]` PATCH write with `prisma.user.update` directly.
        input: false,
      },
      // The membership the signup decided and has not yet written (t-838; see
      // `SignupRecord` in lib/tenancy/membership.ts). Declared so the before
      // hook's returned data reaches the INSERT. `input: false` is as
      // load-bearing here as on `role`: the sign-in self-heal writes whatever
      // these name, so a body-settable `signupOrgId` would let anyone sign up
      // into any org. `returned: false` because nothing outside the server
      // reads them. `config-role-input.test.ts` runs better-auth's own parser
      // over these options for both.
      signupOrgId: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
      signupOrgRole: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
      // The named tiers that membership's grant lists (t-1123). As above: a
      // body-settable list would let anyone sign up holding any tier.
      signupOrgTiers: {
        type: 'string[]',
        required: false,
        input: false,
        returned: false,
      },
    },

    // Email changes go through approval at the OLD address (#489).
    //
    // Without this, changing the address that owns the account needed nothing
    // but a session — so one stolen cookie converted into permanent control,
    // because a session expires and an email address does not. With it, the
    // change is a two-step the attacker cannot finish: approve from the current
    // inbox, then verify at the new one. The database is untouched until the
    // second step, and `afterEmailVerificationHook` revokes sessions when it
    // lands.
    //
    // `updateEmailWithoutVerification` is deliberately left off. It would let an
    // unverified account skip straight to a direct write, and the token it mints
    // is indistinguishable from a signup token — which would blind the
    // change-vs-signup discrimination the shared hooks depend on.
    changeEmail: {
      enabled: true,
      sendChangeEmailConfirmation: sendChangeEmailConfirmationHook,
    },
  },

  // Advanced database configuration
  advanced: {
    database: {
      /**
       * Delegate ID generation to Prisma's @default(cuid())
       *
       * By default, better-auth generates its own IDs. Returning `false` here
       * tells better-auth to let Prisma handle ID generation using the schema's
       * @default(cuid()) specification. This ensures all users get consistent
       * CUID-format IDs (25 characters starting with 'c') regardless of how
       * they're created (UI, API, OAuth, or seed script).
       */
      generateId: () => false,
    },
    // The session cookie on ORG_SUBDOMAINS_PARENT, so a member signed in on the
    // install host is signed in on every org subdomain. Still HttpOnly, Secure
    // over HTTPS and SameSite=Lax; the `__Secure-` prefix allows a Domain.
    ...(orgSubdomainOptions.crossSubDomainCookies
      ? { crossSubDomainCookies: orgSubdomainOptions.crossSubDomainCookies }
      : {}),
  },

  // Endpoint hooks. `hooks.before` runs for every better-auth endpoint —
  // including server-side `auth.api.*` calls — so the body checks the path
  // itself. Defined above as `signupModeBeforeHook` for direct unit testing.
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      await signupModeBeforeHook(ctx);
    }),
  },

  // Database hooks for lifecycle events.
  // Hook bodies are defined above as `userCreateBeforeHook` / `userCreateAfterHook`
  // so unit tests can import and call them directly.
  databaseHooks: {
    user: {
      create: {
        before: userCreateBeforeHook,
        after: userCreateAfterHook,
      },
    },
    session: {
      create: {
        before: sessionCreateBeforeHook,
      },
    },
  },
});

// Validate email configuration at startup
validateEmailConfig();

// Export the auth handler type for use in API routes
export type Auth = typeof auth;
